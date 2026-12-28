import { z } from 'zod';
import { NOTIFICATION_MODES } from '../types.js';

/** HH:MM in 24-hour time, used by quiet hours. */
export const quietTimeSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM (24-hour time)');

function validTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** IANA timezone name, e.g. Europe/Amsterdam or UTC. */
export const timeZoneSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine(validTimeZone, 'Unknown timezone');

/**
 * A public http(s) webhook target. SSRF checks run again when the worker sends
 * to it; this only rejects malformed schemes, credentials, and oversized URLs.
 */
export const notificationTargetUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url({ protocol: /^https?$/ }))
  .refine((value) => {
    const start = value.indexOf('://');
    if (start === -1) return true;
    const authority = value.slice(start + 3).split(/[/?#]/, 1)[0] ?? '';
    return !authority.includes('@');
  }, 'URLs with credentials are not allowed');

/** PUT /notifications accepts only the changed fields. */
export const updateNotificationSettingsSchema = z.object({
  mode: z.enum(NOTIFICATION_MODES).optional(),
  targetUrl: notificationTargetUrlSchema.nullable().optional(),
  quietHoursStart: quietTimeSchema.nullable().optional(),
  quietHoursEnd: quietTimeSchema.nullable().optional(),
  timezone: timeZoneSchema.optional(),
});
export type UpdateNotificationSettingsInput = z.infer<typeof updateNotificationSettingsSchema>;
