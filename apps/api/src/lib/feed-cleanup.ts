import { and, eq, or, sql } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  articles,
  articleStates,
  feeds,
  filterRules,
  savedSearches,
  subscriptions,
} from '../db/schema.js';

/**
 * Delete a feed after its last subscriber leaves, but only when nothing still
 * refers to it: no subscriber, no starred or shared article, and no rule or
 * saved search from any user. Those rows cascade from the feed, so deleting it
 * would erase another user's data (or the same user's archive after a URL
 * change).
 *
 * Locks the feed row and its articles so a concurrent subscribe, star or share
 * cannot slip in between the checks and the delete. The article state route
 * takes a matching lock on its article row before writing state.
 */
export async function deleteFeedIfUnused(feedId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    // A concurrent subscribe waits on this lock. If it commits first, the
    // subscription check below sees it and keeps the feed.
    const [feed] = await tx
      .select({ id: feeds.id })
      .from(feeds)
      .where(eq(feeds.id, feedId))
      .for('update');
    if (!feed) return false;

    const [sub] = await tx
      .select({ id: subscriptions.id })
      .from(subscriptions)
      .where(eq(subscriptions.feedId, feedId))
      .limit(1);
    if (sub) return false;

    // Lock the feed's articles. A concurrent state write waits here, then its
    // commit is visible to the retained-state check in the next statement.
    await tx.execute(sql`select id from articles where feed_id = ${feedId}::uuid for update`);

    const [retained] = await tx
      .select({ userId: articleStates.userId })
      .from(articleStates)
      .innerJoin(articles, eq(articles.id, articleStates.articleId))
      .where(
        and(
          eq(articles.feedId, feedId),
          or(eq(articleStates.starred, true), eq(articleStates.shared, true)),
        ),
      )
      .limit(1);
    if (retained) return false;

    const [rule] = await tx
      .select({ id: filterRules.id })
      .from(filterRules)
      .where(eq(filterRules.feedId, feedId))
      .limit(1);
    if (rule) return false;

    const [search] = await tx
      .select({ id: savedSearches.id })
      .from(savedSearches)
      .where(eq(savedSearches.feedId, feedId))
      .limit(1);
    if (search) return false;

    const deleted = await tx.delete(feeds).where(eq(feeds.id, feedId)).returning({ id: feeds.id });
    return deleted.length > 0;
  });
}
