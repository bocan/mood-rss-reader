import type { ApiError } from '@rss/shared';

// Same-origin in production; the Vite dev proxy forwards /api to the API server.
const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';

export class ApiRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: ApiError | null,
    public readonly path = '',
  ) {
    super(body?.message ?? `Request failed with ${status}`);
    this.name = 'ApiRequestError';
  }
}

/** True for a 401 that means the session ended, not for bad login credentials. */
export function isSessionExpiredError(error: unknown): boolean {
  return error instanceof ApiRequestError && error.status === 401 && error.path !== '/auth/login';
}

interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
}

/** Thin fetch wrapper: JSON in/out, credentials included, typed errors. */
export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { body, headers, ...rest } = options;

  const res = await fetch(`${BASE_URL}/api${path}`, {
    ...rest,
    credentials: 'include',
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  if (!res.ok) {
    const errorBody = (await res.json().catch(() => null)) as ApiError | null;
    throw new ApiRequestError(res.status, errorBody, path);
  }

  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}
