import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type * as HttpDispatcher from './http-dispatcher.js';

// Migration 0026 drops the WebSub secrets and tokens. These tests run its SQL
// again on seeded rows, then check that a feed subscribes with new values.

const publicFetchHeaders = vi.hoisted(() => vi.fn());
vi.mock('./http-dispatcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HttpDispatcher>();
  return { ...actual, publicFetchHeaders };
});

const { subscribeToHub, unsubscribeFromHub } = await import('./websub.js');
const { db } = await import('../db/index.js');
const { feeds } = await import('../db/schema.js');
const { env } = await import('../env.js');
const { resetDb, seedFeed } = await import('../../test/helpers.js');

const MIGRATION = readFileSync(
  new URL('../../drizzle/0026_reset_websub_subscriptions.sql', import.meta.url),
  'utf8',
);
const runMigration = () => db.execute(sql.raw(MIGRATION));
const reload = async (id: string) => (await db.select().from(feeds).where(eq(feeds.id, id)))[0]!;

const websub = {
  websubHubUrl: 'https://hub.example/',
  websubTopicUrl: 'https://blog.example/feed.xml',
  websubSecret: 'old-secret',
  websubCallbackToken: 'old-token',
};

const defaultPublicUrl = env.PUBLIC_URL;
beforeEach(async () => {
  await resetDb();
  publicFetchHeaders.mockReset();
  publicFetchHeaders.mockResolvedValue({ statusCode: 202, headers: {} });
});
afterEach(() => {
  env.PUBLIC_URL = defaultPublicUrl;
});

test('clears an active subscription, and the feed subscribes again with new values', async () => {
  env.PUBLIC_URL = 'https://reader.example';
  const feed = await seedFeed({
    ...websub,
    websubState: 'active',
    websubLeaseExpiresAt: new Date(Date.now() + 86_400_000),
  });

  await runMigration();
  const cleared = await reload(feed.id);
  expect(cleared).toMatchObject({
    websubHubUrl: websub.websubHubUrl,
    websubTopicUrl: websub.websubTopicUrl,
    websubSecret: null,
    websubCallbackToken: null,
    websubLeaseExpiresAt: null,
    websubState: 'inactive',
  });

  await subscribeToHub(cleared);
  const renewed = await reload(feed.id);
  expect(renewed.websubState).toBe('pending');
  expect(renewed.websubSecret).toMatch(/^[0-9a-f]{48}$/);
  expect(renewed.websubCallbackToken).toMatch(/^[0-9a-f]{32}$/);
  const form = new URLSearchParams(publicFetchHeaders.mock.calls[0]![1].body);
  expect(form.get('hub.secret')).toBe(renewed.websubSecret);
  expect(form.get('hub.callback')).toBe(
    `https://reader.example/api/websub/callback/${renewed.websubCallbackToken}`,
  );
});

test('rotates both credentials when only one is missing', async () => {
  env.PUBLIC_URL = 'https://reader.example';
  const feed = await seedFeed({
    ...websub,
    websubSecret: null,
    websubState: 'inactive',
  });

  await subscribeToHub(feed);

  const renewed = await reload(feed.id);
  expect(renewed.websubSecret).toMatch(/^[0-9a-f]{48}$/);
  expect(renewed.websubCallbackToken).toMatch(/^[0-9a-f]{32}$/);
  expect(renewed.websubCallbackToken).not.toBe(websub.websubCallbackToken);
});

test('refuses to subscribe or unsubscribe to an HTTP hub', async () => {
  env.PUBLIC_URL = 'https://reader.example';
  const subscribeFeed = await seedFeed({
    ...websub,
    feedUrl: 'https://one.example/feed.xml',
    websubHubUrl: 'http://hub.example/',
    websubSecret: null,
    websubCallbackToken: null,
    websubState: 'inactive',
  });
  const unsubscribeFeed = await seedFeed({
    ...websub,
    feedUrl: 'https://two.example/feed.xml',
    websubHubUrl: 'http://hub.example/',
    websubState: 'inactive',
  });

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await subscribeToHub(subscribeFeed);
  } finally {
    warn.mockRestore();
  }
  await unsubscribeFromHub(unsubscribeFeed);

  expect(publicFetchHeaders).not.toHaveBeenCalled();
  const subscribed = await reload(subscribeFeed.id);
  expect(subscribed.websubState).toBe('inactive');
  expect(subscribed.websubSecret).toBeNull();
  expect(subscribed.websubCallbackToken).toBeNull();
});

test('keeps a denied feed denied and leaves feeds without WebSub alone', async () => {
  const denied = await seedFeed({ ...websub, websubState: 'denied' });
  const plain = await seedFeed({ title: 'Plain' });
  const before = await reload(plain.id);

  await runMigration();

  expect(await reload(denied.id)).toMatchObject({ websubState: 'denied', websubSecret: null });
  expect(await reload(plain.id)).toEqual(before);
});
