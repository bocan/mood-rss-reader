import type { QueryClient } from '@tanstack/react-query';
import { OFFLINE_API_CACHE } from './offline-cache';
import { persister } from './persister';
import { USER_STORAGE_KEYS } from './storage-keys';

export const SESSION_KEY = ['auth', 'me'] as const;

function isSessionKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === SESSION_KEY[0] && queryKey[1] === SESSION_KEY[1];
}

/**
 * Remove every cached trace of the current user from memory, IndexedDB, the
 * service worker cache, and localStorage. The session query entry stays so the
 * caller can set it to the next user or to null.
 */
export async function clearClientCaches(qc: QueryClient): Promise<void> {
  const notSession = (query: { queryKey: readonly unknown[] }) => !isSessionKey(query.queryKey);
  await qc.cancelQueries({ predicate: notSession });
  qc.removeQueries({ predicate: notSession });
  qc.getMutationCache().clear();

  const removals: Promise<unknown>[] = [
    Promise.resolve()
      .then(() => persister.removeClient())
      .catch(() => {}),
  ];
  if (typeof window !== 'undefined' && 'caches' in window) {
    removals.push(Promise.resolve(caches.delete(OFFLINE_API_CACHE)).catch(() => {}));
  }
  await Promise.all(removals);

  if (typeof window !== 'undefined') {
    try {
      for (const key of USER_STORAGE_KEYS) window.localStorage.removeItem(key);
    } catch {
      // Storage is unavailable; there is no local data to clear.
    }
  }
}

/** Mark the current session ended and remove every cached trace of the user. */
export async function expireSession(qc: QueryClient): Promise<void> {
  qc.setQueryData(SESSION_KEY, null);
  await clearClientCaches(qc);
}
