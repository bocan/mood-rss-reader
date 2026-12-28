import { describe, expect, test } from 'vitest';
import { isQuietHours, notificationModeAllows } from './notifications.js';

describe('notificationModeAllows', () => {
  test('off never notifies', () => {
    expect(notificationModeAllows('off', 'precious')).toBe(false);
    expect(notificationModeAllows('off', 'normal')).toBe(false);
  });

  test('must_read only includes precious feeds', () => {
    expect(notificationModeAllows('must_read', 'precious')).toBe(true);
    expect(notificationModeAllows('must_read', 'normal')).toBe(false);
    expect(notificationModeAllows('must_read', 'firehose')).toBe(false);
  });

  test('all includes every attention tier', () => {
    expect(notificationModeAllows('all', 'precious')).toBe(true);
    expect(notificationModeAllows('all', 'normal')).toBe(true);
    expect(notificationModeAllows('all', 'firehose')).toBe(true);
  });
});

describe('isQuietHours', () => {
  const at = (iso: string) => new Date(iso);

  test('off when either side is missing or both are equal', () => {
    expect(isQuietHours(null, null, 'UTC', at('2026-01-01T12:00:00Z'))).toBe(false);
    expect(isQuietHours('22:00', null, 'UTC', at('2026-01-01T23:00:00Z'))).toBe(false);
    expect(isQuietHours('22:00', '22:00', 'UTC', at('2026-01-01T22:00:00Z'))).toBe(false);
  });

  test('a daytime window is half-open [start, end)', () => {
    expect(isQuietHours('09:00', '17:00', 'UTC', at('2026-01-01T08:59:00Z'))).toBe(false);
    expect(isQuietHours('09:00', '17:00', 'UTC', at('2026-01-01T09:00:00Z'))).toBe(true);
    expect(isQuietHours('09:00', '17:00', 'UTC', at('2026-01-01T16:59:00Z'))).toBe(true);
    expect(isQuietHours('09:00', '17:00', 'UTC', at('2026-01-01T17:00:00Z'))).toBe(false);
  });

  test('an overnight window wraps midnight', () => {
    expect(isQuietHours('22:00', '07:00', 'UTC', at('2026-01-01T21:59:00Z'))).toBe(false);
    expect(isQuietHours('22:00', '07:00', 'UTC', at('2026-01-01T22:00:00Z'))).toBe(true);
    expect(isQuietHours('22:00', '07:00', 'UTC', at('2026-01-02T00:30:00Z'))).toBe(true);
    expect(isQuietHours('22:00', '07:00', 'UTC', at('2026-01-02T06:59:00Z'))).toBe(true);
    expect(isQuietHours('22:00', '07:00', 'UTC', at('2026-01-02T07:00:00Z'))).toBe(false);
  });

  test('uses the user timezone, including DST offsets', () => {
    // 22:00 UTC is 17:00 EST in New York (UTC-5), inside 09:00-18:00.
    expect(isQuietHours('09:00', '18:00', 'America/New_York', at('2026-01-15T22:00:00Z'))).toBe(
      true,
    );
    // In July New York is UTC-4, so 22:00 UTC is 18:00 EDT, outside [09:00, 18:00).
    expect(isQuietHours('09:00', '18:00', 'America/New_York', at('2026-07-15T22:00:00Z'))).toBe(
      false,
    );
  });

  test('an unknown timezone or malformed clock does not silence notifications', () => {
    expect(isQuietHours('09:00', '18:00', 'Mars/Olympus_Mons', at('2026-01-01T12:00:00Z'))).toBe(
      false,
    );
    expect(isQuietHours('9am', '6pm', 'UTC', at('2026-01-01T12:00:00Z'))).toBe(false);
  });
});
