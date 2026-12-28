import { timingSafeEqual } from 'node:crypto';
import {
  changePasswordSchema,
  loginSchema,
  registerSchema,
  resetPasswordSchema,
  updateAccountSchema,
  type PublicUser,
  type RegisterInput,
} from '@rss/shared';
import { and, count, eq, isNull, ne, or } from 'drizzle-orm';
import type { CookieSerializeOptions } from '@fastify/cookie';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { db } from '../db/index.js';
import { invites, passwordResetTokens, sessions, users } from '../db/schema.js';
import { env, isProd } from '../env.js';
import { inviteRedeemable, lockUserRoles } from '../lib/admin.js';
import { getAppSettings, type SettingsReader } from '../lib/app-settings.js';
import { isUniqueViolation } from '../lib/db-errors.js';
import {
  clearAccountFailures,
  clearLoginFailures,
  reserveAccountAttempt,
  reserveLoginAttempt,
} from '../lib/login-throttle.js';
import { hashPassword, verifyPassword } from '../lib/password.js';
import { hashPasswordResetToken } from '../lib/password-reset.js';
import { createSession, destroySession, resolveSession, SESSION_COOKIE } from '../lib/session.js';

// Thrown when two registrations race for the same single-use invite; the loser's
// transaction rolls back and the request is rejected like any invalid invite.
class InviteRaceError extends Error {}
class RegistrationConflictError extends Error {}
class RegistrationDeniedError extends Error {}
class SetupTokenError extends Error {}

function cookieOptions(expiresAt?: Date): CookieSerializeOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: isProd,
    path: '/',
    ...(expiresAt ? { expires: expiresAt } : {}),
  };
}

function toPublicUser(row: typeof users.$inferSelect): PublicUser {
  return {
    id: row.id,
    email: row.email,
    username: row.username,
    displayName: row.displayName,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
  };
}

async function issueSession(reply: FastifyReply, userId: string): Promise<void> {
  const { token, expiresAt } = await createSession(userId);
  reply.setCookie(SESSION_COOKIE, token, cookieOptions(expiresAt));
}

function authRateLimit(max: number, timeWindow: string) {
  return {
    max,
    timeWindow,
    onExceeded: (request: FastifyRequest) =>
      request.log.warn({ ip: request.ip }, 'auth rate limit exceeded'),
  };
}

export const AUTH_RATE_LIMITS = {
  login: authRateLimit(10, '1 minute'),
  register: authRateLimit(5, '1 hour'),
  changePassword: authRateLimit(5, '15 minutes'),
  resetPassword: authRateLimit(10, '15 minutes'),
};

const CHANGE_PASSWORD_RATE_LIMIT = {
  ...AUTH_RATE_LIMITS.changePassword,
  keyGenerator: (request: FastifyRequest) => `${request.user?.id ?? 'anonymous'}:${request.ip}`,
};

