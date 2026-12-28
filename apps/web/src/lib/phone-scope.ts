import { ATTENTION_TIERS, type AttentionTier } from '@rss/shared';
import type { ArticleFilters } from '@/hooks/use-articles';
import { isUuid } from './ids';
import { PHONE_SCOPE_STORAGE_KEY } from './storage-keys';

export type RememberedPhoneScope = Pick<
  ArticleFilters,
  'feedId' | 'folderId' | 'starred' | 'shared' | 'attention'
>;

/** Read the last phone scope from localStorage, ignoring malformed fields. */
export function readPhoneScope(): RememberedPhoneScope {
  try {
    const raw = window.localStorage.getItem(PHONE_SCOPE_STORAGE_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (!data || typeof data !== 'object') return {};
    const scope: RememberedPhoneScope = {};
    if (typeof data.feedId === 'string' && isUuid(data.feedId)) scope.feedId = data.feedId;
    if (typeof data.folderId === 'string' && isUuid(data.folderId)) scope.folderId = data.folderId;
    if (data.starred === true) scope.starred = true;
    if (data.shared === true) scope.shared = true;
    if (
      typeof data.attention === 'string' &&
      (ATTENTION_TIERS as readonly string[]).includes(data.attention)
    ) {
      scope.attention = data.attention as AttentionTier;
    }
    return scope;
  } catch {
    return {};
  }
}

/** Save the phone's current scope; All items clears the remembered entry. */
export function writePhoneScope(filters: RememberedPhoneScope): void {
  const scope: RememberedPhoneScope = {};
  if (filters.feedId) scope.feedId = filters.feedId;
  if (filters.folderId) scope.folderId = filters.folderId;
  if (filters.starred) scope.starred = true;
  if (filters.shared) scope.shared = true;
  if (filters.attention) scope.attention = filters.attention;
  try {
    if (Object.keys(scope).length === 0) {
      window.localStorage.removeItem(PHONE_SCOPE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(PHONE_SCOPE_STORAGE_KEY, JSON.stringify(scope));
    }
  } catch {
    // Display convenience only; ignore quota/private-mode failures.
  }
}
