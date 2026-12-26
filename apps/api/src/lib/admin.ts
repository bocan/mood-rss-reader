import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { Tx } from './ordering.js';

/** Opaque, URL-safe invite token. */
export function newInviteToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Serialize changes that can alter the set of active admins: first-user
 * bootstrap registration, admin role changes, and admin deletes. Acquire this
 * at the start of the transaction before reading the admin count.
 */
export async function lockUserRoles(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('user-roles', 0))`);
}

/**
 * Whether an invite may be redeemed by `candidateEmail` at `now`. Expired and
 * already-redeemed invites are rejected identically (no oracle on the reason);
 * an email-pinned invite only accepts a matching address.
 */
export function inviteRedeemable(
  invite: { redeemedAt: Date | null; expiresAt: Date; email: string | null },
  candidateEmail: string,
  now: Date,
): boolean {
  if (invite.redeemedAt !== null) return false;
  if (invite.expiresAt.getTime() <= now.getTime()) return false;
  if (invite.email !== null && invite.email.toLowerCase() !== candidateEmail.toLowerCase()) {
    return false;
  }
  return true;
}

/**
 * Guard for last-admin protection. An operation that strips a user's active-admin
 * status (demote, disable, or delete) is blocked when they are the only active
 * admin left. `activeAdminCount` counts admins whose account is not disabled.
 */
export function isLastAdminRemoval(
  activeAdminCount: number,
  targetIsActiveAdmin: boolean,
): boolean {
  return targetIsActiveAdmin && activeAdminCount <= 1;
}
