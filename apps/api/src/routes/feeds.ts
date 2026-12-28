import {
  changeFeedUrlSchema,
  createFolderSchema,
  discoverFeedsQuerySchema,
  restoreSubscriptionSchema,
  subscribeSchema,
  updateFolderSchema,
  updateSubscriptionSchema,
} from '@rss/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { feeds, filterRules, folders, savedSearches, subscriptions } from '../db/schema.js';
import { deleteFeedIfUnused } from '../lib/feed-cleanup.js';
import { discoverFeedCandidates, fetchAndStoreFeed, normalizeFeedUrl } from '../lib/feed-fetch.js';
import { outboundRateLimit } from '../lib/outbound-rate-limit.js';
import {
  dropNewFeedIfUnused,
  feedQuotaError,
  folderQuotaError,
  subscriptionQuotaError,
  withUserQuota,
} from '../lib/quotas.js';
import { applyRulesToNewSubscription } from '../lib/rules.js';
import {
  placeFolder,
  placeSubscription,
  renormalizeFolderScope,
  renormalizeSubscriptionScope,
} from '../lib/ordering.js';
import { getUnreadCountsByFeed } from '../lib/unread-counts.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = { error: 'NotFound', message: 'Not found', statusCode: 404 } as const;

export const FEEDS_FETCH_RATE_LIMITS = {
  refreshAll: outboundRateLimit(6, '1 minute'),
  refreshOne: outboundRateLimit(30, '1 minute'),
  discover: outboundRateLimit(30, '1 minute'),
  subscribe: outboundRateLimit(30, '1 minute'),
  changeUrl: outboundRateLimit(10, '1 minute'),
} as const;

export const BULK_REFRESH_LIMITS = {
  maxFeeds: 200,
  budgetMs: 30_000,
} as const;

// One bulk refresh per user at a time in this process.
const bulkRefreshes = new Set<string>();

/** The GET /feeds columns for one subscription (without its unread count). */
const subscriptionColumns = {
  subscriptionId: subscriptions.id,
  feedId: feeds.id,
  title: feeds.title,
  customTitle: subscriptions.customTitle,
  feedUrl: feeds.feedUrl,
  siteUrl: feeds.siteUrl,
  faviconUrl: feeds.faviconUrl,
  folderId: subscriptions.folderId,
  position: subscriptions.position,
  viewMode: subscriptions.viewMode,
  sortOrder: subscriptions.sortOrder,
  articleView: subscriptions.articleView,
  hideFromAll: subscriptions.hideFromAll,
  inBlogroll: subscriptions.inBlogroll,
  attention: subscriptions.attention,
  fetchIntervalSec: feeds.fetchIntervalSec,
  websubState: feeds.websubState,
  websubLeaseExpiresAt: feeds.websubLeaseExpiresAt,
  lastFetchedAt: feeds.lastFetchedAt,
  lastError: feeds.lastError,
  // #29: how long a broken feed has been broken.
  lastSuccessAt: feeds.lastSuccessAt,
};

/**
 * The feed fields a client may see. A list of what to send, not of what to
 * hide: a feed row also holds server-only values, and a new column must not
 * reach clients only because nobody thought to remove it here.
 */
function clientFeed(feed: typeof feeds.$inferSelect) {
  return {
    id: feed.id,
    feedUrl: feed.feedUrl,
    title: feed.title,
    siteUrl: feed.siteUrl,
    description: feed.description,
    faviconUrl: feed.faviconUrl,
    lastFetchedAt: feed.lastFetchedAt,
    lastError: feed.lastError,
  };
}

async function ownsFolder(userId: string, folderId: string): Promise<boolean> {
  const [folder] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, folderId), eq(folders.userId, userId)))
    .limit(1);
  return Boolean(folder);
}

const invalidFolder = {
  error: 'invalid_folder',
  message: 'Unknown folder',
  statusCode: 400,
} as const;

