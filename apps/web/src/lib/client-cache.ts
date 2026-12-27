import type { QueryClient } from '@tanstack/react-query';
import { OFFLINE_API_CACHE } from './offline-cache';
import { persister } from './persister';
import { USER_STORAGE_KEYS } from './storage-keys';

export const SESSION_KEY = ['auth', 'me'] as const;

function isSessionKey(queryKey: readonly unknown[]): boolean {
  return queryKey[0] === SESSION_KEY[0] && queryKey[1] === SESSION_KEY[1];
}

export interface ClearClientCachesOptions {
  /** Keep one pending mutation with this key (the logout that is clearing). */
  keepMutationKey?: readonly unknown[];
}

function sameMutationKey(key: readonly unknown[] | undefined, target: readonly unknown[]): boolean {
  return (
    key !== undefined &&
    key.length === target.length &&
    key.every((part, index) => part === target[index])
  );
}

/**
 * Remove every cached trace of the current user from memory, IndexedDB, the
 * service worker cache, and localStorage. The session query entry stays so the
 * caller can set it to the next user or to null.
 */
export async function clearClientCaches(
  qc: QueryClient,
  options: ClearClientCachesOptions = {},
): Promise<void> {
  const notSession = (query: { queryKey: readonly unknown[] }) => !isSessionKey(query.queryKey);
  await qc.cancelQueries({ predicate: notSession });
  qc.removeQueries({ predicate: notSession });
  const mutations = qc.getMutationCache();
  if (options.keepMutationKey) {
    for (const mutation of mutations.getAll()) {
      if (
        mutation.state.status !== 'pending' ||
        !sameMutationKey(mutation.options.mutationKey, options.keepMutationKey)
      ) {
        mutations.remove(mutation);
      }
    }
  } else {
    mutations.clear();
  }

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
export async function expireSession(
  qc: QueryClient,
  options: ClearClientCachesOptions = {},
): Promise<void> {
  qc.setQueryData(SESSION_KEY, null);
  await clearClientCaches(qc, options);
}
