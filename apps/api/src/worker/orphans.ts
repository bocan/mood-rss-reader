import { and, eq, isNotNull, lte, notExists, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  articleStates,
  articles,
  feeds,
  filterRules,
  savedSearches,
  subscriptions,
} from '../db/schema.js';
import { deleteFeedIfUnused } from '../lib/feed-cleanup.js';

/** How long an unsubscribed feed stays restorable before the worker reaps it. */
export const ORPHAN_FEED_RESTORE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const ORPHAN_FEED_REAP_BATCH = 100;

/**
 * Delete orphan feeds past their restore window when nothing retains them.
 * Candidate rows are checked again under locks by deleteFeedIfUnused, so a
 * concurrent subscribe, star, share, rule, or saved search wins.
 */
export async function reapOrphanFeeds(now = Date.now()): Promise<number> {
  const cutoff = new Date(now - ORPHAN_FEED_RESTORE_WINDOW_MS);
  const candidates = await db
    .select({ id: feeds.id })
    .from(feeds)
    .where(
      and(
        isNotNull(feeds.orphanedAt),
        lte(feeds.orphanedAt, cutoff),
        notExists(
          db
            .select({ one: sql`1` })
            .from(subscriptions)
            .where(eq(subscriptions.feedId, feeds.id)),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(filterRules)
            .where(eq(filterRules.feedId, feeds.id)),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(savedSearches)
            .where(eq(savedSearches.feedId, feeds.id)),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(articleStates)
            .innerJoin(articles, eq(articles.id, articleStates.articleId))
            .where(
              and(
                eq(articles.feedId, feeds.id),
                or(eq(articleStates.starred, true), eq(articleStates.shared, true)),
              ),
            ),
        ),
      ),
    )
    .orderBy(feeds.orphanedAt)
    .limit(ORPHAN_FEED_REAP_BATCH);

  let deleted = 0;
  for (const feed of candidates) {
    if (await deleteFeedIfUnused(feed.id)) deleted++;
  }
  return deleted;
}
