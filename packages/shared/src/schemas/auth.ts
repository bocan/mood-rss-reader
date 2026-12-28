import { z } from 'zod';

/** Emails are stored, compared, and returned in trimmed lowercase. */
export const normalizedEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());

/** Usernames are stored in trimmed lowercase so the unique index is case-insensitive. */
const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(32)
  .regex(/^[a-z0-9_-]+$/i, 'Letters, numbers, dashes and underscores only');

export const registerSchema = z.object({
  email: normalizedEmailSchema,
  username: usernameSchema,
  displayName: z.string().min(1).max(64),
  password: z.string().min(8).max(256),
  // Present when registering through an invite link (SPEC-012).
  inviteToken: z.string().optional(),
  // Required for the first admin account when SETUP_TOKEN is configured.
  setupToken: z.string().optional(),
});
export type RegisterInput = z.infer<typeof registerSchema>;

export const loginSchema = z.object({
  // Accepts either the email or the username in a single field. Both are stored
  // in lowercase, so the lookup input is normalized the same way.
  identifier: z.string().trim().toLowerCase().min(1).max(320),
  password: z.string().min(1).max(256),
});
export type LoginInput = z.infer<typeof loginSchema>;

// Self-service account edits (SPEC-017). Username is intentionally immutable.
export const updateAccountSchema = z
  .object({
    displayName: z.string().min(1).max(64).optional(),
    email: normalizedEmailSchema.optional(),
  })
  .refine((v) => v.displayName !== undefined || v.email !== undefined, {
    message: 'Provide at least one of displayName or email',
  });
export type UpdateAccountInput = z.infer<typeof updateAccountSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(256),
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

/** One-time admin-created password reset link redemption. */
export const resetPasswordSchema = z.object({
  token: z.string().trim().min(1).max(256),
  newPassword: z.string().min(8).max(256),
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
