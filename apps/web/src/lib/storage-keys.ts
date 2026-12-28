/** localStorage keys that mirror state for the signed-in account. */
export const SETTINGS_STORAGE_KEY = 'rss-settings';
export const THEME_STORAGE_KEY = 'rss-theme';
export const FEED_SORT_STORAGE_KEY = 'reader:feed-sort';
export const SIDEBAR_EXPANDED_STORAGE_KEY = 'reader:sidebar-expanded';
export const LEGACY_UNREAD_ONLY_KEY = 'reader:unread-only';
/** Last feed/folder/scope opened on a phone, restored after a reload (#409). */
export const PHONE_SCOPE_STORAGE_KEY = 'reader:phone-scope';
/** Cached user identity for a cold offline launch (#311). */
export const OFFLINE_SESSION_STORAGE_KEY = 'reader:session';

/** Device layout state. It holds no account data, so identity changes keep it. */
export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'reader:sidebar-collapsed';

/** Keys cleared when a different account signs in or the session ends. */
export const USER_STORAGE_KEYS = [
  SETTINGS_STORAGE_KEY,
  THEME_STORAGE_KEY,
  FEED_SORT_STORAGE_KEY,
  SIDEBAR_EXPANDED_STORAGE_KEY,
  LEGACY_UNREAD_ONLY_KEY,
  PHONE_SCOPE_STORAGE_KEY,
  OFFLINE_SESSION_STORAGE_KEY,
] as const;
