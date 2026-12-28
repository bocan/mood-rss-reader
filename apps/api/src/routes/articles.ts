import {
  articleQuerySchema,
  markReadSchema,
  markUnreadSchema,
  newArticleCountQuerySchema,
  readableQuerySchema,
  SEARCH_RESULT_CAP,
  updateArticleStateSchema,
  type ArticleEmbeddable,
  type MarkReadResult,
  type NewArticleCountQuery,
  type Paginated,
} from '@rss/shared';
import { and, eq, gt, inArray, isNotNull, or, sql, type SQL } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { db } from '../db/index.js';
import { articles, articleStates, feeds, subscriptions } from '../db/schema.js';
import {
  decodeCursor,
  decodeSearchCursor,
  encodeCursor,
  encodeSearchCursor,
  type CursorPayload,
  type SearchCursorPayload,
} from '../lib/cursor.js';
import { checkEmbeddable } from '../lib/embeddable.js';
import { folderScopeIds, resolveSubscribedFeedIds } from '../lib/feed-scope.js';
import { outboundRateLimit } from '../lib/outbound-rate-limit.js';
import { ensureReadableSnapshot } from '../lib/readable-snapshot.js';
import { pastFirehoseExpiry } from '../lib/unread-counts.js';
import { appOrigin } from './profile.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ARTICLE_FETCH_RATE_LIMITS = {
  readable: outboundRateLimit(30, '1 minute'),
  embeddable: outboundRateLimit(30, '1 minute'),
} as const;

/**
 * Who may open an article: a subscriber to its feed, or a user with their own
 * star or share on it (those outlive an unsubscribe, #16). The query must
 * left join the caller's subscription and article_states rows.
 */
const canOpen = or(
  isNotNull(subscriptions.id),
  eq(articleStates.starred, true),
  eq(articleStates.shared, true),
);

const sortTs = sql`coalesce(${articles.publishedAt}, ${articles.fetchedAt})`;

/**
 * Firehose expiry (SPEC-022) for a query that left joins the caller's
 * subscription: false, not null, when there is none.
 */
const expiredForSub = sql<boolean>`coalesce(${subscriptions.attention} = 'firehose' and ${pastFirehoseExpiry(sortTs)}, false)`;

/**
 * Whether the user may open (and so change the state of) this article, by
 * the canOpen rule: null when not, or when the id is malformed or the article
 * is gone. `expired` is its firehose expiry, for a first state row.
 */
async function openable(userId: string, id: string): Promise<{ expired: boolean } | null> {
  if (!UUID_RE.test(id)) return null;
  const rows = await db
    .select({ expired: expiredForSub })
    .from(articles)
    .leftJoin(
      subscriptions,
      and(eq(subscriptions.feedId, articles.feedId), eq(subscriptions.userId, userId)),
    )
    .leftJoin(
      articleStates,
      and(eq(articleStates.articleId, articles.id), eq(articleStates.userId, userId)),
    )
    .where(and(eq(articles.id, id), canOpen))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Load one article for a user, by the canOpen rule. Returns null when the id
 * is malformed, the article does not exist, or the user may not open it - all
 * of which the caller maps to an indistinguishable 404.
 */
async function loadArticleDetail(userId: string, id: string) {
  if (!UUID_RE.test(id)) return null;
  const rows = await db
    .select({
      id: articles.id,
      title: articles.title,
      author: articles.author,
      url: articles.url,
      contentHtml: articles.contentHtml,
      summary: articles.summary,
      publishedAt: articles.publishedAt,
      readableHtml: articles.readableHtml,
      readableFetchedAt: articles.readableFetchedAt,
      enclosureUrl: articles.enclosureUrl,
      enclosureType: articles.enclosureType,
      feedId: feeds.id,
      feedTitle: feeds.title,
      feedSiteUrl: feeds.siteUrl,
      feedFaviconUrl: feeds.faviconUrl,
      // The same read flag as the list shows (expired firehose items too).
      read: sql<boolean>`coalesce(${articleStates.read}, ${expiredForSub})`,
      starred: sql<boolean>`coalesce(${articleStates.starred}, false)`,
      shared: sql<boolean>`coalesce(${articleStates.shared}, false)`,
      shareNote: articleStates.shareNote,
    })
    .from(articles)
    .innerJoin(feeds, eq(articles.feedId, feeds.id))
    .leftJoin(
      subscriptions,
      and(eq(subscriptions.feedId, articles.feedId), eq(subscriptions.userId, userId)),
    )
    .leftJoin(
      articleStates,
      and(eq(articleStates.articleId, articles.id), eq(articleStates.userId, userId)),
    )
    .where(and(eq(articles.id, id), canOpen))
    .limit(1);

  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    title: r.title,
    author: r.author,
    url: r.url,
    contentHtml: r.contentHtml,
    summary: r.summary,
    publishedAt: r.publishedAt,
    readableHtml: r.readableHtml,
    readableFetchedAt: r.readableFetchedAt,
    enclosureUrl: r.enclosureUrl,
    enclosureType: r.enclosureType,
    feed: {
      id: r.feedId,
      title: r.feedTitle,
      siteUrl: r.feedSiteUrl,
      faviconUrl: r.feedFaviconUrl,
    },
    read: r.read,
    starred: r.starred,
    shared: r.shared,
    shareNote: r.shareNote,
  };
}

