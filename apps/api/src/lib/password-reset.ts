import { createHash, randomBytes } from 'node:crypto';
import { lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { passwordResetTokens } from '../db/schema.js';

/** How long an admin-created password reset link stays valid. */
export const PASSWORD_RESET_TTL_MS = 24 * 60 * 60 * 1000;

/** Opaque, URL-safe reset token. */
export function newPasswordResetToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Only this hash is stored; the raw token is shown once to the admin. */
export function hashPasswordResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Delete expired reset links; used by the worker's cleanup tick. */
export async function deleteExpiredPasswordResetTokens(): Promise<number> {
  const deleted = await db
    .delete(passwordResetTokens)
    .where(lt(passwordResetTokens.expiresAt, new Date()))
    .returning({ tokenHash: passwordResetTokens.tokenHash });
  return deleted.length;
}
