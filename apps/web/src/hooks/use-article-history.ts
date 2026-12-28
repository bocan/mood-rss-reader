import { useCallback } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { isUuid } from '@/lib/ids';

/** History state on an article entry that was pushed from the article list. */
export interface ReaderHistoryState {
  readerFromList?: boolean;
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
      const state: ReaderHistoryState = { readerFromList: true };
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
      setSearchParams(next, { replace: true, state: null });
    },
    [fromList, navigate, searchParams, setSearchParams],
  );

  return { selectedId, selectArticle, clearArticle };
}
