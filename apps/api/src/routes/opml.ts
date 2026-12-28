import {
  formatMegabytes,
  importOpmlSchema,
  OPML_EXPORT_FILENAME,
  type ImportOpmlResult,
} from '@rss/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { feeds, folders, subscriptions } from '../db/schema.js';
import { env } from '../env.js';
import { errorMessage } from '../lib/error-message.js';
import { fetchAndStoreFeed, normalizeFeedUrl } from '../lib/feed-fetch.js';
import { applyRulesToNewSubscription } from '../lib/rules.js';
import { buildOpml, OpmlParseError, parseOpml, type OpmlOutline } from '../lib/opml.js';
import { buildUserFeedTree } from '../lib/opml-tree.js';
import { renormalizeFolderScope, renormalizeSubscriptionScope, type Tx } from '../lib/ordering.js';
import {
  dropNewFeedIfUnused,
  feedQuotaError,
  subscriptionQuotaError,
  withUserQuota,
} from '../lib/quotas.js';

/** Bounded parallelism so a few hundred feeds do not open hundreds of sockets. */
const IMPORT_CONCURRENCY = 5;

async function mapWithLimit<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const item = items[index++];
      if (item !== undefined) await run(item);
    }
  });
  await Promise.all(workers);
}

/** A folder to find or create under its planned parent, resolved only for a feed that will subscribe. */
interface PlannedFolder {
  name: string;
  parent: PlannedFolder | null;
}

/** One subscription to create, with its planned folder chain. */
interface PendingFeed {
  title: string | null;
  xmlUrl: string;
  folder: PlannedFolder | null;
}

interface ResolvedFolder {
  id: string;
  createdParentIds: (string | null)[];
}

const MAX_OPML_DEPTH = 32;

/** Iterative depth check, before walking, so malformed nesting cannot recurse deep. */
function exceedsDepth(outlines: OpmlOutline[], maxDepth: number): boolean {
  const stack = outlines.map((outline) => ({ outline, depth: 1 }));
  while (stack.length > 0) {
    const { outline, depth } = stack.pop()!;
    if (depth > maxDepth) return true;
    for (const child of outline.children) stack.push({ outline: child, depth: depth + 1 });
  }
  return false;
}