const notFound = { error: 'NotFound', message: 'Article not found', statusCode: 404 } as const;
const badCursor = { error: 'Bad Request', message: 'Invalid cursor', statusCode: 400 } as const;

/**
 * The WHERE clauses for an article list scope: which feeds, and the read,
 * starred, and shared marks. Null when the scope has no feeds at all. Shared
 * by the list and by its "N new" count (#30), so both see the same articles.
 * The query must join article_states for the caller.
 */
async function articleScope(
  query: Omit<NewArticleCountQuery, 'since'> & { q?: string },
  userId: string,
): Promise<{ filters: SQL[]; read: SQL<boolean> } | null> {
  // Resolve the caller's feed ids, always scoped by userId, optionally
  // narrowed by feedId, folderId, and/or attention tier (SPEC-022).
  const subFilters = [eq(subscriptions.userId, userId)];
  if (query.feedId) subFilters.push(eq(subscriptions.feedId, query.feedId));
  // A folder covers its child folders too (#25).
  if (query.folderId) {
    subFilters.push(inArray(subscriptions.folderId, await folderScopeIds(userId, query.folderId)));
  }
  if (query.attention) subFilters.push(eq(subscriptions.attention, query.attention));
  // Hidden feeds drop out of the All-items firehose only; an explicit feed,
  // folder, starred, shared, tier, or search scope still includes them
  // (SPEC-018).
  const isAllItems =
    !query.feedId &&
    !query.folderId &&
    !query.starred &&
    !query.shared &&
    !query.attention &&
    query.q === undefined;
  if (isAllItems) subFilters.push(eq(subscriptions.hideFromAll, false));
  // Starred and Shared are the user's own marks, so they do not need a
  // subscription: they survive an unsubscribe (#16). A feed, folder, or tier
  // narrowing still means "within my subscriptions".
  const isStateScope =
    Boolean(query.starred || query.shared) && !query.feedId && !query.folderId && !query.attention;
  const subs = await db
    .select({ feedId: subscriptions.feedId, attention: subscriptions.attention })
    .from(subscriptions)
    .where(and(...subFilters));
  const feedIds = subs.map((s) => s.feedId);

  // Firehose expiry (SPEC-022): items older than the window count as read at
  // query time (no state writes), until the user has a state row for one
  // (see pastFirehoseExpiry). Bound as a single Postgres array literal of
  // DB-sourced uuids, same trick as mark-read.
  const firehoseIds = subs.filter((s) => s.attention === 'firehose').map((s) => s.feedId);
  const fhArray = `{${firehoseIds.join(',')}}`;
  // The read flag as the user sees it. No state row means unread, except for
  // an expired firehose item.
  const read =
    firehoseIds.length > 0
      ? sql<boolean>`coalesce(${articleStates.read},
          ${articles.feedId} = any(${fhArray}::uuid[]) and ${pastFirehoseExpiry(sortTs)})`
      : sql<boolean>`coalesce(${articleStates.read}, false)`;

  if (feedIds.length === 0 && !isStateScope) return null;

  const filters: SQL[] = isStateScope ? [] : [inArray(articles.feedId, feedIds)];
  if (query.unread !== undefined) filters.push(sql`${read} = ${!query.unread}`);
  if (query.starred) {
    filters.push(sql`coalesce(${articleStates.starred}, false) = true`);
  }
  if (query.shared) {
    filters.push(sql`coalesce(${articleStates.shared}, false) = true`);
  }
  return { filters, read };
}

