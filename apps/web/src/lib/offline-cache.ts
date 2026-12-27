/** Workbox cache that holds the offline-reading API responses. */
export const OFFLINE_API_CACHE = 'api-cache';

interface OfflineCacheMatch {
  url: URL;
  request: { method: string };
}

/**
 * Whether a service worker request is a read-only API response needed for
 * offline reading: article lists and details, feeds, and unread counts.
 * Search, auth, admin, profile, settings, and export responses are never
 * cached.
 *
 * Keep this function self-contained. Workbox serializes its source into the
 * generated service worker, so it cannot call imported helpers.
 */
export function shouldCacheOfflineApiRequest({ url, request }: OfflineCacheMatch): boolean {
  if (request.method !== 'GET') return false;
  if (url.origin !== self.location.origin) return false;
  if (url.pathname === '/api/articles') return !url.searchParams.has('q');
  if (url.pathname === '/api/feeds' || url.pathname === '/api/counts') return true;
  return /^\/api\/articles\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    url.pathname,
  );
}
