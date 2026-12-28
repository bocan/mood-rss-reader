import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { ReaderHistoryState } from './use-article-history';

export type PhoneStep = 'feeds' | 'list';

/**
 * Phone-only stacked navigation: feeds -> list (-> reader, driven by the
 * `?article` param). Phones open on the list; the feed picker is a pushed
 * step. Selecting a feed from the picker pushes a list entry marked so the
 * Back to feeds chevron can pop back to the picker.
 */
export function usePhoneStep(isPhone: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as (ReaderHistoryState & Record<string, unknown>) | null;
  const step: PhoneStep = state?.phoneFeeds ? 'feeds' : 'list';
  const fromFeeds = isPhone && Boolean(state?.phoneFromFeeds);

  const target = useCallback(
    (stripArticle: boolean) => {
      const params = new URLSearchParams(location.search);
      if (stripArticle) params.delete('article');
      const search = params.toString();
      return `${location.pathname}${search ? `?${search}` : ''}${location.hash}`;
    },
    [location.hash, location.pathname, location.search],
  );

  const goToList = useCallback(() => {
    if (!isPhone || !state?.phoneFeeds) return;
    // Clearing an article runs before this call. Strip it defensively so a
    // stale closure can never push a list entry that still opens it.
    const to = target(true);
    const base =
      state && typeof state === 'object' ? (state as Record<string, unknown>) : undefined;
    const nextState: Record<string, unknown> = { ...base, phoneFromFeeds: true };
    delete nextState.phoneFeeds;
    navigate(to, { state: nextState });
  }, [isPhone, navigate, state, target]);

  const backToFeeds = useCallback(() => {
    if (!isPhone || state?.phoneFeeds) return;
    // A list reached from the picker pops back to that same picker entry.
    if (state?.phoneFromFeeds) {
      navigate(-1);
      return;
    }
    const to = target(true);
    const base =
      state && typeof state === 'object' ? (state as Record<string, unknown>) : undefined;
    navigate(to, { state: { ...base, phoneFeeds: true } });
  }, [isPhone, navigate, state, target]);

  return { step, fromFeeds, goToList, backToFeeds };
}
