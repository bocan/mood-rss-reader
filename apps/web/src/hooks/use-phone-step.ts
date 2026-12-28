import { useCallback } from 'react';
import { useLocation, useNavigate } from 'react-router';
import type { ReaderHistoryState } from './use-article-history';

export type PhoneStep = 'feeds' | 'list';

/**
 * Phone-only stacked navigation: feeds -> list (-> reader, driven by the
 * `?article` param). The list step is a history entry with a `phoneList`
 * marker, so the in-app Back chevron and the browser or Android Back button
 * do the same thing. The marker sits beside the article marker so opening and
 * closing an article keeps the list step.
 */
export function usePhoneStep(isPhone: boolean) {
  const location = useLocation();
  const navigate = useNavigate();
  const state = location.state as (ReaderHistoryState & Record<string, unknown>) | null;
  const step: PhoneStep = state?.phoneList ? 'list' : 'feeds';

  const goToList = useCallback(() => {
    if (!isPhone || state?.phoneList) return;
    // Clearing an article runs before this call. Strip it defensively so a
    // stale closure can never push a list entry that still opens it.
    const params = new URLSearchParams(location.search);
    params.delete('article');
    const search = params.toString();
    const to = `${location.pathname}${search ? `?${search}` : ''}${location.hash}`;
    const base =
      state && typeof state === 'object' ? (state as Record<string, unknown>) : undefined;
    navigate(to, { state: { ...base, phoneList: true } });
  }, [isPhone, location.hash, location.pathname, location.search, navigate, state]);

  const backToFeeds = useCallback(() => {
    if (!isPhone || !state?.phoneList) return;
    navigate(-1);
  }, [isPhone, navigate, state]);

  return { step, goToList, backToFeeds };
}
