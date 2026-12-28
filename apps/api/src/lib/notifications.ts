import type { NotificationMode } from '@rss/shared';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { db } from '../db/index.js';
import {
  articleStates,
  feeds,
  notificationDeliveries,
  notificationSettings,
  subscriptions,
} from '../db/schema.js';
import { publicFetchHeaders } from './http-dispatcher.js';
import { USER_AGENT } from './user-agent.js';

export const NOTIFICATION_DELIVERY_DEADLINE_MS = 8_000;
const NOTIFICATION_DELIVERY_CONCURRENCY = 8;

export interface NotificationArticle {
  id: string;
  title: string | null;
  url: string | null;
  publishedAt?: Date | null;
}

export interface WebhookPayload {
  event: 'new_article' | 'test';
  article?: {
    id: string;
    title: string | null;
    url: string | null;
    publishedAt: string | null;
    feedId: string;
    feedTitle: string | null;
  };
  message?: string;
}

/** Whether a user's notification mode includes this subscription tier. */
export function notificationModeAllows(mode: string, attention: string): boolean {
  const typed = mode as NotificationMode;
  if (typed === 'all') return true;
  if (typed === 'must_read') return attention === 'precious';
  return false;
}

function parseClock(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Whether `now` falls inside the quiet-hours window, evaluated in the user's
 * timezone. Both null means off; equal start and end means a zero-length
 * window (also off). A window whose end is earlier than its start wraps
 * midnight.
 */
export function isQuietHours(
  start: string | null,
  end: string | null,
  timeZone: string,
  now: Date,
): boolean {
  if (start === null || end === null) return false;
  const from = parseClock(start);
  const to = parseClock(end);
  if (from === null || to === null || from === to) return false;

  let localMinutes: number;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now);
    const hour = Number(parts.find((part) => part.type === 'hour')?.value);
    const minute = Number(parts.find((part) => part.type === 'minute')?.value);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return false;
    localMinutes = (hour % 24) * 60 + minute;
  } catch {
    return false;
  }

  if (from < to) return localMinutes >= from && localMinutes < to;
  return localMinutes >= from || localMinutes < to;
}

/** Send one JSON POST to a webhook. Never throws and never logs the URL. */
export async function deliverWebhook(targetUrl: string, payload: WebhookPayload): Promise<boolean> {
  try {
    const res = await publicFetchHeaders(targetUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': USER_AGENT,
      },
      body: JSON.stringify(payload),
      deadlineMs: NOTIFICATION_DELIVERY_DEADLINE_MS,
      headersTimeout: NOTIFICATION_DELIVERY_DEADLINE_MS,
      bodyTimeout: NOTIFICATION_DELIVERY_DEADLINE_MS,
    });
    return res.statusCode >= 200 && res.statusCode < 300;
  } catch {
    return false;
  }
}

export function newArticlePayload(
  feedId: string,
  feedTitle: string | null,
  article: NotificationArticle,
): WebhookPayload {
  return {
    event: 'new_article',
    article: {
      id: article.id,
      title: article.title,
      url: article.url,
      publishedAt: article.publishedAt?.toISOString() ?? null,
      feedId,
      feedTitle,
    },
  };
}

export function testNotificationPayload(): WebhookPayload {
  return {
    event: 'test',
    message: 'Mood Reader test notification.',
  };
}

/** Send the test message to an already-saved target. Never throws. */
export async function sendTestNotification(targetUrl: string): Promise<boolean> {
  return deliverWebhook(targetUrl, testNotificationPayload());
}

/**
 * Notify every eligible subscriber about newly inserted articles. Runs after
 * ingestion and filter rules, so an article a rule marked read is skipped.
 * Deduplicates by (user, article) before sending. Never throws: notification
 * trouble must not stop feed ingestion or other targets.
 */
export async function dispatchNewArticleNotifications(
  feedId: string,
  articles: readonly NotificationArticle[],
  now = new Date(),
): Promise<number> {
  if (articles.length === 0) return 0;
  try {
    const recipients = await db
      .select({
        userId: notificationSettings.userId,
        mode: notificationSettings.mode,
        targetUrl: notificationSettings.targetUrl,
        quietHoursStart: notificationSettings.quietHoursStart,
        quietHoursEnd: notificationSettings.quietHoursEnd,
        timezone: notificationSettings.timezone,
        attention: subscriptions.attention,
      })
      .from(notificationSettings)
      .innerJoin(
        subscriptions,
        and(
          eq(subscriptions.userId, notificationSettings.userId),
          eq(subscriptions.feedId, feedId),
        ),
      )
      .where(and(ne(notificationSettings.mode, 'off'), isNotNull(notificationSettings.targetUrl)));
    if (recipients.length === 0) return 0;

    const articleIds = articles.map((article) => article.id);
    const readStates = await db
      .select({ userId: articleStates.userId, articleId: articleStates.articleId })
      .from(articleStates)
      .where(and(inArray(articleStates.articleId, articleIds), eq(articleStates.read, true)));
    const readKeys = new Set(readStates.map((row) => `${row.userId}:${row.articleId}`));

    const pairs: { userId: string; articleId: string }[] = [];
    const targets = new Map<string, string>();
    for (const recipient of recipients) {
      if (!recipient.targetUrl) continue;
      if (!notificationModeAllows(recipient.mode, recipient.attention)) continue;
      if (
        isQuietHours(recipient.quietHoursStart, recipient.quietHoursEnd, recipient.timezone, now)
      ) {
        continue;
      }
      for (const article of articles) {
        const key = `${recipient.userId}:${article.id}`;
        if (readKeys.has(key)) continue;
        pairs.push({ userId: recipient.userId, articleId: article.id });
        targets.set(key, recipient.targetUrl);
      }
    }
    if (pairs.length === 0) return 0;

    const claims = await db
      .insert(notificationDeliveries)
      .values(pairs)
      .onConflictDoNothing()
      .returning({
        userId: notificationDeliveries.userId,
        articleId: notificationDeliveries.articleId,
      });
    if (claims.length === 0) return 0;

    const [feed] = await db
      .select({ title: feeds.title })
      .from(feeds)
      .where(eq(feeds.id, feedId))
      .limit(1);
    const feedTitle = feed?.title ?? null;
    const articleById = new Map(articles.map((article) => [article.id, article]));

    let delivered = 0;
    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < claims.length) {
        const claim = claims[index++]!;
        const key = `${claim.userId}:${claim.articleId}`;
        const targetUrl = targets.get(key);
        const article = articleById.get(claim.articleId);
        if (!targetUrl || !article) continue;
        const ok = await deliverWebhook(targetUrl, newArticlePayload(feedId, feedTitle, article));
        if (ok) delivered++;
        else console.error('[notifications] delivery failed for article', claim.articleId);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(NOTIFICATION_DELIVERY_CONCURRENCY, claims.length) }, worker),
    );
    return delivered;
  } catch {
    console.error('[notifications] could not dispatch notifications for feed', feedId);
    return 0;
  }
}