export async function articleRoutes(app: FastifyInstance): Promise<void> {
  const auth = { preHandler: app.requireAuth };

  // Keyset-paginated list of articles across the caller's subscriptions.
  // Effective sort key is coalesce(publishedAt, fetchedAt) (never null since
  // fetchedAt is NOT NULL), with id as a strict, unique tiebreaker.
  //
  // When `q` is present the route switches to relevance mode: results are
  // ordered by ts_rank DESC, id DESC, pagination uses a (rank, id) cursor, and
  // `sort` is IGNORED (relevance and chronology cannot share one cursor).
  app.get('/articles', auth, async (request, reply) => {
    const query = articleQuerySchema.parse(request.query);
    const userId = request.user!.id;
    const isSearch = query.q !== undefined;
    // Taken before the query runs: anything fetched later is not on this page.
    const asOf = new Date().toISOString();

    // Decode the cursor for the active mode. A chronological cursor sent with
    // `q` (or a search cursor sent without it) fails its decoder -> 400.
    let decoded: CursorPayload | null = null;
    let searchCursor: SearchCursorPayload | null = null;
    if (query.cursor) {
      if (isSearch) {
        searchCursor = decodeSearchCursor(query.cursor);
        if (!searchCursor) return reply.code(400).send(badCursor);
      } else {
        decoded = decodeCursor(query.cursor);
        if (!decoded) return reply.code(400).send(badCursor);
      }
    }

    const scope = await articleScope(query, userId);
    if (!scope) return { items: [], nextCursor: null, asOf } satisfies Paginated<never>;
    const { filters, read } = scope;

    // websearch_to_tsquery understands "exact phrase", -exclude and OR, and
    // never throws on malformed input. An all-stopword query yields an empty
    // tsquery that matches nothing, so search simply returns no rows.
    const tsQuery = sql`websearch_to_tsquery('english', ${query.q ?? ''})`;
    // ::float8 so the cursor comparison is exact (ts_rank returns float4).
    const rankExpr = sql<number>`ts_rank(${articles.searchVector}, ${tsQuery})::float8`;

    if (isSearch) {
      filters.push(sql`${articles.searchVector} @@ ${tsQuery}`);
      if (searchCursor) {
        filters.push(
          sql`(${rankExpr}, ${articles.id}) < (${searchCursor.r}::float8, ${searchCursor.id}::uuid)`,
        );
      }
    } else if (decoded) {
      // Row-value keyset continuation. (a, b) < (c, d) is a < c OR (a = c AND b < d).
      // Bind the cursor timestamp as text cast to timestamptz so the exact
      // (microsecond) value from the previous page is compared, not a truncated Date.
      filters.push(
        query.sort === 'oldest'
          ? sql`(coalesce(${articles.publishedAt}, ${articles.fetchedAt}), ${articles.id}) > (${decoded.t}::timestamptz, ${decoded.id}::uuid)`
          : sql`(coalesce(${articles.publishedAt}, ${articles.fetchedAt}), ${articles.id}) < (${decoded.t}::timestamptz, ${decoded.id}::uuid)`,
      );
    }

    const pageRows = await db
      .select({
        id: articles.id,
        feedId: articles.feedId,
        title: articles.title,
        url: articles.url,
        author: articles.author,
        summary: articles.summary,
        imageUrl: articles.imageUrl,
        publishedAt: articles.publishedAt,
        // Expired firehose items render as read so rows agree with counts.
        read,
        starred: sql<boolean>`coalesce(${articleStates.starred}, false)`,
        // ::text preserves the exact timestamp (microseconds) for the cursor.
        sortTs: sql<string>`coalesce(${articles.publishedAt}, ${articles.fetchedAt})::text`,
        // Rank is selected only in search mode, for the cursor; stripped below.
        ...(isSearch ? { rank: rankExpr } : {}),
      })
      .from(articles)
      .leftJoin(
        articleStates,
        and(eq(articleStates.articleId, articles.id), eq(articleStates.userId, userId)),
      )
      .where(and(...filters))
      .orderBy(
        isSearch
          ? sql`${rankExpr} desc, ${articles.id} desc`
          : query.sort === 'oldest'
            ? sql`${sortTs} asc, ${articles.id} asc`
            : sql`${sortTs} desc, ${articles.id} desc`,
      )
      .limit(query.limit + 1);

    const hasMore = pageRows.length > query.limit;
    const kept = hasMore ? pageRows.slice(0, query.limit) : pageRows;
    const last = kept.at(-1);

    let nextCursor: string | null = null;
    let capped = false;
    if (isSearch) {
      const seen = (searchCursor?.n ?? 0) + kept.length;
      if (hasMore && last && seen < SEARCH_RESULT_CAP) {
        nextCursor = encodeSearchCursor(Number(last.rank ?? 0), last.id, seen);
      } else if (hasMore && seen >= SEARCH_RESULT_CAP) {
        capped = true;
      }
    } else if (hasMore && last) {
      nextCursor = encodeCursor(last.sortTs, last.id);
    }

    const items = kept.map(({ sortTs, rank, ...rest }) => rest);
    return {
      items,
      nextCursor,
      asOf,
      ...(isSearch ? { capped } : {}),
    } satisfies Paginated<(typeof items)[number]>;
  });

  // How many articles joined a list since it was loaded (#30): same scope as
  // GET /articles, fetched after its `asOf`. The web polls this for its
  // "N new articles" bar, so the open list never shifts by itself.
  app.get('/articles/new-count', auth, async (request) => {
    const query = newArticleCountQuerySchema.parse(request.query);
    const userId = request.user!.id;
    const scope = await articleScope(query, userId);
    if (!scope) return { count: 0 };
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(articles)
      .leftJoin(
        articleStates,
        and(eq(articleStates.articleId, articles.id), eq(articleStates.userId, userId)),
      )
      .where(and(...scope.filters, gt(articles.fetchedAt, new Date(query.since))));
    return { count: row?.count ?? 0 };
  });

  // Full article for the reading pane, scoped to the caller's subscriptions.
  app.get('/articles/:id', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const detail = await loadArticleDetail(request.user!.id, id);
    if (!detail) return reply.code(404).send(notFound);
    return detail;
  });

  // Pure read of the Simplified view cache. It never fetches or writes, so a
  // GET navigation cannot trigger extraction; the SPA and offline cache can
  // read the saved snapshot safely.
  app.get('/articles/:id/readable', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const detail = await loadArticleDetail(request.user!.id, id);
    if (!detail) return reply.code(404).send(notFound);
    return detail;
  });

  // Extract the Simplified view snapshot, or force a refresh. This is a POST
  // because it fetches the external page and writes the snapshot.
  app.post(
    '/articles/:id/readable',
    { ...auth, config: { rateLimit: ARTICLE_FETCH_RATE_LIMITS.readable } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const input = readableQuerySchema.parse(request.body ?? {});
      const detail = await loadArticleDetail(request.user!.id, id);
      if (!detail) return reply.code(404).send(notFound);
      const snapshot = await ensureReadableSnapshot(id, { force: input.refresh ?? false });
      return { ...detail, ...snapshot };
    },
  );

  // For the Web view: may the article's own page show in a frame here? Many
  // sites forbid it with a response header, and the browser then shows an
  // empty frame with no reason. POST because it performs an outbound request.
  app.post(
    '/articles/:id/embeddable',
    { ...auth, config: { rateLimit: ARTICLE_FETCH_RATE_LIMITS.embeddable } },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const detail = await loadArticleDetail(request.user!.id, id);
      if (!detail) return reply.code(404).send(notFound);
      if (!detail.url) return { embeddable: false, reason: null } satisfies ArticleEmbeddable;
      return checkEmbeddable(detail.url, appOrigin());
    },
  );

  // Bulk mark-as-read across a feed, a folder's feeds, a tier, or All items, optionally
  // only items older than `before` and only items already stored by
  // `fetchedBefore`. One set-based statement.
  app.post('/articles/mark-read', auth, async (request) => {
    const input = markReadSchema.parse(request.body);
    const userId = request.user!.id;

    // feedId wins over folderId; attention (Must read) narrows to one tier;
    // none of them means All items, which leaves out hidden feeds exactly as
    // the All-items list does. Explicit articleIds came from a list that
    // showed them, so hidden feeds count there.
    const feedIds = await resolveSubscribedFeedIds(userId, {
      feedId: input.feedId,
      folderId: input.folderId,
      attention: input.attention,
      excludeHidden: !input.articleIds,
    });
    // Ids with no other scope (mark read on scroll) reach every article the
    // user may open (canOpen): also a starred or shared one from a feed they
    // left (#16), which the Starred list shows and `m` can mark.
    const byIdsOnly =
      Boolean(input.articleIds) && !input.feedId && !input.folderId && !input.attention;
    // Empty folder / no subs: nothing to mark.
    if (feedIds.length === 0 && !byIdsOnly) return { markedIds: [] } satisfies MarkReadResult;

    // Bind the feed ids as a single Postgres array literal param. (drizzle's sql
    // template expands a JS array into separate params, which breaks any(...).)
    // feedIds are DB-sourced uuids, so the literal is safe and still parameterized.
    const feedIdArray = `{${feedIds.join(',')}}`;
    const inFeeds = sql`a.feed_id = any(${feedIdArray}::uuid[])`;
    const scopeClause = byIdsOnly
      ? sql`(${inFeeds} or exists (
          select 1 from article_states own
          where own.user_id = ${userId}::uuid and own.article_id = a.id
            and (own.starred or own.shared)))`
      : inFeeds;

    // Undated articles fall back to fetched_at so `before` is deterministic.
    const beforeClause = input.before
      ? sql`and coalesce(a.published_at, a.fetched_at) < ${input.before}::timestamptz`
      : sql``;
    // Items stored after the caller's list was produced were never shown.
    const fetchedClause = input.fetchedBefore
      ? sql`and a.fetched_at <= ${input.fetchedBefore}::timestamptz`
      : sql``;
    // Zod checked each id is a uuid, so the array literal is safe (as above).
    const idsClause = input.articleIds
      ? sql`and a.id = any(${`{${input.articleIds.join(',')}}`}::uuid[])`
      : sql``;
    // An expired firehose item with no state row already counts as read
    // (SPEC-022). Leave it alone: a row would change nothing on screen, but
    // the toast would count it, and an Undo would make it unread.
    const notExpiredClause = sql`and not (
      ${pastFirehoseExpiry(sql`coalesce(a.published_at, a.fetched_at)`)}
      and exists (
        select 1 from subscriptions s
        where s.user_id = ${userId}::uuid and s.feed_id = a.feed_id and s.attention = 'firehose')
      and not exists (
        select 1 from article_states st
        where st.user_id = ${userId}::uuid and st.article_id = a.id))`;

    // The conflict guard (read = false) makes this idempotent: already-read
    // articles keep their original read_at, and starred/starred_at survive.
    // RETURNING covers inserted and updated rows only, never the rows the
    // guard skipped, so it is exactly what this call changed (for Undo, #26).
    const rows = await db.execute<{ article_id: string }>(sql`
      insert into article_states (user_id, article_id, read, read_at)
      select ${userId}::uuid, a.id, true, now()
      from articles a
      where ${scopeClause} ${beforeClause} ${fetchedClause} ${idsClause} ${notExpiredClause}
      on conflict (user_id, article_id) do update
        set read = true, read_at = now()
        where article_states.read = false
      returning article_id
    `);

    return { markedIds: rows.map((r) => r.article_id) } satisfies MarkReadResult;
  });

  // Undo a mark-read (#26): only the caller's own rows, only ones still read.
  app.post('/articles/mark-unread', auth, async (request, reply) => {
    const { articleIds } = markUnreadSchema.parse(request.body);
    await db
      .update(articleStates)
      .set({ read: false, readAt: null })
      .where(
        and(
          eq(articleStates.userId, request.user!.id),
          inArray(articleStates.articleId, articleIds),
          eq(articleStates.read, true),
        ),
      );
    return reply.code(204).send();
  });

  // Update read / starred state for a single article (upsert the state row).
  // Only an article the user may open: else a star on any known id would
  // give access to it (canOpen) and start a snapshot fetch of its page.
  app.patch('/articles/:id/state', auth, async (request, reply) => {
    const { id } = request.params as { id: string };
    const input = updateArticleStateSchema.parse(request.body);
    const userId = request.user!.id;
    const now = new Date();
    const access = await openable(userId, id);
    if (!access) return reply.code(404).send(notFound);
    // A first state row takes the read flag the user sees: a star on an
    // expired firehose item must not turn it unread (see pastFirehoseExpiry).
    const read = input.read ?? access.expired;

    const wrote = await db.transaction(async (tx) => {
      // Lock the article row while writing its state. Feed cleanup locks a
      // feed's articles before checking for retained stars/shares, so a
      // concurrent state write is either seen by that check or fails because
      // the article is gone.
      const [locked] = await tx
        .select({ id: articles.id })
        .from(articles)
        .where(eq(articles.id, id))
        .for('key share');
      if (!locked) return false;

      await tx
        .insert(articleStates)
        .values({
          userId,
          articleId: id,
          read,
          starred: input.starred ?? false,
          shared: input.shared ?? false,
          readAt: read ? now : null,
          starredAt: input.starred ? now : null,
          sharedAt: input.shared ? now : null,
          // A note only exists on a shared item.
          shareNote: input.shared ? (input.shareNote ?? null) : null,
        })
        .onConflictDoUpdate({
          target: [articleStates.userId, articleStates.articleId],
          set: {
            ...(input.read !== undefined
              ? { read: input.read, readAt: input.read ? now : null }
              : {}),
            ...(input.starred !== undefined
              ? {
                  starred: input.starred,
                  // Keep the first star time on a repeated star.
                  starredAt: input.starred
                    ? sql`case when ${articleStates.starred} then ${articleStates.starredAt} else now() end`
                    : null,
                }
              : {}),
            ...(input.shared !== undefined
              ? input.shared
                ? {
                    shared: true,
                    // Keep the first share time on a repeated share.
                    sharedAt: sql`case when ${articleStates.shared} then ${articleStates.sharedAt} else now() end`,
                    // A false -> true share starts clean unless this request
                    // sets a note; an already-shared item keeps its note.
                    shareNote:
                      input.shareNote !== undefined
                        ? input.shareNote
                        : sql`case when ${articleStates.shared} then ${articleStates.shareNote} else null end`,
                  }
                : { shared: false, sharedAt: null, shareNote: null }
              : input.shareNote !== undefined
                ? {
                    // A note cannot be stored on an unshared item.
                    shareNote: sql`case when ${articleStates.shared} then ${input.shareNote} else null end`,
                  }
                : {}),
          },
        });
      return true;
    });
    if (!wrote) return reply.code(404).send(notFound);

    // SPEC-024: a star or a share means "keep this". Take the readable copy
    // now, while the page is alive. The reply does not wait (extraction can
    // take 15 s), and a repeat star is free: an attempt already made is kept.
    if (input.starred === true || input.shared === true) {
      void ensureReadableSnapshot(id).catch((err: unknown) =>
        request.log.warn({ err, articleId: id }, 'snapshot capture failed'),
      );
    }

    return reply.code(204).send();
  });
}
