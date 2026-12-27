import { and, count, eq, exists, ne, or, sql } from 'drizzle-orm';
import { db, type Database } from '../db/index.js';
import { feeds, subscriptions } from '../db/schema.js';
import { env } from '../env.js';
import { deleteFeedIfUnused } from './feed-cleanup.js';
import type { Tx } from './ordering.js';

export const TOO_MANY_SUBSCRIPTIONS = 'too_many_subscriptions';
export const TOO_MANY_FEEDS = 'too_many_feeds';

type QuotaCode = typeof TOO_MANY_SUBSCRIPTIONS | typeof TOO_MANY_FEEDS;

export interface QuotaError {
  error: QuotaCode;
  message: string;
  statusCode: 400;
}

/** The pool or a transaction: anything that can run a select. */
type Reader = Pick<Database, 'select'>;

function quotaError(code: QuotaCode): QuotaError {
  const message =
    code === TOO_MANY_SUBSCRIPTIONS
      ? `You can follow up to ${env.MAX_SUBSCRIPTIONS_PER_USER} feeds`
      : `You can add up to ${env.MAX_FEEDS_PER_USER} feeds`;
  return { error: code, message, statusCode: 400 };
}

/**
 * Thrown by withUserQuota. The app's error handler answers with `name`,
 * `message` and `statusCode`, which gives the same body as a QuotaError.
 */
export class QuotaExceededError extends Error {
  readonly statusCode: number;
  constructor(code: QuotaCode) {
    const { message, statusCode } = quotaError(code);
    super(message);
    this.name = code;
    this.statusCode = statusCode;
  }
}

async function countUserSubscriptions(reader: Reader, userId: string): Promise<number> {
  const [row] = await reader
    .select({ value: count() })
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId));
  return row?.value ?? 0;
}

/**
 * Feeds this user was first to add that somebody still follows. A feed row
 * outlives its subscribers (so an unsubscribe can be undone), and counting the
 * unused ones would block a user for good with nothing left to remove.
 *
 * `leavingFeedId` is a feed the user is about to unfollow: their own
 * subscription to it does not count.
 */
async function countUserCreatedFeeds(
  reader: Reader,
  userId: string,
  leavingFeedId?: string,
): Promise<number> {
  const [row] = await reader
    .select({ value: count() })
    .from(feeds)
    .where(
      and(
        eq(feeds.createdByUserId, userId),
        exists(
          reader
            .select({ one: sql`1` })
            .from(subscriptions)
            .where(
              and(
                eq(subscriptions.feedId, feeds.id),
                leavingFeedId
                  ? or(ne(subscriptions.userId, userId), ne(subscriptions.feedId, leavingFeedId))
                  : undefined,
              ),
            ),
        ),
      ),
    );
  return row?.value ?? 0;
}

/**
 * Null when the user may add another subscription, else the route error. An
 * early check, to refuse before a slow fetch; withUserQuota is the real limit.
 */
export async function subscriptionQuotaError(userId: string): Promise<QuotaError | null> {
  if ((await countUserSubscriptions(db, userId)) < env.MAX_SUBSCRIPTIONS_PER_USER) return null;
  return quotaError(TOO_MANY_SUBSCRIPTIONS);
}

async function countStoredUserFeeds(
  reader: Reader,
  userId: string,
  leavingFeedId?: string,
): Promise<number> {
  const [row] = await reader
    .select({ value: count() })
    .from(feeds)
    .where(
      and(
        eq(feeds.createdByUserId, userId),
        leavingFeedId ? ne(feeds.id, leavingFeedId) : undefined,
      ),
    );
  return row?.value ?? 0;
}

/**
 * Null when the user may add another new feed, else the route error. An early
 * check, like subscriptionQuotaError. For `leavingFeedId`, see
 * countUserCreatedFeeds.
 */
export async function feedQuotaError(
  userId: string,
  leavingFeedId?: string,
): Promise<QuotaError | null> {
  const created = await countUserCreatedFeeds(db, userId, leavingFeedId);
  if (created >= env.MAX_FEEDS_PER_USER) return quotaError(TOO_MANY_FEEDS);
  const stored = await countStoredUserFeeds(db, userId, leavingFeedId);
  if (stored >= env.MAX_CREATED_FEEDS_PER_USER) {
    return {
      error: TOO_MANY_FEEDS,
      message: `You can add up to ${env.MAX_CREATED_FEEDS_PER_USER} feeds in total`,
      statusCode: 400,
    };
  }
  return null;
}

/**
 * Run a write to the user's subscriptions in a transaction, and roll it back
 * with a QuotaExceededError when it takes the user over a quota. A lock per
 * user makes parallel requests wait for each other, so they cannot all pass on
 * the same count. Keep slow work, such as a fetch, out of `run`.
 *
 * Only a write that raises a count can fail. A user who is over a limit that
 * was lowered later can still move, restore or skip without an error.
 */
export async function withUserQuota<T>(userId: string, run: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`user-quota:${userId}`}, 0))`,
    );
    const subscriptionsBefore = await countUserSubscriptions(tx, userId);
    const feedsBefore = await countUserCreatedFeeds(tx, userId);
    const result = await run(tx);
    const subscriptionsAfter = await countUserSubscriptions(tx, userId);
    const feedsAfter = await countUserCreatedFeeds(tx, userId);
    if (
      subscriptionsAfter > subscriptionsBefore &&
      subscriptionsAfter > env.MAX_SUBSCRIPTIONS_PER_USER
    ) {
      throw new QuotaExceededError(TOO_MANY_SUBSCRIPTIONS);
    }
    if (feedsAfter > feedsBefore && feedsAfter > env.MAX_FEEDS_PER_USER) {
      throw new QuotaExceededError(TOO_MANY_FEEDS);
    }
    return result;
  });
}

/**
 * Delete a feed row that a request just made and then could not use. Reuses
 * the safe cleanup check: keep the row when any subscription, retained star
 * or share, rule, or saved search still refers to it.
 */
export async function dropNewFeedIfUnused(feedId: string): Promise<void> {
  await deleteFeedIfUnused(feedId);
}
