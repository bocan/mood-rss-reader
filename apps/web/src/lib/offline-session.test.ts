import type { PublicUser } from '@rss/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { readRememberedUser, rememberUser } from './offline-session';
import { OFFLINE_SESSION_STORAGE_KEY } from './storage-keys';

const USER: PublicUser = {
  id: 'u1',
  email: 'user@example.com',
  username: 'user',
  displayName: 'User',
  role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
};

beforeEach(() => window.localStorage.clear());

describe('offline session identity', () => {
  test('remembers a valid user and reads it back', () => {
    rememberUser(USER);
    expect(readRememberedUser()).toEqual(USER);
  });

  test('ignores invalid stored data', () => {
    window.localStorage.setItem(OFFLINE_SESSION_STORAGE_KEY, '{"id":"u1"}');
    expect(readRememberedUser()).toBeUndefined();
  });

  test('returns undefined when nothing is remembered', () => {
    expect(readRememberedUser()).toBeUndefined();
  });
});
