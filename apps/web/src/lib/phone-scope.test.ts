import { afterEach, expect, test } from 'vitest';
import { readPhoneScope, writePhoneScope } from './phone-scope';
import { PHONE_SCOPE_STORAGE_KEY } from './storage-keys';

afterEach(() => window.localStorage.clear());

const FEED = '11111111-1111-4111-8111-111111111111';
const FOLDER = '22222222-2222-4222-8222-222222222222';

test('round-trips a remembered feed and scope', () => {
  writePhoneScope({ feedId: FEED, starred: false });
  expect(readPhoneScope()).toEqual({ feedId: FEED });
  expect(JSON.parse(window.localStorage.getItem(PHONE_SCOPE_STORAGE_KEY)!)).toEqual({
    feedId: FEED,
  });
});

test('round-trips folder, shared, and attention scopes', () => {
  writePhoneScope({ folderId: FOLDER });
  expect(readPhoneScope()).toEqual({ folderId: FOLDER });

  writePhoneScope({ starred: true });
  expect(readPhoneScope()).toEqual({ starred: true });

  writePhoneScope({ shared: true });
  expect(readPhoneScope()).toEqual({ shared: true });

  writePhoneScope({ attention: 'precious' });
  expect(readPhoneScope()).toEqual({ attention: 'precious' });
});

test('All items clears the remembered scope', () => {
  writePhoneScope({ feedId: FEED });
  writePhoneScope({});
  expect(window.localStorage.getItem(PHONE_SCOPE_STORAGE_KEY)).toBeNull();
  expect(readPhoneScope()).toEqual({});
});

test('malformed storage and invalid fields are ignored', () => {
  window.localStorage.setItem(PHONE_SCOPE_STORAGE_KEY, '{bad json');
  expect(readPhoneScope()).toEqual({});

  window.localStorage.setItem(
    PHONE_SCOPE_STORAGE_KEY,
    JSON.stringify({
      feedId: 'not-a-uuid',
      folderId: 'not-a-uuid',
      starred: 'yes',
      shared: 1,
      attention: 'urgent',
    }),
  );
  expect(readPhoneScope()).toEqual({});
});
