import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { feeds } from '../db/schema.js';
import { fetchAndStoreFeed, type FeedRow } from './feed-fetch.js';
import { dropNewFeedIfUnused, type QuotaError } from './quotas.js';

export type CreateFeedResult =
  | { kind: 'created'; feed: FeedRow }
  | { kind: 'quota'; error: QuotaError }
  | { kind: 'invalid'; lastError: string };

/**
 * Insert the global feed row for `feedUrl` through the unique URL index, fetch
 * it once, and reject the row when that first fetch records an error.
 *
 * `checkQuota` runs before the insert so a route can apply its own quota rule
 * (subscription quota, leaving-feed exception, or both). When the fetch fails,
 * the row is dropped only if nothing else refers to it. The caller must also
 * call dropNewFeedIfUnused(feed.id) if its own later work fails.
 */
export async function createFeedAndFetch(
  userId: string,
  feedUrl: string,
  checkQuota: () => Promise<QuotaError | null>,
): Promise<CreateFeedResult> {
  const quota = await checkQuota();
  if (quota) return { kind: 'quota', error: quota };

  let newFeedId: string | null = null;
  try {
    const [inserted] = await db
      .insert(feeds)
      .values({ feedUrl, createdByUserId: userId })
      .onConflictDoUpdate({ target: feeds.feedUrl, set: { updatedAt: new Date() } })
      .returning();
    newFeedId = inserted!.id;

    await fetchAndStoreFeed(inserted!);

    const [feed] = await db.select().from(feeds).where(eq(feeds.id, newFeedId)).limit(1);
    if (feed!.lastError) {
      await dropNewFeedIfUnused(newFeedId);
      return { kind: 'invalid', lastError: feed!.lastError };
    }
    return { kind: 'created', feed: feed! };
  } catch (err) {
    if (newFeedId) await dropNewFeedIfUnused(newFeedId);
    throw err;
  }
}