/** The GET /feeds row shape for one subscription, including its unread count. */
async function subscriptionRow(subscriptionId: string, userId: string) {
  const [row] = await db
    .select(subscriptionColumns)
    .from(subscriptions)
    .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
    .where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.userId, userId)))
    .limit(1);
  if (!row) return null;
  const counts = await getUnreadCountsByFeed(userId);
  return { ...row, unreadCount: counts.find((c) => c.feedId === row.feedId)?.unreadCount ?? 0 };
}

export async function feedRoutes(app: FastifyInstance): Promise<void> {
  // Everything here requires a signed-in user.
  const auth = { preHandler: app.requireAuth };

  // List the current user's subscriptions with feed metadata.
  app.get('/feeds', auth, async (request) => {
    const rows = await db
      .select(subscriptionColumns)
      .from(subscriptions)
      .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
      .where(eq(subscriptions.userId, request.user!.id))
      .orderBy(asc(subscriptions.position), asc(subscriptions.createdAt));

    // Merge per-feed unread counts (same helper GET /counts uses, so they agree).
    const counts = await getUnreadCountsByFeed(request.user!.id);
    const countByFeed = new Map(counts.map((c) => [c.feedId, c.unreadCount]));
    return {
      items: rows.map((r) => ({ ...r, unreadCount: countByFeed.get(r.feedId) ?? 0 })),
    };
  });

  // Force-fetch all of the caller's feeds right now, bypassing per-feed poll
  // intervals (the "Fetch now" button). One run per user at a time, bounded
  // concurrency, and bounded feed count and duration; returns when done so the
  // client can refresh its views and see errors/new articles immediately.
  app.post(
    '/feeds/refresh',
    { ...auth, config: { rateLimit: FEEDS_FETCH_RATE_LIMITS.refreshAll } },
    async (request, reply) => {
      const userId = request.user!.id;
      if (bulkRefreshes.has(userId)) {
        return reply.code(409).send({
          error: 'refresh_in_progress',
          message: 'A feed refresh is already running.',
          statusCode: 409,
        });
      }
      bulkRefreshes.add(userId);
      try {
        const subs = await db
          .select({ feedId: subscriptions.feedId })
          .from(subscriptions)
          .where(eq(subscriptions.userId, userId))
          .orderBy(asc(subscriptions.position), asc(subscriptions.createdAt));
        const feedIds = [...new Set(subs.map((s) => s.feedId))].slice(
          0,
          BULK_REFRESH_LIMITS.maxFeeds,
        );
        if (feedIds.length === 0) return { refreshed: 0 };

        const feedRows = await db.select().from(feeds).where(inArray(feeds.id, feedIds));
        const deadline = Date.now() + BULK_REFRESH_LIMITS.budgetMs;
        let index = 0;
        let refreshed = 0;
        const worker = async (): Promise<void> => {
          while (index < feedRows.length && Date.now() < deadline) {
            const feed = feedRows[index++];
            if (feed) {
              await fetchAndStoreFeed(feed); // records errors on the row, never throws
              refreshed++;
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(8, feedRows.length) }, worker));
        return { refreshed };
      } finally {
        bulkRefreshes.delete(userId);
      }
    },
  );

  // Fetch one of the caller's feeds right now ("Retry now", #29). Returns the
  // subscription row afterwards, with the new error or none.
  app.post(
    '/feeds/:id/refresh',
    { ...auth, config: { rateLimit: FEEDS_FETCH_RATE_LIMITS.refreshOne } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const userId = request.user!.id;
      if (!UUID_RE.test(id)) return reply.code(404).send(notFound);
      const [row] = await db
        .select({ feed: feeds })
        .from(subscriptions)
        .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
        .where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId)))
        .limit(1);
      if (!row) return reply.code(404).send(notFound);
      await fetchAndStoreFeed(row.feed); // records errors on the row, never throws
      return (await subscriptionRow(id, userId))!;
    },
  );

  // Discover feed candidates for a URL (feed or homepage). POST because it
  // performs outbound requests; it writes no database rows.
  app.post(
    '/feeds/discover',
    { ...auth, config: { rateLimit: FEEDS_FETCH_RATE_LIMITS.discover } },
    async (request) => {
      const { url } = discoverFeedsQuerySchema.parse(request.body);
      const candidates = await discoverFeedCandidates(url);
      return { candidates };
    },
  );

  // Subscribe to a feed or homepage URL. Resolves the real feed, fetches it once
  // synchronously so metadata + initial articles are populated on return, and
  // deduplicates the global feed row across users.
  app.post(
    '/feeds',
    { ...auth, config: { rateLimit: FEEDS_FETCH_RATE_LIMITS.subscribe } },
    async (request, reply) => {
      const input = subscribeSchema.parse(request.body);
      const userId = request.user!.id;
      if (input.folderId != null && !(await ownsFolder(userId, input.folderId))) {
        return reply.code(400).send(invalidFolder);
      }
      const quota = await subscriptionQuotaError(userId);
      if (quota) return reply.code(400).send(quota);
      // Canonical form so slash/case variants of a known feed match its row.
      const inputUrl = normalizeFeedUrl(input.url);

      // Fast path: an existing feed for the pasted URL. Skip discovery + fetch.
      let feedRow = (await db.select().from(feeds).where(eq(feeds.feedUrl, inputUrl)).limit(1))[0];
      let newFeedId: string | null = null;

      if (!feedRow) {
        const candidates = await discoverFeedCandidates(inputUrl);
        if (candidates.length === 0) {
          return reply.code(422).send({
            error: 'no_feed_found',
            message: 'No feed found at that URL.',
            statusCode: 422,
          });
        }
        if (candidates.length > 1) {
          // Superset of ApiError so the field survives the client error wrapper.
          return reply.code(409).send({
            error: 'ambiguous_feed',
            message: 'Multiple feeds found; choose one.',
            statusCode: 409,
            candidates,
          });
        }

        const feedUrl = normalizeFeedUrl(candidates[0]!.feedUrl);
        // The resolved URL may already exist (homepage pasted, feed already known).
        const existing = (
          await db.select().from(feeds).where(eq(feeds.feedUrl, feedUrl)).limit(1)
        )[0];
        if (existing) {
          feedRow = existing;
        } else {
          const feedQuota = await feedQuotaError(userId);
          if (feedQuota) return reply.code(400).send(feedQuota);
          const [inserted] = await db
            .insert(feeds)
            .values({ feedUrl, createdByUserId: userId })
            .onConflictDoUpdate({ target: feeds.feedUrl, set: { updatedAt: new Date() } })
            .returning();
          newFeedId = inserted!.id;
          await fetchAndStoreFeed(inserted!);
          feedRow = (await db.select().from(feeds).where(eq(feeds.id, inserted!.id)).limit(1))[0]!;
          if (feedRow.lastError) {
            // Not a valid/reachable feed: drop the row we just made and reject.
            await dropNewFeedIfUnused(newFeedId);
            return reply.code(422).send({
              error: 'invalid_feed',
              message: `Could not fetch a valid feed at that URL: ${feedRow.lastError}`,
              statusCode: 422,
            });
          }
        }
      }

      const feedId = feedRow.id;
      let subscription: typeof subscriptions.$inferSelect | null;
      try {
        subscription = await withUserQuota(userId, async (tx) => {
          const [row] = await tx
            .insert(subscriptions)
            .values({
              userId,
              feedId,
              folderId: input.folderId ?? null,
              customTitle: input.title ?? null,
            })
            .onConflictDoNothing({ target: [subscriptions.userId, subscriptions.feedId] })
            .returning();
          if (row) {
            await tx.update(feeds).set({ orphanedAt: null }).where(eq(feeds.id, feedId));
          }
          return row ?? null;
        });
      } catch (err) {
        if (newFeedId) await dropNewFeedIfUnused(newFeedId);
        throw err;
      }
      // The feed's articles were stored before this user subscribed, so their
      // filter rules have not seen them yet (SPEC-025).
      if (subscription) await applyRulesToNewSubscription(userId, feedId);

      return reply.code(201).send({ subscription, feed: clientFeed(feedRow) });
    },
  );

  // Move / rename / reorder a subscription. :id is the subscription id.
  // Returns the enriched row (same shape as a GET /feeds item) so the client can
  // splice it straight into its cache.
  app.patch('/feeds/:id', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateSubscriptionSchema.parse(request.body);
    const userId = request.user!.id;
    if (!UUID_RE.test(id)) return reply.code(404).send(notFound);

    const [current] = await db
      .select()
      .from(subscriptions)
      .where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId)))
      .limit(1);
    if (!current) return reply.code(404).send(notFound);

    // The poll interval is on the shared feed, so it changes the feed for every
    // subscriber. Only an admin may set it (#38). The first account is always
    // an admin, so a single-user install keeps full control.
    if (input.fetchIntervalSec !== undefined && request.user!.role !== 'admin') {
      return reply.code(403).send({
        error: 'Forbidden',
        message: 'Only an administrator can change how often a feed is polled',
        statusCode: 403,
      });
    }

    // Validate the destination folder before any write. null moves to root.
    if (input.folderId != null && !(await ownsFolder(userId, input.folderId))) {
      return reply.code(400).send(invalidFolder);
    }

    const oldFolderId = current.folderId;
    const newFolderId = input.folderId !== undefined ? input.folderId : oldFolderId;

    await db.transaction(async (tx) => {
      const changes: Partial<typeof subscriptions.$inferInsert> = {};
      if (input.title !== undefined) changes.customTitle = input.title;
      if (input.folderId !== undefined) changes.folderId = input.folderId;
      if (input.viewMode !== undefined) changes.viewMode = input.viewMode;
      if (input.sortOrder !== undefined) changes.sortOrder = input.sortOrder;
      if (input.articleView !== undefined) changes.articleView = input.articleView;
      if (input.hideFromAll !== undefined) changes.hideFromAll = input.hideFromAll;
      if (input.inBlogroll !== undefined) changes.inBlogroll = input.inBlogroll;
      if (input.attention !== undefined) changes.attention = input.attention;
      if (Object.keys(changes).length > 0) {
        await tx.update(subscriptions).set(changes).where(eq(subscriptions.id, id));
      }
      // The poll interval lives on the shared feed, so this affects everyone
      // subscribed to it (admins only, checked above).
      if (input.fetchIntervalSec !== undefined) {
        await tx
          .update(feeds)
          .set({ fetchIntervalSec: input.fetchIntervalSec })
          .where(eq(feeds.id, current.feedId));
      }
      // Renormalize the scope it left, then place it in its destination. Only on
      // a move: with no position, placeSubscription appends, so a rename would
      // send the feed to the bottom of a manually ordered folder (#27).
      if (newFolderId !== oldFolderId) {
        await renormalizeSubscriptionScope(tx, userId, oldFolderId);
      }
      if (newFolderId !== oldFolderId || input.position !== undefined) {
        await placeSubscription(tx, userId, id, newFolderId, input.position);
      }
    });

    return (await subscriptionRow(id, userId))!;
  });

  // Re-point a subscription at a feed hosted at a new URL (e.g. a feed that
  // moved). Feeds are global/deduplicated, so this finds-or-creates the target
  // feed, validates it by fetching, moves the subscription, and drops the old
  // feed only when no subscribers or retained stars/shares remain. Never
  // mutates a shared feed's URL.
  app.patch<{ Params: { id: string } }>(
    '/feeds/:id/url',
    { ...auth, config: { rateLimit: FEEDS_FETCH_RATE_LIMITS.changeUrl } },
    async (request, reply) => {
      const { id } = request.params;
      const feedUrl = normalizeFeedUrl(changeFeedUrlSchema.parse(request.body).feedUrl);
      const userId = request.user!.id;
      if (!UUID_RE.test(id)) return reply.code(404).send(notFound);

      const [sub] = await db
        .select({ feedId: subscriptions.feedId, currentUrl: feeds.feedUrl })
        .from(subscriptions)
        .innerJoin(feeds, eq(subscriptions.feedId, feeds.id))
        .where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId)))
        .limit(1);
      if (!sub) return reply.code(404).send(notFound);
      if (sub.currentUrl === feedUrl) return (await subscriptionRow(id, userId))!; // no-op

      // Resolve the target feed, creating and validating it when new.
      let [target] = await db.select().from(feeds).where(eq(feeds.feedUrl, feedUrl)).limit(1);
      let newFeedId: string | null = null;
      if (!target) {
        // The move gives up the old feed, so that one does not count.
        const feedQuota = await feedQuotaError(userId, sub.feedId);
        if (feedQuota) return reply.code(400).send(feedQuota);
        const [created] = await db
          .insert(feeds)
          .values({ feedUrl, createdByUserId: userId })
          .onConflictDoUpdate({ target: feeds.feedUrl, set: { updatedAt: new Date() } })
          .returning();
        newFeedId = created!.id;
        await fetchAndStoreFeed(created!);
        [target] = await db.select().from(feeds).where(eq(feeds.id, created!.id)).limit(1);
        if (target!.lastError) {
          // Not a valid/reachable feed: drop the orphan row we just made and reject.
          await dropNewFeedIfUnused(newFeedId);
          return reply.code(422).send({
            error: 'invalid_feed',
            message: `Could not fetch a valid feed at that URL: ${target!.lastError}`,
            statusCode: 422,
          });
        }
      } else if (target.lastFetchedAt === null) {
        await fetchAndStoreFeed(target);
      }

      if (target!.id === sub.feedId) return (await subscriptionRow(id, userId))!;

      // Guard the (userId, feedId) unique index.
      const [dupe] = await db
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(and(eq(subscriptions.userId, userId), eq(subscriptions.feedId, target!.id)))
        .limit(1);
      if (dupe) {
        return reply.code(409).send({
          error: 'already_subscribed',
          message: 'You are already subscribed to the feed at that URL',
          statusCode: 409,
        });
      }

      const oldFeedId = sub.feedId;
      try {
        await withUserQuota(userId, async (tx) => {
          await tx
            .update(subscriptions)
            .set({ feedId: target!.id })
            .where(eq(subscriptions.id, id));
          await tx.update(feeds).set({ orphanedAt: null }).where(eq(feeds.id, target!.id));
          const [remaining] = await tx
            .select({ id: subscriptions.id })
            .from(subscriptions)
            .where(eq(subscriptions.feedId, oldFeedId))
            .limit(1);
          if (!remaining) {
            await tx.update(feeds).set({ orphanedAt: new Date() }).where(eq(feeds.id, oldFeedId));
          }
          // Keep the caller's scoped rules and saved searches attached to the
          // feed they still follow, not to the old feed row.
          await tx
            .update(filterRules)
            .set({ feedId: target!.id })
            .where(and(eq(filterRules.userId, userId), eq(filterRules.feedId, oldFeedId)));
          await tx
            .update(savedSearches)
            .set({ feedId: target!.id })
            .where(and(eq(savedSearches.userId, userId), eq(savedSearches.feedId, oldFeedId)));
        });
      } catch (err) {
        if (newFeedId) await dropNewFeedIfUnused(newFeedId);
        throw err;
      }

      // Drop the previous feed only when it has no subscribers and no retained
      // stars or shares. Saved articles must survive a URL change.
      await deleteFeedIfUnused(oldFeedId);

      // The target feed's stored articles predate this subscription, so run the
      // user's rules (including those just moved above) over them (SPEC-025).
      await applyRulesToNewSubscription(userId, target!.id);

      return (await subscriptionRow(id, userId))!;
    },
  );

  // Unsubscribe (removes only this user's subscription, not the shared feed).
  app.delete('/feeds/:id', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = request.user!.id;
    await db.transaction(async (tx) => {
      const [deleted] = await tx
        .delete(subscriptions)
        .where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId)))
        .returning({ feedId: subscriptions.feedId });
      if (!deleted) return;
      const [remaining] = await tx
        .select({ id: subscriptions.id })
        .from(subscriptions)
        .where(eq(subscriptions.feedId, deleted.feedId))
        .limit(1);
      if (!remaining) {
        await tx.update(feeds).set({ orphanedAt: new Date() }).where(eq(feeds.id, deleted.feedId));
      }
    });
    return reply.code(204).send();
  });

  // Undo an unsubscribe (#16). The feed row outlives its subscribers, so this
  // subscribes again by feed id with the old settings, and puts the feed back
  // in its place. A folder deleted in the meantime falls back to the root.
  // Returns the GET /feeds row shape.
  app.post('/feeds/restore', auth, async (request, reply) => {
    const input = restoreSubscriptionSchema.parse(request.body);
    const userId = request.user!.id;

    const [feed] = await db
      .select({ id: feeds.id })
      .from(feeds)
      .where(eq(feeds.id, input.feedId))
      .limit(1);
    if (!feed) return reply.code(404).send(notFound);

    let folderId = input.folderId;
    if (folderId) {
      const [folder] = await db
        .select({ id: folders.id })
        .from(folders)
        .where(and(eq(folders.id, folderId), eq(folders.userId, userId)))
        .limit(1);
      if (!folder) folderId = null;
    }

    const id = await withUserQuota(userId, async (tx) => {
      const [row] = await tx
        .insert(subscriptions)
        .values({
          userId,
          feedId: input.feedId,
          folderId,
          customTitle: input.title,
          viewMode: input.viewMode,
          sortOrder: input.sortOrder,
          articleView: input.articleView,
          hideFromAll: input.hideFromAll,
          inBlogroll: input.inBlogroll,
          attention: input.attention,
        })
        .onConflictDoNothing({ target: [subscriptions.userId, subscriptions.feedId] })
        .returning({ id: subscriptions.id });
      if (!row) return null;
      await tx.update(feeds).set({ orphanedAt: null }).where(eq(feeds.id, input.feedId));
      await placeSubscription(tx, userId, row.id, folderId, input.position);
      return row.id;
    });
    if (!id) {
      return reply.code(409).send({
        error: 'already_subscribed',
        message: 'You are already subscribed to that feed',
        statusCode: 409,
      });
    }

    // Articles stored while unsubscribed have not seen the user's rules.
    await applyRulesToNewSubscription(userId, input.feedId);

    return reply.code(201).send((await subscriptionRow(id, userId))!);
  });

  // --- Folders ---

  app.get('/folders', auth, async (request) => {
    const rows = await db
      .select()
      .from(folders)
      .where(eq(folders.userId, request.user!.id))
      .orderBy(asc(folders.position), asc(folders.createdAt));
    return { items: rows };
  });

  app.post('/folders', auth, async (request, reply) => {
    const input = createFolderSchema.parse(request.body);
    const userId = request.user!.id;
    const parentId = input.parentId ?? null;
    // The same one-level rule as PATCH (#28): the parent must be the user's own
    // root folder.
    if (parentId !== null) {
      const [parent] = await db
        .select({ parentId: folders.parentId })
        .from(folders)
        .where(and(eq(folders.id, parentId), eq(folders.userId, userId)))
        .limit(1);
      const message = !parent
        ? 'Unknown parent folder'
        : parent.parentId !== null
          ? 'Folders can only nest one level deep'
          : null;
      if (message) {
        return reply.code(400).send({ error: 'invalid_parent', message, statusCode: 400 });
      }
    }
    const quota = await folderQuotaError(userId);
    if (quota) return reply.code(400).send(quota);

    const folder = await withUserQuota(userId, async (tx) => {
      const [row] = await tx
        .insert(folders)
        .values({ userId, name: input.name, parentId })
        .returning();
      // Last in its scope, not tied at 0 with the first folder (manual order, #27).
      await placeFolder(tx, userId, row!.id, parentId);
      const [placed] = await tx.select().from(folders).where(eq(folders.id, row!.id)).limit(1);
      return placed!;
    });
    return reply.code(201).send(folder);
  });

  // Rename / reparent / reorder a folder. Nesting is capped at one level: a
  // folder may sit under a root folder, never under an already-nested one.
  // (If deeper nesting is ever wanted, this check and the client's drop
  // eligibility must both switch to a real ancestor walk.)
  app.patch('/folders/:id', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateFolderSchema.parse(request.body);
    const userId = request.user!.id;
    if (!UUID_RE.test(id)) return reply.code(404).send(notFound);

    type PatchResult =
      | { ok: true; folder: typeof folders.$inferSelect }
      | { ok: false; status: 404 }
      | { ok: false; status: 400; message: string };

    const result = await db.transaction(async (tx): Promise<PatchResult> => {
      // Concurrent moves for one user must see each other's result, or A
      // under B and B under A could both pass validation and make a cycle.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`folder-tree:${userId}`}, 0))`,
      );

      const [current] = await tx
        .select()
        .from(folders)
        .where(and(eq(folders.id, id), eq(folders.userId, userId)))
        .limit(1);
      if (!current) return { ok: false, status: 404 };

      const invalidParent = (message: string): PatchResult => ({
        ok: false,
        status: 400,
        message,
      });

      // All validation before any write, inside the lock.
      if (input.parentId != null) {
        if (input.parentId === id) return invalidParent('A folder cannot be its own parent');

        const [parent] = await tx
          .select({ id: folders.id, parentId: folders.parentId })
          .from(folders)
          .where(and(eq(folders.id, input.parentId), eq(folders.userId, userId)))
          .limit(1);
        if (!parent) return invalidParent('Unknown parent folder');
        if (parent.parentId !== null) return invalidParent('Folders can only nest one level deep');

        // Moving a folder that has children would push them to depth 2.
        const children = await tx
          .select({ id: folders.id })
          .from(folders)
          .where(and(eq(folders.parentId, id), eq(folders.userId, userId)))
          .limit(1);
        if (children.length > 0) {
          return invalidParent('A folder with child folders cannot be nested');
        }
      }

      const oldParentId = current.parentId;
      const newParentId = input.parentId !== undefined ? input.parentId : oldParentId;

      const changes: Partial<typeof folders.$inferInsert> = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.parentId !== undefined) changes.parentId = input.parentId;
      if (input.viewMode !== undefined) changes.viewMode = input.viewMode;
      if (input.sortOrder !== undefined) changes.sortOrder = input.sortOrder;
      if (Object.keys(changes).length > 0) {
        await tx.update(folders).set(changes).where(eq(folders.id, id));
      }
      if (newParentId !== oldParentId) {
        await renormalizeFolderScope(tx, userId, oldParentId);
      }
      // Re-place only on a move. With no position, placeFolder appends, so a
      // rename or a view change would otherwise send the folder to the end.
      if (input.parentId !== undefined || input.position !== undefined) {
        await placeFolder(tx, userId, id, newParentId, input.position);
      }

      const [updated] = await tx.select().from(folders).where(eq(folders.id, id)).limit(1);
      return { ok: true, folder: updated! };
    });

    if (!result.ok) {
      if (result.status === 404) return reply.code(404).send(notFound);
      return reply
        .code(400)
        .send({ error: 'invalid_parent', message: result.message, statusCode: 400 });
    }
    return result.folder;
  });

  // Delete a folder WITHOUT deleting its contents. Its subscriptions and child
  // folders are promoted to the folder's own parent (root for a top-level
  // folder) first, so the ON DELETE cascade on folders.parentId never fires on
  // real data and the ON DELETE set null on subscriptions.folderId is moot.
  app.delete('/folders/:id', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const userId = request.user!.id;
    if (!UUID_RE.test(id)) return reply.code(404).send(notFound);

    const [current] = await db
      .select()
      .from(folders)
      .where(and(eq(folders.id, id), eq(folders.userId, userId)))
      .limit(1);
    if (!current) return reply.code(404).send(notFound);

    const grandparentId = current.parentId;

    await db.transaction(async (tx) => {
      await tx
        .update(subscriptions)
        .set({ folderId: grandparentId })
        .where(and(eq(subscriptions.folderId, id), eq(subscriptions.userId, userId)));
      await tx
        .update(folders)
        .set({ parentId: grandparentId })
        .where(and(eq(folders.parentId, id), eq(folders.userId, userId)));
      await tx.delete(folders).where(and(eq(folders.id, id), eq(folders.userId, userId)));
      // Close the gaps the promotions left behind.
      await renormalizeFolderScope(tx, userId, grandparentId);
      await renormalizeSubscriptionScope(tx, userId, grandparentId);
    });

    return reply.code(204).send();
  });
}
