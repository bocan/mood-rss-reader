import { count, eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { feeds, subscriptions } from '../db/schema.js';
import { env } from '../env.js';

export const TOO_MANY_SUBSCRIPTIONS = 'too_many_subscriptions';
export const TOO_MANY_FEEDS = 'too_many_feeds';

export interface QuotaError {
  error: typeof TOO_MANY_SUBSCRIPTIONS | typeof TOO_MANY_FEEDS;
  message: string;
  statusCode: 400;
}

export function subscriptionQuotaMessage(): string {
  return `You can follow up to ${env.MAX_SUBSCRIPTIONS_PER_USER} feeds`;
}

export function feedQuotaMessage(): string {
  return `You can add up to ${env.MAX_FEEDS_PER_USER} feeds`;
}

export async function countUserSubscriptions(userId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId));
  return row?.value ?? 0;
}

export async function countUserCreatedFeeds(userId: string): Promise<number> {
  const [row] = await db
    .select({ value: count() })
    .from(feeds)
    .where(eq(feeds.createdByUserId, userId));
  return row?.value ?? 0;
}

/** Null when the user may add another subscription, else the route error. */
export async function subscriptionQuotaError(userId: string): Promise<QuotaError | null> {
  if ((await countUserSubscriptions(userId)) < env.MAX_SUBSCRIPTIONS_PER_USER) return null;
  return {
    error: TOO_MANY_SUBSCRIPTIONS,
    message: subscriptionQuotaMessage(),
    statusCode: 400,
  };
}

/** Null when the user may create another global feed row, else the route error. */
export async function feedQuotaError(userId: string): Promise<QuotaError | null> {
  if ((await countUserCreatedFeeds(userId)) < env.MAX_FEEDS_PER_USER) return null;
  return {
    error: TOO_MANY_FEEDS,
    message: feedQuotaMessage(),
    statusCode: 400,
  };
}