function hasValidSetupToken(provided: string | undefined): boolean {
  if (!env.SETUP_TOKEN || !provided) return false;
  const expected = Buffer.from(env.SETUP_TOKEN, 'utf8');
  const actual = Buffer.from(provided, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Decide the role and which invite this registration redeems. Call it with the
 * transaction handle inside the registration transaction; the route also runs
 * it with the pool before hashing the password to reject denied requests early.
 */
async function resolveRegistration(
  reader: SettingsReader,
  input: RegisterInput,
): Promise<{ role: 'admin' | 'user'; inviteToRedeem: { id: string } | null }> {
  const counted = await reader.select({ value: count() }).from(users);
  const isFirstUser = (counted[0]?.value ?? 0) === 0;

  if (isFirstUser) {
    // Bootstrap: the very first account is always the admin, regardless of
    // registration mode, and does not consume an invite. When SETUP_TOKEN is
    // configured, the operator must present it to claim the admin account.
    if (env.SETUP_TOKEN && !hasValidSetupToken(input.setupToken)) {
      throw new SetupTokenError();
    }
    return { role: 'admin', inviteToRedeem: null };
  }

  const { registrationMode } = await getAppSettings(reader);
  if (registrationMode === 'closed') {
    throw new RegistrationDeniedError('Registration is closed');
  }
  if (registrationMode !== 'invite') {
    return { role: 'user', inviteToRedeem: null };
  }

  const denied = () => new RegistrationDeniedError('A valid invite is required');
  if (!input.inviteToken) throw denied();
  const [invite] = await reader
    .select()
    .from(invites)
    .where(eq(invites.token, input.inviteToken))
    .limit(1);
  if (!invite || !inviteRedeemable(invite, input.email, new Date())) throw denied();
  return { role: invite.role, inviteToRedeem: { id: invite.id } };
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    '/auth/register',
    { config: { rateLimit: AUTH_RATE_LIMITS.register } },
    async (request, reply) => {
      const input = registerSchema.parse(request.body);

      // Insert the user and redeem the invite atomically. The role lock makes
      // first-user bootstrap and invite redemption safe under concurrency.
      let created: typeof users.$inferSelect;
      try {
        // Reject denied requests before the expensive password hash. The
        // transaction repeats these checks under the role lock as the authority.
        await resolveRegistration(db, input);
        const passwordHash = await hashPassword(input.password);

        created = await db.transaction(async (tx) => {
          await lockUserRoles(tx);
          const { role, inviteToRedeem } = await resolveRegistration(tx, input);

          // Check duplicates only after the mode and invite are accepted, so
          // closed and invite-only instances do not reveal existing accounts.
          const clash = await tx
            .select({ id: users.id })
            .from(users)
            .where(or(eq(users.email, input.email), eq(users.username, input.username)))
            .limit(1);
          if (clash.length > 0) throw new RegistrationConflictError();

          const [row] = await tx
            .insert(users)
            .values({
              email: input.email,
              username: input.username,
              displayName: input.displayName,
              passwordHash,
              role,
            })
            .returning();
          if (inviteToRedeem) {
            const redeemed = await tx
              .update(invites)
              .set({ redeemedByUserId: row!.id, redeemedAt: new Date() })
              .where(and(eq(invites.id, inviteToRedeem.id), isNull(invites.redeemedAt)))
              .returning({ id: invites.id });
            if (redeemed.length !== 1) throw new InviteRaceError();
          }
          return row!;
        });
      } catch (err) {
        if (err instanceof RegistrationConflictError) {
          return reply.code(409).send({
            error: 'Conflict',
            message: 'Email or username already in use',
            statusCode: 409,
          });
        }
        if (err instanceof SetupTokenError) {
          return reply.code(403).send({
            error: 'Forbidden',
            message: 'A valid setup token is required',
            statusCode: 403,
          });
        }
        if (err instanceof RegistrationDeniedError) {
          return reply.code(403).send({
            error: 'Forbidden',
            message: err.message,
            statusCode: 403,
          });
        }
        if (err instanceof InviteRaceError) {
          return reply.code(403).send({
            error: 'Forbidden',
            message: 'A valid invite is required',
            statusCode: 403,
          });
        }
        throw err;
      }

      await issueSession(reply, created.id);
      return reply.code(201).send(toPublicUser(created));
    },
  );

  app.post(
    '/auth/login',
    { config: { rateLimit: AUTH_RATE_LIMITS.login } },
    async (request, reply) => {
      const input = loginSchema.parse(request.body);
      const throttled = {
        error: 'TooManyRequests',
        message: 'Too many login attempts. Try again later.',
        statusCode: 429,
      } as const;
      // Reserve synchronously before any await so parallel attempts cannot all
      // pass the limit check.
      if (!reserveLoginAttempt(input.identifier)) {
        request.log.warn({ ip: request.ip }, 'login blocked by identifier throttle');
        return reply.code(429).send(throttled);
      }

      const [user] = await db
        .select()
        .from(users)
        .where(or(eq(users.email, input.identifier), eq(users.username, input.identifier)))
        .limit(1);
      if (user && !reserveAccountAttempt(user.id)) {
        request.log.warn({ ip: request.ip }, 'login blocked by account throttle');
        return reply.code(429).send(throttled);
      }

      // Verify even when the user is missing to blunt timing-based enumeration.
      const digest =
        user?.passwordHash ?? '$argon2id$v=19$m=19456,t=2,p=1$notarealhash$notarealhash';
      const ok = await verifyPassword(digest, input.password);

      // Reject disabled accounts identically to bad credentials (no oracle).
      if (!user || !ok || user.disabledAt !== null) {
        // The reserved attempt stays counted as a failure.
        request.log.warn({ ip: request.ip }, 'login failed');
        return reply.code(401).send({
          error: 'Unauthorized',
          message: 'Invalid credentials',
          statusCode: 401,
        });
      }

      clearLoginFailures(input.identifier);
      clearAccountFailures(user.id);
      await issueSession(reply, user.id);
      return toPublicUser(user);
    },
  );

  // Redeem a one-time admin-created password reset link. Consumes all reset
  // links for the user, replaces the password, signs out every old session,
  // and issues a fresh session for the user.
  app.post(
    '/auth/reset-password',
    { config: { rateLimit: AUTH_RATE_LIMITS.resetPassword } },
    async (request, reply) => {
      const input = resetPasswordSchema.parse(request.body);
      const tokenHash = hashPasswordResetToken(input.token);
      const now = new Date();
      const invalidToken = () =>
        reply.code(400).send({
          error: 'invalid_reset_token',
          message: 'This password reset link is invalid or has expired.',
          statusCode: 400,
        });

      const [found] = await db
        .select({
          userId: passwordResetTokens.userId,
          usedAt: passwordResetTokens.usedAt,
          expiresAt: passwordResetTokens.expiresAt,
          disabledAt: users.disabledAt,
        })
        .from(passwordResetTokens)
        .innerJoin(users, eq(users.id, passwordResetTokens.userId))
        .where(eq(passwordResetTokens.tokenHash, tokenHash))
        .limit(1);
      if (!found || found.usedAt !== null || found.expiresAt.getTime() <= now.getTime()) {
        return invalidToken();
      }
      if (found.disabledAt !== null) {
        return reply.code(403).send({
          error: 'account_disabled',
          message: 'This account is disabled. Ask an instance admin.',
          statusCode: 403,
        });
      }

      const passwordHash = await hashPassword(input.newPassword);
      const reset = await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({
            userId: passwordResetTokens.userId,
            usedAt: passwordResetTokens.usedAt,
            expiresAt: passwordResetTokens.expiresAt,
            id: users.id,
            email: users.email,
            username: users.username,
            displayName: users.displayName,
            role: users.role,
            createdAt: users.createdAt,
            disabledAt: users.disabledAt,
          })
          .from(passwordResetTokens)
          .innerJoin(users, eq(users.id, passwordResetTokens.userId))
          .where(eq(passwordResetTokens.tokenHash, tokenHash))
          .limit(1)
          .for('update');
        if (
          !locked ||
          locked.usedAt !== null ||
          locked.expiresAt.getTime() <= Date.now() ||
          locked.disabledAt !== null
        ) {
          return null;
        }

        const usedAt = new Date();
        // Consume every reset link for this user, not only this one.
        await tx
          .update(passwordResetTokens)
          .set({ usedAt })
          .where(
            and(eq(passwordResetTokens.userId, locked.userId), isNull(passwordResetTokens.usedAt)),
          );
        await tx
          .update(users)
          .set({ passwordHash, updatedAt: usedAt })
          .where(eq(users.id, locked.userId));
        await tx.delete(sessions).where(eq(sessions.userId, locked.userId));
        return locked;
      });
      if (!reset) return invalidToken();

      await issueSession(reply, reset.userId);
      return {
        id: reset.id,
        email: reset.email,
        username: reset.username,
        displayName: reset.displayName,
        role: reset.role,
        createdAt: reset.createdAt.toISOString(),
      } satisfies PublicUser;
    },
  );

  // Unauthenticated: lets the register page adapt to the instance's mode.
  app.get('/auth/registration-mode', async () => {
    const { registrationMode } = await getAppSettings();
    let setupTokenRequired = false;
    if (env.SETUP_TOKEN) {
      const [counted] = await db.select({ value: count() }).from(users);
      setupTokenRequired = (counted?.value ?? 0) === 0;
    }
    return { mode: registrationMode, setupTokenRequired };
  });

  app.post('/auth/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await destroySession(token);
    reply.clearCookie(SESSION_COOKIE, cookieOptions());
    return { ok: true };
  });

  app.get('/auth/me', async (request, reply) => {
    // request.user is set by the auth hook, but re-resolve defensively.
    const user = request.user ?? (await resolveSession(request.cookies[SESSION_COOKIE]));
    if (!user) {
      return reply.code(401).send({
        error: 'Unauthorized',
        message: 'Not signed in',
        statusCode: 401,
      });
    }
    return user;
  });

  // Update the caller's own display name and/or email (SPEC-017). Scoped to
  // request.user; there is no user id in the path.
  app.patch('/auth/me', { preHandler: app.requireAuth }, async (request, reply) => {
    const input = updateAccountSchema.parse(request.body);
    const userId = request.user!.id;

    if (input.email !== undefined) {
      // Uniqueness excludes the caller, so re-saving your own email is a no-op.
      const [clash] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.email, input.email), ne(users.id, userId)))
        .limit(1);
      if (clash) {
        return reply.code(409).send({
          error: 'Conflict',
          message: 'Email already in use',
          statusCode: 409,
        });
      }
    }

    try {
      const [updated] = await db
        .update(users)
        .set({
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
          ...(input.email !== undefined ? { email: input.email } : {}),
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning();
      if (!updated) {
        return reply.code(404).send({
          error: 'NotFound',
          message: 'User not found',
          statusCode: 404,
        });
      }
      return toPublicUser(updated);
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.code(409).send({
          error: 'Conflict',
          message: 'Email already in use',
          statusCode: 409,
        });
      }
      throw err;
    }
  });

  // Change the caller's password after confirming the current one. Every
  // existing session is invalidated; the response sets a fresh session (SPEC-017).
  app.post(
    '/auth/change-password',
    {
      preHandler: app.requireAuth,
      config: { rateLimit: CHANGE_PASSWORD_RATE_LIMIT },
    },
    async (request, reply) => {
      const input = changePasswordSchema.parse(request.body);
      const userId = request.user!.id;

      const [row] = await db
        .select({ passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const ok = row ? await verifyPassword(row.passwordHash, input.currentPassword) : false;
      if (!ok) {
        return reply.code(400).send({
          error: 'Bad Request',
          message: 'Current password is incorrect',
          statusCode: 400,
        });
      }

      const passwordHash = await hashPassword(input.newPassword);
      await db.transaction(async (tx) => {
        await tx
          .update(users)
          .set({ passwordHash, updatedAt: new Date() })
          .where(eq(users.id, userId));
        // Sign out every device, including a copy of the caller's old cookie.
        await tx.delete(sessions).where(eq(sessions.userId, userId));
      });

      await issueSession(reply, userId);
      return reply.code(204).send();
    },
  );
}
