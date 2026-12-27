import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { db } from '../db/index.js';
import { sessions } from '../db/schema.js';
import { resetDb, seedUser } from '../../test/helpers.js';
import {
  createSession,
  deleteExpiredSessions,
  destroySession,
  hashSessionToken,
  resolveSession,
} from './session.js';

beforeEach(async () => {
  await resetDb();
});

test('sessions store a SHA-256 hash, never the raw bearer token', async () => {
  const user = await seedUser();
  const { token } = await createSession(user.id);

  const [row] = await db.select().from(sessions).where(eq(sessions.userId, user.id));
  expect(row!.id).toBe(createHash('sha256').update(token).digest('hex'));
  expect(row!.id).toBe(hashSessionToken(token));
  expect(row!.id).not.toBe(token);
  expect(await resolveSession(token)).toMatchObject({ id: user.id });

  await destroySession(token);
  expect(await db.select().from(sessions).where(eq(sessions.userId, user.id))).toHaveLength(0);
});

test('deleteExpiredSessions removes expired rows and keeps current ones', async () => {
  const user = await seedUser();
  const now = Date.now();
  const expiredToken = 'expired-token';
  const liveToken = 'live-token';
  await db.insert(sessions).values([
    {
      id: hashSessionToken(expiredToken),
      userId: user.id,
      expiresAt: new Date(now - 60_000),
    },
    {
      id: hashSessionToken(liveToken),
      userId: user.id,
      expiresAt: new Date(now + 60_000),
    },
  ]);

  expect(await deleteExpiredSessions()).toBe(1);
  const left = await db.select().from(sessions).where(eq(sessions.userId, user.id));
  expect(left.map((row) => row.id)).toEqual([hashSessionToken(liveToken)]);
});
