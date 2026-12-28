import { randomBytes } from 'node:crypto';
import type { RegistrationMode } from '@rss/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { db } from '../db/index.js';
import { appSettings, invites, passwordResetTokens, users } from '../db/schema.js';
import { env } from '../env.js';
import { resetLoginThrottle } from '../lib/login-throttle.js';
import { hashPasswordResetToken } from '../lib/password-reset.js';
import { loginAs, resetDb, seedAdmin, seedInvite, seedUser } from '../../test/helpers.js';

let app: FastifyInstance;
let testIp = '';
let ipSeq = 0;

const defaultSetupToken = env.SETUP_TOKEN;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  resetLoginThrottle();
  ipSeq++;
  testIp = `198.51.100.${ipSeq}`;
});
afterEach(() => {
  env.SETUP_TOKEN = defaultSetupToken;
});

const register = (over: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: 'a@example.com',
      username: 'alice',
      displayName: 'Alice',
      password: 'supersecret1',
      ...over,
    },
    remoteAddress: testIp,
  });

async function setMode(mode: RegistrationMode): Promise<void> {
  await db
    .insert(appSettings)
    .values({ id: 1, registrationMode: mode })
    .onConflictDoUpdate({ target: appSettings.id, set: { registrationMode: mode } });
}

test('first registration becomes admin, the next becomes user', async () => {
  const r1 = await register();
  expect(r1.statusCode).toBe(201);
  expect(r1.json().role).toBe('admin');

  const r2 = await register({ email: 'b@example.com', username: 'bob' });
  expect(r2.statusCode).toBe(201);
  expect(r2.json().role).toBe('user');
});

test('two concurrent first registrations produce only one admin', async () => {
  const [r1, r2] = await Promise.all([
    register({ email: 'one@example.com', username: 'one', displayName: 'One' }),
    register({ email: 'two@example.com', username: 'two', displayName: 'Two' }),
  ]);
  expect([r1.statusCode, r2.statusCode]).toEqual([201, 201]);
  expect([r1.json().role, r2.json().role].sort()).toEqual(['admin', 'user']);
});

test('duplicate email or username returns 409', async () => {
  await register();
  const dup = await register({ username: 'alice2' }); // same email
  expect(dup.statusCode).toBe(409);
});

test('registration trims and lowercases email and username and rejects case variants', async () => {
  const first = await register({
    email: '  A@Example.COM ',
    username: '  Alice ',
    displayName: 'Alice',
  });
  expect(first.statusCode).toBe(201);
  expect(first.json()).toMatchObject({ email: 'a@example.com', username: 'alice' });

  const dupEmail = await register({
    email: 'A@EXAMPLE.COM',
    username: 'bob',
    displayName: 'Bob',
  });
  expect(dupEmail.statusCode).toBe(409);

  const dupUsername = await register({
    email: 'bob@example.com',
    username: 'ALICE',
    displayName: 'Bob',
  });
  expect(dupUsername.statusCode).toBe(409);
});

test('case variants are rejected by the lower-case database indexes', async () => {
  await register();
  await expect(seedUser({ email: 'A@EXAMPLE.COM' })).rejects.toThrow();
  await expect(seedUser({ username: 'ALICE' })).rejects.toThrow();
});

test('closed mode rejects existing and new accounts identically', async () => {
  await register();
  await setMode('closed');

  const existing = await register();
  const fresh = await register({ email: 'b@example.com', username: 'bob' });
  expect(existing.statusCode).toBe(403);
  expect(fresh.statusCode).toBe(403);
  expect(existing.json()).toEqual(fresh.json());
});

test('invite mode without a valid invite rejects existing and new accounts identically', async () => {
  await register();
  await setMode('invite');

  const existing = await register();
  const fresh = await register({ email: 'b@example.com', username: 'bob' });
  expect(existing.statusCode).toBe(403);
  expect(fresh.statusCode).toBe(403);
  expect(existing.json()).toEqual(fresh.json());
});

