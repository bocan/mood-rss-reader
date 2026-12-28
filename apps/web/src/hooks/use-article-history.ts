import { useCallback } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { isUuid } from '@/lib/ids';

/** History state shared by the open article and the phone step. */
export interface ReaderHistoryState {
  /** This article entry was pushed from the article list. */
  readerFromList?: boolean;
  /** Phone layout: the feed picker step; absence means the article list. */
  phoneFeeds?: boolean;
  /** Phone list reached after picking from the feed picker; shows Back to feeds. */
  phoneFromFeeds?: boolean;
}

/** Merge the list marker into any existing history state. */
function withListMarker(state: unknown): Record<string, unknown> {
  const base = state && typeof state === 'object' ? (state as Record<string, unknown>) : undefined;
  return { ...base, readerFromList: true };
}

/** Drop only the list marker, keeping other state such as the phone step. */
function withoutListMarker(state: unknown): unknown {
  if (!state || typeof state !== 'object') return null;
  const next = { ...(state as Record<string, unknown>) };
  delete next.readerFromList;
  return Object.keys(next).length > 0 ? next : null;
}

/**
 * The open article lives in `?article=<id>`. This hook keeps that entry and the
 * browser history in step.
 *
 * - Opening an article from the list pushes one entry with a marker, so Back
 *   or Close returns to the list.
 * - Changing the open article replaces that entry, so history never walks
 *   through every article the reader stepped across.
 * - Closing pops the marked entry, or replaces a deep link or auto-opened
 *   entry when there is no list entry behind it. It never pushes a new entry,
 *   so browser Back cannot reopen the closed article.
 * - A scope change clears the article in place with `replace`, so Back never
 *   restores an old article under a different scope.
 */
export function useArticleHistory() {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const rawArticleId = searchParams.get('article');
  // Only a real article UUID may drive fetches and the reader pane.
  const selectedId = isUuid(rawArticleId) ? rawArticleId : null;
  const fromList = Boolean((location.state as ReaderHistoryState | null)?.readerFromList);

  const selectArticle = useCallback(
    (id: string, { replace = false } = {}) => {
      if (!isUuid(id)) return;
      const next = new URLSearchParams(searchParams);
      next.set('article', id);
      if (replace || selectedId !== null) {
        setSearchParams(next, { replace: true, state: location.state });
        return;
      }
      const state = withListMarker(location.state);
      setSearchParams(next, { state });
    },
    [location.state, searchParams, selectedId, setSearchParams],
  );

  const clearArticle = useCallback(
    ({ replace = false } = {}) => {
      if (!searchParams.has('article')) return;
      if (fromList && !replace) {
        navigate(-1);
        return;
      }
      const next = new URLSearchParams(searchParams);
      next.delete('article');
      setSearchParams(next, { replace: true, state: withoutListMarker(location.state) });
    },
    [fromList, location.state, navigate, searchParams, setSearchParams],
  );

  return { selectedId, selectArticle, clearArticle };
}
