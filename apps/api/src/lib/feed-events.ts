import { FEED_ARTICLES_EVENT, parseFeedArticlesEvent, type FeedArticlesEvent } from '@rss/shared';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { client, db } from '../db/index.js';
import { subscriptions } from '../db/schema.js';

/** Postgres NOTIFY channel shared by the API server and the worker process. */
export const FEED_EVENTS_CHANNEL = 'mood_feed_articles';
/** SSE comment interval, below common proxy idle timeouts. */
export const FEED_EVENT_KEEPALIVE_MS = 25_000;
/** Open SSE streams allowed per signed-in user. */
export const MAX_FEED_EVENT_CONNECTIONS_PER_USER = 5;

export interface FeedEventConnection {
  userId: string;
  send(event: FeedArticlesEvent): void;
  close(): void;
}

/**
 * In-process SSE connections grouped by user. Feed events are routed only to
 * users subscribed to that feed.
 */
export class FeedEventHub {
  private readonly connections = new Map<string, Set<FeedEventConnection>>();

  canAdd(userId: string): boolean {
    return (this.connections.get(userId)?.size ?? 0) < MAX_FEED_EVENT_CONNECTIONS_PER_USER;
  }

  add(connection: FeedEventConnection): boolean {
    if (!this.canAdd(connection.userId)) return false;
    let set = this.connections.get(connection.userId);
    if (!set) {
      set = new Set();
      this.connections.set(connection.userId, set);
    }
    set.add(connection);
    return true;
  }

  remove(connection: FeedEventConnection): void {
    const set = this.connections.get(connection.userId);
    if (!set) return;
    set.delete(connection);
    if (set.size === 0) this.connections.delete(connection.userId);
  }

  countForUser(userId: string): number {
    return this.connections.get(userId)?.size ?? 0;
  }

  userIds(): string[] {
    return [...this.connections.keys()];
  }

  send(userIds: Iterable<string>, event: FeedArticlesEvent): void {
    for (const userId of userIds) {
      const set = this.connections.get(userId);
      if (!set) continue;
      for (const connection of [...set]) {
        try {
          connection.send(event);
        } catch {
          this.remove(connection);
        }
      }
    }
  }

  closeAll(): void {
    const all = [...this.connections.values()].flatMap((set) => [...set]);
    this.connections.clear();
    for (const connection of all) {
      try {
        connection.close();
      } catch {
        // Already gone.
      }
    }
  }
}

export const feedEventHub = new FeedEventHub();

/**
 * Publish a new-article update from either the API server (WebSub) or the
 * worker (polling). Uses NOTIFY so every API process receives it. Never throws:
 * a failed event must not stop ingestion; polling remains the fallback.
 */
export async function publishFeedArticles(feedId: string, count: number): Promise<void> {
  if (count < 1) return;
  const event: FeedArticlesEvent = { feedId, count, at: new Date().toISOString() };
  try {
    await db.execute(sql`select pg_notify(${FEED_EVENTS_CHANNEL}, ${JSON.stringify(event)})`);
  } catch {
    console.error('[events] could not publish feed update', feedId);
  }
}

/** Format a feed event as an SSE frame. */
export function sseEventBlock(event: FeedArticlesEvent): string {
  return `event: ${FEED_ARTICLES_EVENT}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Route one Postgres notification to connected users subscribed to the feed. */
export async function deliverFeedEvent(payload: string): Promise<void> {
  const event = parseFeedArticlesEvent(payload);
  if (!event) return;
  const connected = feedEventHub.userIds();
  if (connected.length === 0) return;
  try {
    const rows = await db
      .select({ userId: subscriptions.userId })
      .from(subscriptions)
      .where(and(eq(subscriptions.feedId, event.feedId), inArray(subscriptions.userId, connected)));
    feedEventHub.send(
      rows.map((row) => row.userId),
      event,
    );
  } catch {
    console.error('[events] could not route feed update', event.feedId);
  }
}

interface ListenHandle {
  unlisten: () => Promise<void>;
}

let listenHandle: ListenHandle | null = null;
let listenPromise: Promise<void> | null = null;

/** Start (once) the shared Postgres LISTEN connection for feed events. */
export async function ensureFeedEventListener(): Promise<void> {
  if (listenHandle) return;
  if (!listenPromise) {
    listenPromise = client
      .listen(
        FEED_EVENTS_CHANNEL,
        (payload) => {
          void deliverFeedEvent(payload);
        },
        undefined,
        (err) => {
          console.error('[events] feed event listener error', err.message);
        },
      )
      .then((handle) => {
        listenHandle = handle;
      })
      .finally(() => {
        listenPromise = null;
      });
  }
  await listenPromise;
}

/** Stop the Postgres LISTEN connection (app shutdown). */
export async function stopFeedEventListener(): Promise<void> {
  const handle = listenHandle;
  listenHandle = null;
  if (!handle) return;
  try {
    await handle.unlisten();
  } catch {
    // The connection may already be gone during shutdown.
  }
}
