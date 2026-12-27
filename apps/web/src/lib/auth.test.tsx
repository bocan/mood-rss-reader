import type { PublicUser } from '@rss/shared';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { useLogin, useLogout, useRegister, useSession } from './auth';
import { SESSION_KEY } from './client-cache';
import { OFFLINE_API_CACHE } from './offline-cache';
import { readRememberedUser, rememberUser } from './offline-session';
import { persister } from './persister';
import {
  OFFLINE_SESSION_STORAGE_KEY,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  USER_STORAGE_KEYS,
} from './storage-keys';

let qc: QueryClient;
let fetchMock: ReturnType<typeof vi.fn>;
let removeClient: ReturnType<typeof vi.spyOn>;
let deleteCache: ReturnType<typeof vi.fn>;

const OLD_USER = {
  id: 'old-user',
  email: 'old@example.com',
  username: 'old',
  displayName: 'Old',
  role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
} as PublicUser;

const NEW_USER = {
  id: 'new-user',
  email: 'new@example.com',
  username: 'new',
  displayName: 'New',
  role: 'user',
  createdAt: '2026-01-02T00:00:00.000Z',
} as PublicUser;

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

function seedOldUser(): void {
  qc.setQueryData(SESSION_KEY, OLD_USER);
  qc.setQueryData(['articles', {}], { pages: [] });
  qc.setQueryData(['admin', 'users'], [OLD_USER]);
  for (const key of USER_STORAGE_KEYS) {
    if (key !== OFFLINE_SESSION_STORAGE_KEY) window.localStorage.setItem(key, 'old');
  }
  rememberUser(OLD_USER);
  window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, 'true');
}

function expectOldDataCleared(): void {
  expect(qc.getQueryData(['articles', {}])).toBeUndefined();
  expect(qc.getQueryData(['admin', 'users'])).toBeUndefined();
  expect(removeClient).toHaveBeenCalled();
  expect(deleteCache).toHaveBeenCalledWith(OFFLINE_API_CACHE);
  for (const key of USER_STORAGE_KEYS) {
    if (key === OFFLINE_SESSION_STORAGE_KEY) continue;
    expect(window.localStorage.getItem(key), key).toBeNull();
  }
  expect(window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY)).toBe('true');
}

beforeEach(() => {
  qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  removeClient = vi.spyOn(persister, 'removeClient').mockResolvedValue(undefined);
  deleteCache = vi.fn().mockResolvedValue(true);
  Object.defineProperty(window, 'caches', {
    configurable: true,
    value: { delete: deleteCache },
  });
  window.localStorage.clear();
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'caches');
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe('auth cache boundaries', () => {
  test('a successful login clears the previous user caches before setting the session', async () => {
    seedOldUser();
    fetchMock.mockResolvedValue(jsonResponse(NEW_USER));
    const { result } = renderHook(() => useLogin(), { wrapper });

    act(() => result.current.mutate({ identifier: 'new', password: 'password1' }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(qc.getQueryData(SESSION_KEY)).toEqual(NEW_USER);
    expectOldDataCleared();
    expect(readRememberedUser()).toEqual(NEW_USER);
  });

  test('a successful registration clears cached data before setting the session', async () => {
    seedOldUser();
    fetchMock.mockResolvedValue(jsonResponse(NEW_USER, 201));
    const { result } = renderHook(() => useRegister(), { wrapper });

    act(() =>
      result.current.mutate({
        email: 'new@example.com',
        username: 'new',
        displayName: 'New',
        password: 'password1',
      }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(qc.getQueryData(SESSION_KEY)).toEqual(NEW_USER);
    expectOldDataCleared();
    expect(readRememberedUser()).toEqual(NEW_USER);
  });

  test('logout clears cached data and sets the session to null', async () => {
    seedOldUser();
    fetchMock.mockResolvedValue(jsonResponse(null, 204));
    const { result } = renderHook(() => useLogout(), { wrapper });

    act(() => result.current.mutate());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(qc.getQueryData(SESSION_KEY)).toBeNull();
    expectOldDataCleared();
    expect(readRememberedUser()).toBeUndefined();
  });

  test('offline logout clears local data at once and sends the server logout best effort', async () => {
    seedOldUser();
    onlineManager.setOnline(false);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const { result } = renderHook(() => useLogout(), { wrapper });

    act(() => result.current.mutate());
    await waitFor(() => expect(qc.getQueryData(SESSION_KEY)).toBeNull());

    expectOldDataCleared();
    expect(readRememberedUser()).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/logout',
      expect.objectContaining({ method: 'POST' }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  test('a successful session check remembers the user for offline launch', async () => {
    fetchMock.mockResolvedValue(jsonResponse(NEW_USER));
    const { result } = renderHook(() => useSession(), { wrapper });

    await waitFor(() => expect(result.current.data).toEqual(NEW_USER));
    expect(readRememberedUser()).toEqual(NEW_USER);
  });

  test('a 401 from /auth/me clears cached data and resolves to signed out', async () => {
    qc.setQueryData(['articles', {}], { pages: [] });
    qc.setQueryData(['settings'], { theme: 'midnight' });
    for (const key of USER_STORAGE_KEYS) {
      if (key !== OFFLINE_SESSION_STORAGE_KEY) window.localStorage.setItem(key, 'old');
    }
    rememberUser(OLD_USER);
    fetchMock.mockResolvedValue(jsonResponse(null, 401));
    const { result } = renderHook(() => useSession(), { wrapper });

    await waitFor(() => expect(result.current.data).toBeNull());
    expect(qc.getQueryData(['articles', {}])).toBeUndefined();
    expect(qc.getQueryData(['settings'])).toBeUndefined();
    expect(removeClient).toHaveBeenCalled();
    expect(deleteCache).toHaveBeenCalledWith(OFFLINE_API_CACHE);
    expect(window.localStorage.getItem(USER_STORAGE_KEYS[0])).toBeNull();
    expect(readRememberedUser()).toBeUndefined();
  });
});
