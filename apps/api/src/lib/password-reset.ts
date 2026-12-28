import { createHash, randomBytes } from 'node:crypto';
import { lt } from 'drizzle-orm';
import { db } from '../db/index.js';
import { passwordResetTokens } from '../db/schema.js';

/** How long an admin-created password reset link stays valid. */
export const PASSWORD_RESET_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Opaque, URL-safe reset token with 256 bits of entropy. This is a random
 * bearer token, not a user-chosen password, so a fast hash is sufficient.
 */
export function newResetToken(): string {
  return randomBytes(32).toString('base64url');
}

/** Only this SHA-256 hash is stored; the raw token is shown once to the admin. */
export function hashResetToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Delete expired reset links; used by the worker's cleanup tick. */
export async function deleteExpiredResetTokens(): Promise<number> {
  const deleted = await db
    .delete(passwordResetTokens)
    .where(lt(passwordResetTokens.expiresAt, new Date()))
    .returning({ tokenHash: passwordResetTokens.tokenHash });
  return deleted.length;
}
