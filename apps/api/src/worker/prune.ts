import { and, eq, inArray, notExists, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import { articleStates, articles } from '../db/schema.js';
import { getAppSettings } from '../lib/app-settings.js';

/** Each feed's newest articles, by date, are never pruned, however old. */
export const KEEP_NEWEST_PER_FEED = 100;
/** The prune runs at most this often in one worker process. */
export const PRUNE_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * Delete articles older than the retention window (SPEC-024). The admin sets
 * it; null (the default) keeps everything, and this returns 0 without a
 * query. Returns the number of articles deleted. Their article_states rows go
 * with them (on delete cascade).
 *
 * An article is kept when ANY of these is true:
 * - someone starred or shared it (a star means "keep this");
 * - it is one of its feed's newest KEEP_NEWEST_PER_FEED by date. Anything
 *   still in the feed XML is among these for any feed that lists up to that
 *   many items, so a poll can never re-import a pruned item as new and
 *   unread. A sparse blog keeps its whole window this way too;
 * - it was fetched within the window. A new subscription to a feed that
 *   lists old posts keeps them for the whole window, not one night.
 *
 * Invariant: with the 30-day floor on the setting and the guards above, a
 * prune cannot make a feed's current items come back as new. The one gap is
 * a feed whose XML lists more than KEEP_NEWEST_PER_FEED items older than the
 * window: those can come back once per window.
 */
export async function pruneOldArticles(): Promise<number> {
  const { articleRetentionDays: days } = await getAppSettings();
  if (days === null) return 0;

  const count = await db.transaction(async (tx) => {
    // Find the candidates that pass the age and newest-per-feed guards.
    const candidates = await tx.execute<{ id: string }>(sql`
      with ranked as (
        select id,
          published_at,
          fetched_at,
          row_number() over (
            partition by feed_id
            order by coalesce(published_at, fetched_at) desc, id desc
          ) as rn
        from articles
      )
      select id from ranked
      where rn > ${KEEP_NEWEST_PER_FEED}
        and coalesce(published_at, fetched_at) < now() - make_interval(days => ${days})
        and fetched_at < now() - make_interval(days => ${days})
        and not exists (
          select 1 from article_states st
          where st.article_id = ranked.id and (st.starred or st.shared)
        )
      order by id
    `);
    if (candidates.length === 0) return 0;

    // Lock the candidate rows before checking retained state. This matches the
    // state route (article FOR KEY SHARE, then article_states write) and feed
    // cleanup (lock feed/articles, then check article_states). A concurrent
    // star or share either commits before this lock and is seen below, or waits
    // until the article is gone and then fails instead of being cascaded away.
    const locked = await tx
      .select({ id: articles.id })
      .from(articles)
      .where(
        inArray(
          articles.id,
          candidates.map((row) => row.id),
        ),
      )
      .orderBy(articles.id)
      .for('update');
    if (locked.length === 0) return 0;

    // Check retained states in a later statement so the snapshot includes any
    // state that committed while this transaction waited for the row locks.
    const deleted = await tx
      .delete(articles)
      .where(
        and(
          inArray(
            articles.id,
            locked.map((row) => row.id),
          ),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(articleStates)
              .where(
                and(
                  eq(articleStates.articleId, articles.id),
                  or(eq(articleStates.starred, true), eq(articleStates.shared, true)),
                ),
              ),
          ),
        ),
      )
      .returning({ id: articles.id });
    return deleted.length;
  });

  console.log(`[worker] pruned ${count} article(s) older than ${days} days`);
  return count;
}

/**
 * Runs `prune` at most once per `everyMs`. The first call runs at once, so a
 * worker restart prunes on its first tick (idempotent and cheap). A failed
 * run still waits a full interval: a broken delete should not retry on
 * every tick.
 */
export function pruneScheduler(prune: () => Promise<number>, everyMs = PRUNE_EVERY_MS) {
  let lastRunAt: number | null = null;
  return async (now = Date.now()): Promise<number | null> => {
    if (lastRunAt !== null && now - lastRunAt < everyMs) return null;
    lastRunAt = now;
    return prune();
  };
}
