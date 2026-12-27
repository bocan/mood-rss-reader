import { z } from 'zod';
import { REGISTRATION_MODES } from '../types.js';
import { normalizedEmailSchema } from './auth.js';

/** Registration mode for the instance. */
export const registrationModeSchema = z.enum(REGISTRATION_MODES);

/** PATCH /admin/settings body. At least one field must be present. */
export const updateAppSettingsSchema = z
  .object({
    registrationMode: registrationModeSchema.optional(),
    // App-wide default feed poll interval, in seconds (SPEC-018).
    defaultPollIntervalSec: z.number().int().min(60).max(86400).optional(),
    // Article retention in days (SPEC-024). null keeps articles forever. The
    // 30-day floor, with the prune's newest-per-feed guard, means pruning can
    // never make a feed's current items come back as new.
    articleRetentionDays: z.number().int().min(30).max(3650).nullable().optional(),
  })
  .refine(
    (v) =>
      v.registrationMode !== undefined ||
      v.defaultPollIntervalSec !== undefined ||
      v.articleRetentionDays !== undefined,
    { message: 'Provide at least one setting to update' },
  );
export type UpdateAppSettingsInput = z.infer<typeof updateAppSettingsSchema>;

/** POST /admin/invites body. */
export const createInviteSchema = z.object({
  email: normalizedEmailSchema.optional(),
  role: z.enum(['admin', 'user']).default('user'),
  expiresInDays: z.number().int().min(1).max(90).default(7),
});
export type CreateInviteInput = z.infer<typeof createInviteSchema>;

/** PATCH /admin/users/:id body. At least one field must be present. */
export const updateUserSchema = z
  .object({
    role: z.enum(['admin', 'user']).optional(),
    disabled: z.boolean().optional(),
  })
  .refine((v) => v.role !== undefined || v.disabled !== undefined, {
    message: 'Provide at least one of role or disabled',
  });
export type UpdateUserInput = z.infer<typeof updateUserSchema>;
