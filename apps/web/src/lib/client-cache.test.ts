import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { clearClientCaches, expireSession, SESSION_KEY } from './client-cache';
import { OFFLINE_API_CACHE } from './offline-cache';
import { persister } from './persister';
import { SIDEBAR_COLLAPSED_STORAGE_KEY, USER_STORAGE_KEYS } from './storage-keys';

let qc: QueryClient;
let removeClient: ReturnType<typeof vi.spyOn>;
let deleteCache: ReturnType<typeof vi.fn>;

beforeEach(() => {
  qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  removeClient = vi.spyOn(persister, 'removeClient').mockResolvedValue(undefined);
  deleteCache = vi.fn().mockResolvedValue(true);
  Object.defineProperty(window, 'caches', {
    configurable: true,
    value: { delete: deleteCache },
  });
  window.localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'caches');
});

describe('clearClientCaches', () => {
  test('clears user queries, mutations, persisted data, service worker cache, and account keys', async () => {
    qc.setQueryData(SESSION_KEY, { id: 'old-user' });
    qc.setQueryData(['articles', {}], { pages: [] });
    qc.setQueryData(['settings'], { theme: 'midnight' });
    const pending = qc.getMutationCache().build(qc, {
      mutationFn: () => new Promise(() => {}),
    });
    void pending.execute(undefined);

    for (const key of USER_STORAGE_KEYS) window.localStorage.setItem(key, 'old');
    window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, 'true');
    window.localStorage.setItem('unrelated', 'keep');

    await clearClientCaches(qc);

    expect(qc.getQueryData(['articles', {}])).toBeUndefined();
    expect(qc.getQueryData(['settings'])).toBeUndefined();
    expect(qc.getQueryData(SESSION_KEY)).toEqual({ id: 'old-user' });
    expect(qc.getMutationCache().getAll()).toHaveLength(0);
    expect(removeClient).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith(OFFLINE_API_CACHE);
    for (const key of USER_STORAGE_KEYS) {
      expect(window.localStorage.getItem(key), key).toBeNull();
    }
    expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('true');
    expect(window.localStorage.getItem('unrelated')).toBe('keep');
  });

  test('expireSession clears user data and sets the session to null', async () => {
    qc.setQueryData(SESSION_KEY, { id: 'old-user' });
    qc.setQueryData(['feeds'], { items: [] });

    await expireSession(qc);

    expect(qc.getQueryData(SESSION_KEY)).toBeNull();
    expect(qc.getQueryData(['feeds'])).toBeUndefined();
    expect(removeClient).toHaveBeenCalledTimes(1);
    expect(deleteCache).toHaveBeenCalledWith(OFFLINE_API_CACHE);
  });
});
