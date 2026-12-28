/** SSE event name for newly stored articles. */
export const FEED_ARTICLES_EVENT = 'articles' as const;

/** A feed's newly stored articles, announced over /api/events. */
export interface FeedArticlesEvent {
  feedId: string;
  count: number;
  at: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Parse and validate an SSE event payload; invalid messages are ignored. */
export function parseFeedArticlesEvent(payload: string): FeedArticlesEvent | null {
  try {
    const data = JSON.parse(payload) as Record<string, unknown>;
    if (typeof data.feedId !== 'string' || !UUID_RE.test(data.feedId)) return null;
    if (typeof data.count !== 'number' || !Number.isInteger(data.count) || data.count < 1) {
      return null;
    }
    if (typeof data.at !== 'string' || Number.isNaN(Date.parse(data.at))) return null;
    return { feedId: data.feedId, count: data.count, at: data.at };
  } catch {
    return null;
  }
}
