import { FEED_ARTICLES_EVENT, parseFeedArticlesEvent, type FeedArticlesEvent } from '@rss/shared';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';

/** Invalidate only the live summaries; never the article list the user reads. */
export function invalidateLiveQueries(qc: QueryClient): void {
  void qc.invalidateQueries({ queryKey: ['counts'] });
  void qc.invalidateQueries({ queryKey: ['feeds'] });
  void qc.invalidateQueries({ queryKey: ['new-articles'] });
}

function handleEvent(qc: QueryClient, raw: string): boolean {
  const event: FeedArticlesEvent | null = parseFeedArticlesEvent(raw);
  if (!event) return false;
  invalidateLiveQueries(qc);
  return true;
}

const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * Keep sidebar counts, feed state, and the "N new articles" banner fresh from
 * the SSE stream. The browser reconnects on transient errors; when the stream
 * is closed we reconnect with bounded backoff. The 3-minute polling in
 * liveQueryOptions remains active as a fallback.
 */
export function useLiveEvents(): void {
  const qc = useQueryClient();

  useEffect(() => {
    if (typeof EventSource === 'undefined') return;

    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempts = 0;
    let stopped = false;

    const clearRetry = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const scheduleRetry = () => {
      if (stopped || retryTimer) return;
      const delay = Math.min(MAX_RECONNECT_DELAY_MS, 1000 * 2 ** attempts);
      attempts++;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (stopped || source) return;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      const es = new EventSource('/api/events');
      source = es;
      const onArticles = (event: Event) => {
        if (handleEvent(qc, (event as MessageEvent).data)) attempts = 0;
      };
      es.addEventListener(FEED_ARTICLES_EVENT, onArticles);
      es.onopen = () => {
        attempts = 0;
      };
      es.onerror = () => {
        if (es.readyState !== EventSource.CLOSED) return;
        es.removeEventListener(FEED_ARTICLES_EVENT, onArticles);
        es.close();
        if (source === es) source = null;
        scheduleRetry();
      };
    };

    const onOnline = () => {
      attempts = 0;
      clearRetry();
      connect();
    };
    const onOffline = () => {
      clearRetry();
      source?.close();
      source = null;
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    connect();

    return () => {
      stopped = true;
      clearRetry();
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      source?.close();
      source = null;
    };
  }, [qc]);
}
