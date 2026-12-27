import type { PublicUser } from '@rss/shared';
import { OFFLINE_SESSION_STORAGE_KEY } from './storage-keys';

function isPublicUser(value: unknown): value is PublicUser {
  if (typeof value !== 'object' || value === null) return false;
  const user = value as Record<string, unknown>;
  return (
    typeof user.id === 'string' &&
    typeof user.email === 'string' &&
    typeof user.username === 'string' &&
    typeof user.displayName === 'string' &&
    (user.role === 'admin' || user.role === 'user') &&
    typeof user.createdAt === 'string'
  );
}

/** Remember the signed-in user so a cold offline launch can open the reader. */
export function rememberUser(user: PublicUser): void {
  try {
    window.localStorage.setItem(OFFLINE_SESSION_STORAGE_KEY, JSON.stringify(user));
  } catch {
    // Storage is unavailable; offline launch will show the offline state.
  }
}

/** The remembered user, or undefined when missing, invalid, or unreadable. */
export function readRememberedUser(): PublicUser | undefined {
  try {
    const raw = window.localStorage.getItem(OFFLINE_SESSION_STORAGE_KEY);
    if (!raw) return undefined;
    const value: unknown = JSON.parse(raw);
    return isPublicUser(value) ? value : undefined;
  } catch {
    return undefined;
  }
}