export async function opmlRoutes(app: FastifyInstance): Promise<void> {
  const auth = { preHandler: app.requireAuth };

  app.post(
    '/opml/import',
    { ...auth, bodyLimit: env.OPML_MAX_BYTES + 64 * 1024 },
    async (request, reply) => {
      const input = importOpmlSchema.parse(request.body);
      const userId = request.user!.id;

      if (Buffer.byteLength(input.opml, 'utf8') > env.OPML_MAX_BYTES) {
        return reply.code(413).send({
          error: 'opml_too_large',
          message: `OPML file is too large. The limit is ${formatMegabytes(env.OPML_MAX_BYTES)}.`,
          statusCode: 413,
        });
      }

      let tree: OpmlOutline[];
      try {
        tree = parseOpml(input.opml);
      } catch (err) {
        return reply.code(400).send({
          error: 'invalid_opml',
          message: err instanceof OpmlParseError ? err.message : 'Could not parse OPML',
          statusCode: 400,
        });
      }

      if (exceedsDepth(tree, MAX_OPML_DEPTH)) {
        return reply.code(400).send({
          error: 'invalid_opml',
          message: `OPML nesting is too deep (maximum ${MAX_OPML_DEPTH} levels)`,
          statusCode: 400,
        });
      }

      const result: ImportOpmlResult = {
        foldersCreated: 0,
        feedsAdded: 0,
        skipped: 0,
        failed: [],
      };
      const pending: PendingFeed[] = [];
      const touchedFolderScopes = new Set<string | null>();
      const touchedSubscriptionScopes = new Set<string | null>();

      /** Find-or-create a planned folder chain inside the quota transaction. */
      async function ensureFolder(tx: Tx, plan: PlannedFolder): Promise<ResolvedFolder> {
        let parentId: string | null = null;
        const createdParentIds: (string | null)[] = [];
        if (plan.parent) {
          const parent = await ensureFolder(tx, plan.parent);
          parentId = parent.id;
          createdParentIds.push(...parent.createdParentIds);
        }

        const [existing] = await tx
          .select({ id: folders.id })
          .from(folders)
          .where(
            and(
              eq(folders.userId, userId),
              parentId === null ? isNull(folders.parentId) : eq(folders.parentId, parentId),
              sql`lower(${folders.name}) = lower(${plan.name})`,
            ),
          )
          .limit(1);
        if (existing) return { id: existing.id, createdParentIds };

        const [created] = await tx
          .insert(folders)
          .values({ userId, name: plan.name, parentId })
          .returning({ id: folders.id });
        createdParentIds.push(parentId);
        return { id: created!.id, createdParentIds };
      }

      /**
       * Walk the outline tree. Depth is capped at one level (SPEC-007), so
       * outlines nested deeper attach to the nearest created folder rather than
       * being dropped. Folders are only planned here, not created yet.
       */
      function walk(outlines: OpmlOutline[], folder: PlannedFolder | null, depth: number): void {
        for (const outline of outlines) {
          if (outline.xmlUrl) {
            // Canonical form so an OPML variant of an already-known feed
            // (trailing slash, host case) matches its existing row.
            pending.push({
              title: outline.title,
              xmlUrl: normalizeFeedUrl(outline.xmlUrl),
              folder,
            });
            continue;
          }
          // No xmlUrl but a htmlUrl and no children: a bare link we cannot
          // resolve without interactive discovery.
          if (outline.htmlUrl && outline.children.length === 0) {
            result.failed.push({
              title: outline.title,
              xmlUrl: null,
              reason: 'Outline has no xmlUrl',
            });
            continue;
          }
          if (!outline.title) {
            walk(outline.children, folder, depth);
            continue;
          }
          // Folder. Only nest one level; deeper outlines reuse this folder.
          const target: PlannedFolder | null =
            depth === 0
              ? { name: outline.title, parent: null }
              : depth === 1
                ? { name: outline.title, parent: folder }
                : folder;
          walk(outline.children, target, depth + 1);
        }
      }

      walk(tree, null, 0);

      await mapWithLimit(pending, IMPORT_CONCURRENCY, async (item) => {
        const fail = (reason: string) =>
          result.failed.push({ title: item.title, xmlUrl: item.xmlUrl, reason });
        let newFeedId: string | null = null;

        try {
          const [existingFeed] = await db
            .select()
            .from(feeds)
            .where(eq(feeds.feedUrl, item.xmlUrl))
            .limit(1);

          let feedId: string;
          if (existingFeed) {
            feedId = existingFeed.id;
          } else {
            // Refuse early, before a slow fetch. The subscribe below is what
            // takes a slot, so a dead feed never holds one from a good feed.
            const quota = (await subscriptionQuotaError(userId)) ?? (await feedQuotaError(userId));
            if (quota) {
              fail(quota.message);
              return;
            }

            const [inserted] = await db
              .insert(feeds)
              .values({ feedUrl: item.xmlUrl, createdByUserId: userId })
              .onConflictDoUpdate({ target: feeds.feedUrl, set: { updatedAt: new Date() } })
              .returning();
            feedId = inserted!.id;
            newFeedId = feedId;
            // Populate metadata + initial articles. Records fetch errors on the
            // row rather than throwing, matching POST /feeds.
            await fetchAndStoreFeed(inserted!);

            // Reject a brand-new feed whose very first fetch failed (unreachable,
            // not a feed, unparseable): don't import it, and drop the orphan row
            // if nobody else has raced a subscription onto it.
            const [after] = await db
              .select({ lastError: feeds.lastError })
              .from(feeds)
              .where(eq(feeds.id, feedId))
              .limit(1);
            if (after?.lastError) {
              await dropNewFeedIfUnused(feedId);
              fail(after.lastError);
              return;
            }
          }

          // Already subscribed (before the import, through an OPML that lists the
          // feed twice, or in a concurrent subscribe) is a skip, not a failure.
          const inserted = await withUserQuota(userId, async (tx) => {
            const [existingSub] = await tx
              .select({ id: subscriptions.id })
              .from(subscriptions)
              .where(and(eq(subscriptions.userId, userId), eq(subscriptions.feedId, feedId)))
              .limit(1);
            if (existingSub) return { rows: [], folder: null };

            // Create the folder only when a subscription will use it.
            const folder = item.folder ? await ensureFolder(tx, item.folder) : null;
            const rows = await tx
              .insert(subscriptions)
              .values({
                userId,
                feedId,
                folderId: folder?.id ?? null,
                customTitle: item.title,
              })
              .onConflictDoNothing({ target: [subscriptions.userId, subscriptions.feedId] })
              .returning({ id: subscriptions.id });
            if (rows.length > 0) {
              await tx.update(feeds).set({ orphanedAt: null }).where(eq(feeds.id, feedId));
            }
            return { rows, folder };
          });
          if (inserted.folder) {
            result.foldersCreated += inserted.folder.createdParentIds.length;
            for (const parentId of inserted.folder.createdParentIds) {
              touchedFolderScopes.add(parentId);
            }
          }
          if (inserted.rows.length > 0) {
            result.feedsAdded++;
            touchedSubscriptionScopes.add(inserted.folder?.id ?? null);
            // The feed's articles were stored before this user subscribed,
            // so their filter rules have not seen them yet (SPEC-025).
            await applyRulesToNewSubscription(userId, feedId);
          } else {
            result.skipped++;
          }
        } catch (err) {
          fail(errorMessage(err));
          if (newFeedId) await dropNewFeedIfUnused(newFeedId);
        }
      });

      // Close position gaps in every scope the import touched.
      await db.transaction(async (tx) => {
        for (const scope of touchedFolderScopes) {
          await renormalizeFolderScope(tx, userId, scope);
        }
        for (const scope of touchedSubscriptionScopes) {
          await renormalizeSubscriptionScope(tx, userId, scope);
        }
      });

      return result;
    },
  );

  app.get('/opml/export', auth, async (request, reply) => {
    const xml = buildOpml(await buildUserFeedTree(request.user!.id));
    return reply
      .header('content-type', 'text/x-opml; charset=utf-8')
      .header('content-disposition', `attachment; filename="${OPML_EXPORT_FILENAME}"`)
      .send(xml);
  });
}
