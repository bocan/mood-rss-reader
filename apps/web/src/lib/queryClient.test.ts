import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

const { onlineManager } = await import('@tanstack/react-query');
const { ApiRequestError } = await import('./api');
const { SESSION_KEY } = await import('./client-cache');
const { OFFLINE_API_CACHE } = await import('./offline-cache');
const { persister } = await import('./persister');
const { onMutationError, queryClient } = await import('./queryClient');

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'caches');
});

test('a failed mutation toasts its meta errorMessage', () => {
  onMutationError(new Error('boom'), { errorMessage: 'Could not unsubscribe.' });
  expect(toast.error).toHaveBeenCalledWith('Could not unsubscribe.', {});
});

test('inlineError mutations do not toast (the form shows it)', () => {
  onMutationError(new Error('boom'), { inlineError: true });
  expect(toast.error).not.toHaveBeenCalled();
});

test('with no meta, the server message is used, else a generic one', () => {
  onMutationError(
    new ApiRequestError(400, { error: 'x', message: 'Name taken', statusCode: 400 }),
    undefined,
  );
  expect(toast.error).toHaveBeenLastCalledWith('Name taken', {});

  onMutationError(new Error('boom'), undefined);
  expect(toast.error).toHaveBeenLastCalledWith('Something went wrong.', {});
});

test('a dropped connection says so', () => {
  onMutationError(new TypeError('Failed to fetch'), undefined);
  expect(toast.error).toHaveBeenLastCalledWith('Something went wrong. Check your connection.', {});
});

test('a 401 says the session ended, whatever the meta', () => {
  onMutationError(new ApiRequestError(401, null), { errorMessage: 'Could not save.' });
  expect(toast.error).toHaveBeenCalledWith('Your session has ended. Sign in again.', {});
});

// Wiring: the app's QueryClient routes every mutation failure through it.
test('the app query client toasts any failed mutation', async () => {
  const mutation = queryClient.getMutationCache().build(queryClient, {
    mutationFn: () => Promise.reject(new Error('boom')),
    meta: { errorMessage: 'Could not create the folder.' },
  });
  await mutation.execute(undefined).catch(() => {});
  expect(toast.error).toHaveBeenCalledWith('Could not create the folder.', {});
});

function mockCacheBoundary() {
  const removeClient = vi.spyOn(persister, 'removeClient').mockResolvedValue(undefined);
  const deleteCache = vi.fn().mockResolvedValue(true);
  Object.defineProperty(window, 'caches', {
    configurable: true,
    value: { delete: deleteCache },
  });
  return { removeClient, deleteCache };
}

test('a non-offline app mutation fails instead of pausing offline', async () => {
  onlineManager.setOnline(false);
  try {
    const mutation = queryClient.getMutationCache().build(queryClient, {
      mutationFn: () => Promise.reject(new TypeError('Failed to fetch')),
      meta: { errorMessage: 'Could not do that.' },
    });
    await expect(mutation.execute(undefined)).rejects.toThrow('Failed to fetch');
    expect(mutation.state.isPaused).toBe(false);
  } finally {
    onlineManager.setOnline(true);
  }
});

test('a 401 from a data mutation expires the session and clears cached data', async () => {
  const { removeClient, deleteCache } = mockCacheBoundary();
  queryClient.setQueryData(SESSION_KEY, { id: 'u1' });
  queryClient.setQueryData(['articles', {}], { pages: [] });
  window.localStorage.setItem('rss-settings', '{}');

  const mutation = queryClient.getMutationCache().build(queryClient, {
    mutationFn: () => Promise.reject(new ApiRequestError(401, null, '/articles')),
  });
  await mutation.execute(undefined).catch(() => {});

  await vi.waitFor(() => {
    expect(queryClient.getQueryData(SESSION_KEY)).toBeNull();
    expect(queryClient.getQueryData(['articles', {}])).toBeUndefined();
    expect(window.localStorage.getItem('rss-settings')).toBeNull();
  });
  expect(removeClient).toHaveBeenCalled();
  expect(deleteCache).toHaveBeenCalledWith(OFFLINE_API_CACHE);
});

test('a 401 from a query expires the session and clears cached data', async () => {
  const { removeClient, deleteCache } = mockCacheBoundary();
  queryClient.setQueryData(SESSION_KEY, { id: 'u1' });
  queryClient.setQueryData(['feeds'], { items: [] });

  await expect(
    queryClient.fetchQuery({
      queryKey: ['articles', 'expired'],
      queryFn: () => Promise.reject(new ApiRequestError(401, null, '/articles')),
    }),
  ).rejects.toBeInstanceOf(ApiRequestError);

  await vi.waitFor(() => {
    expect(queryClient.getQueryData(SESSION_KEY)).toBeNull();
    expect(queryClient.getQueryData(['feeds'])).toBeUndefined();
    expect(removeClient).toHaveBeenCalled();
    expect(deleteCache).toHaveBeenCalledWith(OFFLINE_API_CACHE);
  });
});

test('a 401 from the login endpoint does not expire the session or clear data', async () => {
  const { removeClient, deleteCache } = mockCacheBoundary();
  queryClient.setQueryData(SESSION_KEY, { id: 'u1' });
  queryClient.setQueryData(['articles', {}], { pages: [] });

  const mutation = queryClient.getMutationCache().build(queryClient, {
    mutationFn: () => Promise.reject(new ApiRequestError(401, null, '/auth/login')),
    meta: { inlineError: true },
  });
  await mutation.execute(undefined).catch(() => {});

  expect(queryClient.getQueryData(SESSION_KEY)).toEqual({ id: 'u1' });
  expect(queryClient.getQueryData(['articles', {}])).toEqual({ pages: [] });
  expect(removeClient).not.toHaveBeenCalled();
  expect(deleteCache).not.toHaveBeenCalled();
});
