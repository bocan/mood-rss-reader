import { describe, expect, test } from 'vitest';
import {
  notificationTargetUrlSchema,
  quietTimeSchema,
  timeZoneSchema,
  updateNotificationSettingsSchema,
} from './notifications.js';

describe('notification settings schema', () => {
  test('accepts valid settings', () => {
    expect(
      updateNotificationSettingsSchema.parse({
        mode: 'all',
        targetUrl: ' https://hooks.example/notify ',
        quietHoursStart: '22:00',
        quietHoursEnd: '07:00',
        timezone: 'Europe/Amsterdam',
      }),
    ).toEqual({
      mode: 'all',
      targetUrl: 'https://hooks.example/notify',
      quietHoursStart: '22:00',
      quietHoursEnd: '07:00',
      timezone: 'Europe/Amsterdam',
    });
  });

  test('allows clearing the target and quiet hours', () => {
    expect(
      updateNotificationSettingsSchema.parse({
        targetUrl: null,
        quietHoursStart: null,
        quietHoursEnd: null,
      }),
    ).toEqual({ targetUrl: null, quietHoursStart: null, quietHoursEnd: null });
  });

  test.each(['ftp://example.com/hook', 'javascript:alert(1)', 'not a url'])(
    'rejects target URL %j',
    (url) => {
      expect(notificationTargetUrlSchema.safeParse(url).success).toBe(false);
    },
  );

  test('rejects credentials in a target URL', () => {
    expect(
      notificationTargetUrlSchema.safeParse('https://user:pass@example.com/hook').success,
    ).toBe(false);
  });

  test.each(['24:00', '7:00', '12:60', 'noon', ''])('rejects quiet time %j', (time) => {
    expect(quietTimeSchema.safeParse(time).success).toBe(false);
  });

  test('accepts UTC and IANA timezones and rejects unknown ones', () => {
    expect(timeZoneSchema.safeParse('UTC').success).toBe(true);
    expect(timeZoneSchema.safeParse('America/New_York').success).toBe(true);
    expect(timeZoneSchema.safeParse('Mars/Olympus_Mons').success).toBe(false);
  });
});