test('login by email and by username, then /auth/me reflects the session', async () => {
  await register();
  for (const identifier of ['a@example.com', 'alice', '  A@Example.COM ', ' ALICE ']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier, password: 'supersecret1' },
      remoteAddress: testIp,
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === 'rss_session');
    expect(cookie?.value).toBeTruthy();

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: `rss_session=${cookie!.value}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().username).toBe('alice');
  }
});

test('/auth/me is 401 without a session', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/auth/me' });
  expect(res.statusCode).toBe(401);
});

test('bad credentials return 401', async () => {
  await register();
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier: 'alice', password: 'wrongpassword' },
    remoteAddress: testIp,
  });
  expect(res.statusCode).toBe(401);
});

test('loginAs helper yields a working session cookie', async () => {
  const user = await seedUser({ username: 'carol' });
  const me = await app.inject({
    method: 'GET',
    url: '/api/auth/me',
    headers: { cookie: await loginAs(user) },
  });
  expect(me.statusCode).toBe(200);
  expect(me.json().id).toBe(user.id);
});

// --- Registration modes (SPEC-012) --------------------------------------

test('GET /auth/registration-mode reports the configured mode', async () => {
  await setMode('invite');
  const res = await app.inject({ method: 'GET', url: '/api/auth/registration-mode' });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ mode: 'invite', setupTokenRequired: false });
});

test('the first user becomes admin even when the mode is closed', async () => {
  await setMode('closed');
  const r = await register();
  expect(r.statusCode).toBe(201);
  expect(r.json().role).toBe('admin');
});

test('closed mode rejects registration once an admin exists', async () => {
  await seedAdmin();
  await setMode('closed');
  const r = await register();
  expect(r.statusCode).toBe(403);
});

test('open mode lets anyone register as a user', async () => {
  await seedAdmin();
  await setMode('open');
  const r = await register();
  expect(r.statusCode).toBe(201);
  expect(r.json().role).toBe('user');
});

test('invite mode without a token is rejected', async () => {
  await seedAdmin();
  await setMode('invite');
  const r = await register();
  expect(r.statusCode).toBe(403);
});

test('invite mode redeems a valid token, granting the invite role', async () => {
  const admin = await seedAdmin();
  await setMode('invite');
  const invite = await seedInvite(admin.id, { role: 'admin' });

  const r = await register({ inviteToken: invite.token });
  expect(r.statusCode).toBe(201);
  expect(r.json().role).toBe('admin');

  const [row] = await db.select().from(invites).where(eq(invites.id, invite.id));
  expect(row!.redeemedAt).not.toBeNull();
  expect(row!.redeemedByUserId).toBe(r.json().id);
});

test('an expired token is rejected', async () => {
  const admin = await seedAdmin();
  await setMode('invite');
  const invite = await seedInvite(admin.id, { expiresAt: new Date(Date.now() - 1000) });
  const r = await register({ inviteToken: invite.token });
  expect(r.statusCode).toBe(403);
});

test('a redeemed token cannot be reused', async () => {
  const admin = await seedAdmin();
  await setMode('invite');
  const invite = await seedInvite(admin.id);

  expect((await register({ inviteToken: invite.token })).statusCode).toBe(201);
  const second = await register({
    email: 'b@example.com',
    username: 'bob',
    inviteToken: invite.token,
  });
  expect(second.statusCode).toBe(403);
});

test('an email-pinned invite only accepts the matching address', async () => {
  const admin = await seedAdmin();
  await setMode('invite');
  const invite = await seedInvite(admin.id, { email: 'pinned@example.com' });

  const wrong = await register({ email: 'other@example.com', inviteToken: invite.token });
  expect(wrong.statusCode).toBe(403);

  const right = await register({ email: 'pinned@example.com', inviteToken: invite.token });
  expect(right.statusCode).toBe(201);
});

test('two concurrent redemptions of one token yield exactly one success', async () => {
  const admin = await seedAdmin();
  await setMode('invite');
  const invite = await seedInvite(admin.id);

  const [a, b] = await Promise.all([
    register({ email: 'racer1@example.com', username: 'racer1', inviteToken: invite.token }),
    register({ email: 'racer2@example.com', username: 'racer2', inviteToken: invite.token }),
  ]);
  const codes = [a.statusCode, b.statusCode].sort();
  expect(codes).toEqual([201, 403]);
});

test('ten concurrent invite registrations do not stall the connection pool', async () => {
  const admin = await seedAdmin();
  await setMode('invite');
  const pendingInvites = [];
  for (let i = 0; i < 10; i++) pendingInvites.push(await seedInvite(admin.id));

  const results = await Promise.all(
    pendingInvites.map((invite, i) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: `pool${i}@example.com`,
          username: `pool${i}`,
          displayName: `Pool ${i}`,
          password: 'supersecret1',
          inviteToken: invite.token,
        },
        remoteAddress: `192.0.2.${i + 1}`,
      }),
    ),
  );
  expect(results.map((r) => r.statusCode)).toEqual(Array(10).fill(201));
}, 15_000);

// --- Disabled accounts (SPEC-012) ---------------------------------------

test('a disabled user cannot log in and their session stops resolving', async () => {
  const user = await seedUser({ username: 'dave', passwordHash: 'x' });
  const cookie = await loginAs(user);
  // Session works before disabling.
  expect(
    (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
  ).toBe(200);

  await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id));

  // Existing cookie no longer resolves.
  expect(
    (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).statusCode,
  ).toBe(401);
});

// --- Account settings (SPEC-017) ----------------------------------------

/** Register alice through HTTP (real password hash) and capture her cookie. */
async function registerAlice() {
  const res = await register();
  const value = res.cookies.find((c) => c.name === 'rss_session')!.value;
  return { user: res.json() as { id: string }, cookie: `rss_session=${value}` };
}

const me = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
const patchMe = (cookie: string, body: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: '/api/auth/me', headers: { cookie }, payload: body });
const changePassword = (cookie: string, body: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    headers: { cookie },
    payload: body,
    remoteAddress: testIp,
  });
const login = (identifier: string, password: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier, password },
    remoteAddress: testIp,
  });

test('PATCH /auth/me updates display name and email', async () => {
  const { cookie } = await registerAlice();
  const res = await patchMe(cookie, { displayName: 'Alice B', email: 'alice.b@example.com' });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ displayName: 'Alice B', email: 'alice.b@example.com' });
  const after = await me(cookie);
  expect(after.json()).toMatchObject({ displayName: 'Alice B', email: 'alice.b@example.com' });
});

test('PATCH /auth/me rejects an email another user already holds (409)', async () => {
  await register({ email: 'taken@example.com', username: 'bob' });
  const { cookie } = await registerAlice();
  expect((await patchMe(cookie, { email: 'taken@example.com' })).statusCode).toBe(409);
  expect((await patchMe(cookie, { email: ' TAKEN@Example.COM ' })).statusCode).toBe(409);
});

test('PATCH /auth/me trims and lowercases the new email', async () => {
  const { cookie } = await registerAlice();
  const res = await patchMe(cookie, { email: '  Alice.B@Example.COM ' });
  expect(res.statusCode).toBe(200);
  expect(res.json().email).toBe('alice.b@example.com');
});

test('PATCH /auth/me re-saving your own email succeeds', async () => {
  const { cookie } = await registerAlice();
  expect((await patchMe(cookie, { email: 'a@example.com' })).statusCode).toBe(200);
});

test('PATCH /auth/me rejects an email longer than 254 characters', async () => {
  const { cookie } = await registerAlice();
  const long = `${'a'.repeat(250)}@example.com`;
  expect((await patchMe(cookie, { email: long })).statusCode).toBe(400);
});

test('concurrent PATCH /auth/me updates to one email yield 200 and 409', async () => {
  const first = await register();
  const second = await register({ email: 'b@example.com', username: 'bob', displayName: 'Bob' });
  const cookie = (res: typeof first) =>
    `rss_session=${res.cookies.find((c) => c.name === 'rss_session')!.value}`;

  const [a, b] = await Promise.all([
    patchMe(cookie(first), { email: 'same@example.com' }),
    patchMe(cookie(second), { email: 'same@example.com' }),
  ]);
  expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
});

test('PATCH /auth/me with an empty body is 400, and anonymous is 401', async () => {
  const { cookie } = await registerAlice();
  expect((await patchMe(cookie, {})).statusCode).toBe(400);
  expect(
    (await app.inject({ method: 'PATCH', url: '/api/auth/me', payload: { displayName: 'X' } }))
      .statusCode,
  ).toBe(401);
});

test('change-password: wrong current is 400 and leaves the old password working', async () => {
  const { cookie } = await registerAlice();
  const res = await changePassword(cookie, {
    currentPassword: 'wrongpass',
    newPassword: 'brandnewpass9',
  });
  expect(res.statusCode).toBe(400);
  expect((await login('alice', 'supersecret1')).statusCode).toBe(200);
});

test('change-password: correct current swaps the password', async () => {
  const { cookie } = await registerAlice();
  const res = await changePassword(cookie, {
    currentPassword: 'supersecret1',
    newPassword: 'brandnewpass9',
  });
  expect(res.statusCode).toBe(204);
  expect((await login('alice', 'brandnewpass9')).statusCode).toBe(200);
  expect((await login('alice', 'supersecret1')).statusCode).toBe(401);
});

test('change-password rotates the session and invalidates every old session', async () => {
  const { user, cookie } = await registerAlice();
  const otherCookie = await loginAs(user); // a second device
  expect((await me(otherCookie)).statusCode).toBe(200);

  const res = await changePassword(cookie, {
    currentPassword: 'supersecret1',
    newPassword: 'brandnewpass9',
  });
  expect(res.statusCode).toBe(204);

  expect((await me(cookie)).statusCode).toBe(401); // old current token is rejected
  expect((await me(otherCookie)).statusCode).toBe(401); // other device signed out

  const newToken = res.cookies.find((c) => c.name === 'rss_session')?.value;
  expect(newToken).toBeTruthy();
  expect(newToken).not.toBe(cookie.split('=')[1]);
  expect((await me(`rss_session=${newToken}`)).statusCode).toBe(200);
});

test('change-password requires auth', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/change-password',
    payload: { currentPassword: 'x', newPassword: 'brandnewpass9' },
    remoteAddress: testIp,
  });
  expect(res.statusCode).toBe(401);
});

// --- Password reset links -------------------------------------------------

const resetPassword = (token: string, newPassword: string, ip = testIp) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/reset-password',
    payload: { token, newPassword },
    remoteAddress: ip,
  });

async function seedResetToken(
  userId: string,
  overrides: Partial<typeof passwordResetTokens.$inferInsert> = {},
) {
  const token = randomBytes(24).toString('base64url');
  await db.insert(passwordResetTokens).values({
    tokenHash: hashPasswordResetToken(token),
    userId,
    createdByUserId: userId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  });
  return token;
}

test('a valid reset link sets a new password, consumes the token, and swaps sessions', async () => {
  const created = await register();
  const user = created.json() as { id: string };
  const oldCookie = `rss_session=${created.cookies.find((c) => c.name === 'rss_session')!.value}`;
  const otherCookie = await loginAs(user);
  const token = await seedResetToken(user.id);

  const res = await resetPassword(token, 'brandnewpass9');
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({ id: user.id, username: 'alice' });
  const freshCookie = res.cookies.find((c) => c.name === 'rss_session')?.value;
  expect(freshCookie).toBeTruthy();
  expect((await me(`rss_session=${freshCookie}`)).statusCode).toBe(200);
  expect((await me(oldCookie)).statusCode).toBe(401);
  expect((await me(otherCookie)).statusCode).toBe(401);
  expect((await login('alice', 'supersecret1')).statusCode).toBe(401);
  expect((await login('alice', 'brandnewpass9')).statusCode).toBe(200);

  // Single use.
  expect((await resetPassword(token, 'anotherpass9')).statusCode).toBe(400);
  const [row] = await db
    .select()
    .from(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, user.id));
  expect(row!.usedAt).not.toBeNull();
});

test('an expired reset link is refused and leaves the old password working', async () => {
  const created = await register();
  const user = created.json() as { id: string };
  const token = await seedResetToken(user.id, { expiresAt: new Date(Date.now() - 1000) });

  const res = await resetPassword(token, 'brandnewpass9');
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toBe('invalid_reset_token');
  expect((await login('alice', 'supersecret1')).statusCode).toBe(200);
  expect((await login('alice', 'brandnewpass9')).statusCode).toBe(401);
});

test('a reset token changes only its own user account', async () => {
  const alice = (await register()).json() as { id: string };
  const bob = (
    await register({ email: 'b@example.com', username: 'bob', displayName: 'Bob' })
  ).json() as { id: string };
  const token = await seedResetToken(bob.id);

  const res = await resetPassword(token, 'bobnewpass99');
  expect(res.statusCode).toBe(200);
  expect(res.json().username).toBe('bob');
  expect((await login('alice', 'supersecret1')).statusCode).toBe(200);
  expect((await login('bob', 'bobnewpass99')).statusCode).toBe(200);

  const [row] = await db
    .select()
    .from(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, bob.id));
  expect(row!.userId).toBe(bob.id);
  expect(row!.userId).not.toBe(alice.id);
});

test('a disabled account cannot redeem a reset link or consume it', async () => {
  const created = await register();
  const user = created.json() as { id: string };
  await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, user.id));
  const token = await seedResetToken(user.id);

  const res = await resetPassword(token, 'brandnewpass9');
  expect(res.statusCode).toBe(403);
  expect(res.json().error).toBe('account_disabled');
  const [row] = await db
    .select()
    .from(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, user.id));
  expect(row!.usedAt).toBeNull();
});

test('reset-password validates its body and rate limits attempts', async () => {
  expect((await resetPassword('', 'brandnewpass9')).statusCode).toBe(400);
  expect((await resetPassword('nope', 'short')).statusCode).toBe(400);

  const ip = '203.0.113.200';
  for (let i = 0; i < 10; i++) {
    expect((await resetPassword(`unknown-${i}`, 'brandnewpass9', ip)).statusCode).toBe(400);
  }
  expect((await resetPassword('unknown-10', 'brandnewpass9', ip)).statusCode).toBe(429);
});

// --- Abuse controls (GHSA-9vrr-gp86-v4vw) --------------------------------

test('the first admin registration requires SETUP_TOKEN when configured', async () => {
  env.SETUP_TOKEN = 'setup-secret-0123456789';
  const mode = await app.inject({ method: 'GET', url: '/api/auth/registration-mode' });
  expect(mode.json()).toMatchObject({ setupTokenRequired: true });

  expect((await register()).statusCode).toBe(403);
  expect((await register({ setupToken: 'wrong-token-0123456789' })).statusCode).toBe(403);

  const ok = await register({ setupToken: env.SETUP_TOKEN });
  expect(ok.statusCode).toBe(201);
  expect(ok.json().role).toBe('admin');

  const next = await register({ email: 'b@example.com', username: 'bob' });
  expect(next.statusCode).toBe(201);
  expect(next.json().role).toBe('user');
});

test('invalid login responses do not reveal whether an account exists', async () => {
  await register();
  const existing = await login('alice', 'wrongpass');
  const missing = await login('missing@example.com', 'wrongpass');
  expect(existing.statusCode).toBe(401);
  expect(missing.statusCode).toBe(401);
  expect(missing.json()).toEqual(existing.json());
});

test('login rejects an oversized identifier or password with 400', async () => {
  const longIdentifier = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier: 'a'.repeat(321), password: 'wrongpass' },
    remoteAddress: testIp,
  });
  expect(longIdentifier.statusCode).toBe(400);

  const longPassword = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier: 'alice', password: 'p'.repeat(257) },
    remoteAddress: testIp,
  });
  expect(longPassword.statusCode).toBe(400);
});

test('parallel failed logins against one identifier respect the limit', async () => {
  await register();
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { identifier: 'alice', password: 'wrongpass' },
        remoteAddress: testIp,
      }),
    ),
  );
  const codes = results.map((r) => r.statusCode);
  expect(codes.filter((code) => code === 401)).toHaveLength(5);
  expect(codes.filter((code) => code === 429)).toHaveLength(1);
});

test('username and email share one account budget across IPs', async () => {
  await register();
  const identifiers = ['alice', 'a@example.com', 'alice', 'a@example.com', 'alice'];
  for (const [i, identifier] of identifiers.entries()) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier, password: 'wrongpass' },
      remoteAddress: `203.0.113.${i + 1}`,
    });
    expect(res.statusCode).toBe(401);
  }
  const blocked = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier: 'a@example.com', password: 'supersecret1' },
    remoteAddress: '203.0.113.99',
  });
  expect(blocked.statusCode).toBe(429);
});

test('repeated failed logins from one IP hit the login rate limit before the global limit', async () => {
  let last = 0;
  for (let i = 0; i < 11; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: `missing${i}@example.com`, password: 'wrongpass' },
      remoteAddress: testIp,
    });
    if (i < 10) expect(res.statusCode).toBe(401);
    last = res.statusCode;
  }
  expect(last).toBe(429);
});

test('repeated failed logins against one identifier are limited across IPs', async () => {
  await register();
  for (let i = 1; i <= 5; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { identifier: i === 1 ? 'ALICE' : 'alice', password: 'wrongpass' },
      remoteAddress: `203.0.113.${i}`,
    });
    expect(res.statusCode).toBe(401);
  }
  const blocked = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { identifier: 'alice', password: 'supersecret1' },
    remoteAddress: '203.0.113.99',
  });
  expect(blocked.statusCode).toBe(429);
});

test('registration is limited per IP and still works for allowed requests', async () => {
  await seedAdmin();
  for (let i = 0; i < 5; i++) {
    const res = await register({
      email: `new${i}@example.com`,
      username: `new${i}`,
      displayName: `New ${i}`,
    });
    expect(res.statusCode).toBe(201);
  }
  const blocked = await register({
    email: 'new5@example.com',
    username: 'new5',
    displayName: 'New 5',
  });
  expect(blocked.statusCode).toBe(429);
});

test('change-password is limited per user and IP', async () => {
  const { cookie } = await registerAlice();
  for (let i = 0; i < 5; i++) {
    const res = await changePassword(cookie, {
      currentPassword: 'wrongpass',
      newPassword: 'brandnewpass9',
    });
    expect(res.statusCode).toBe(400);
  }
  const blocked = await changePassword(cookie, {
    currentPassword: 'supersecret1',
    newPassword: 'brandnewpass9',
  });
  expect(blocked.statusCode).toBe(429);
});
