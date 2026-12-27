import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import type * as FeedFetch from '../lib/feed-fetch.js';

// Keep the route off the network: the "fetch that validates the new URL" is a
// controllable no-op here.
const fetchAndStoreFeed = vi.hoisted(() => vi.fn(async (_feed?: { id: string }) => {}));
vi.mock('../lib/feed-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof FeedFetch>();
  return { ...actual, fetchAndStoreFeed };
});

const { buildApp } = await import('../app.js');
const { FEEDS_FETCH_RATE_LIMITS } = await import('./feeds.js');
const { db } = await import('../db/index.js');
const { articles, articleStates, feeds, filterRules, savedSearches, subscriptions } =
  await import('../db/schema.js');
const { env } = await import('../env.js');
const {
  loginAs,
  resetDb,
  seedArticle,
  seedArticleState,
  seedFeed,
  seedProfile,
  seedSubscription,
  seedUser,
} = await import('../../test/helpers.js');

let app: FastifyInstance;
beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
const defaultMaxFeeds = env.MAX_FEEDS_PER_USER;

beforeEach(async () => {
  await resetDb();
  fetchAndStoreFeed.mockReset();
  fetchAndStoreFeed.mockImplementation(async () => {});
});
afterEach(() => {
  env.MAX_FEEDS_PER_USER = defaultMaxFeeds;
});

const changeUrl = (cookie: string, subId: string, feedUrl: string) =>
  app.inject({
    method: 'PATCH',
    url: `/api/feeds/${subId}/url`,
    headers: { cookie },
    payload: { feedUrl },
  });

test('re-points the subscription to a feed at the new URL and drops the orphan', async () => {
  const user = await seedUser();
  const oldFeed = await seedFeed({ feedUrl: 'https://old.example/feed.xml' });
  const sub = await seedSubscription(user.id, oldFeed.id);
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://new.example/feed.xml');
  expect(res.statusCode).toBe(200);
  expect(res.json().feedUrl).toBe('https://new.example/feed.xml');
  expect(fetchAndStoreFeed).toHaveBeenCalledTimes(1); // validated the new feed

  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(row!.feedId).not.toBe(oldFeed.id);
  expect(await db.select().from(feeds).where(eq(feeds.id, oldFeed.id))).toHaveLength(0);
});

test('keeps a starred article when the only subscriber changes the feed URL', async () => {
  const user = await seedUser();
  const oldFeed = await seedFeed({ feedUrl: 'https://old.example/feed.xml' });
  const article = await seedArticle(oldFeed.id, {
    title: 'Keep me',
    url: 'https://old.example/post',
  });
  const sub = await seedSubscription(user.id, oldFeed.id);
  await seedArticleState(user.id, article.id, { starred: true });
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://new.example/feed.xml');
  expect(res.statusCode).toBe(200);
  expect(await db.select().from(feeds).where(eq(feeds.id, oldFeed.id))).toHaveLength(1);
  expect(await db.select().from(articles).where(eq(articles.id, article.id))).toHaveLength(1);
  const [state] = await db
    .select()
    .from(articleStates)
    .where(and(eq(articleStates.userId, user.id), eq(articleStates.articleId, article.id)));
  expect(state?.starred).toBe(true);
});

test('keeps a shared item on a public page when another user changes the URL', async () => {
  const alice = await seedUser({ displayName: 'Alice' });
  await seedProfile(alice.id, { slug: 'alice', visibility: 'public' });
  const oldFeed = await seedFeed({
    feedUrl: 'https://shared.example/feed.xml',
    siteUrl: 'https://old.example',
  });
  const article = await seedArticle(oldFeed.id, {
    title: 'Shared post',
    url: 'https://old.example/post',
  });
  await seedArticleState(alice.id, article.id, {
    shared: true,
    sharedAt: new Date('2026-12-01T00:00:00Z'),
    shareNote: 'Keep this',
  });
  // Alice used to subscribe, then unsubscribed.
  const aliceSub = await seedSubscription(alice.id, oldFeed.id);
  await db.delete(subscriptions).where(eq(subscriptions.id, aliceSub.id));

  const bob = await seedUser();
  const bobSub = await seedSubscription(bob.id, oldFeed.id);
  const cookie = await loginAs(bob);

  const res = await changeUrl(cookie, bobSub.id, 'https://new-shared.example/feed.xml');
  expect(res.statusCode).toBe(200);

  expect(await db.select().from(feeds).where(eq(feeds.id, oldFeed.id))).toHaveLength(1);
  expect(await db.select().from(articles).where(eq(articles.id, article.id))).toHaveLength(1);
  const [state] = await db
    .select()
    .from(articleStates)
    .where(and(eq(articleStates.userId, alice.id), eq(articleStates.articleId, article.id)));
  expect(state).toMatchObject({ shared: true, shareNote: 'Keep this' });

  const page = await app.inject({ method: 'GET', url: '/u/alice' });
  expect(page.statusCode).toBe(200);
  expect(page.body).toContain('Shared post');
  expect(page.body).toContain('Keep this');
});

test("moves the caller's rules and saved searches to the new feed", async () => {
  const user = await seedUser();
  const oldFeed = await seedFeed({ feedUrl: 'https://old-rules.example/feed.xml' });
  const sub = await seedSubscription(user.id, oldFeed.id);
  const [rule] = await db
    .insert(filterRules)
    .values({
      userId: user.id,
      feedId: oldFeed.id,
      field: 'title',
      phrase: 'sponsored',
      action: 'markRead',
    })
    .returning();
  const [search] = await db
    .insert(savedSearches)
    .values({ userId: user.id, feedId: oldFeed.id, name: 'Local', q: 'tag:local' })
    .returning();
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://new-rules.example/feed.xml');
  expect(res.statusCode).toBe(200);
  const newFeedId = res.json().feedId as string;

  const [movedRule] = await db.select().from(filterRules).where(eq(filterRules.id, rule!.id));
  const [movedSearch] = await db
    .select()
    .from(savedSearches)
    .where(eq(savedSearches.id, search!.id));
  expect(movedRule?.feedId).toBe(newFeedId);
  expect(movedSearch?.feedId).toBe(newFeedId);
  expect(await db.select().from(feeds).where(eq(feeds.id, oldFeed.id))).toHaveLength(0);
});

test("applies the caller's rules to articles already stored under the target feed", async () => {
  const user = await seedUser();
  const oldFeed = await seedFeed({ feedUrl: 'https://old-apply.example/feed.xml' });
  const newFeed = await seedFeed({ feedUrl: 'https://new-apply.example/feed.xml' });
  const matching = await seedArticle(newFeed.id, { title: 'Sponsored post' });
  const other = await seedArticle(newFeed.id, { title: 'Real post' });
  const sub = await seedSubscription(user.id, oldFeed.id);
  await db.insert(filterRules).values({
    userId: user.id,
    feedId: oldFeed.id,
    field: 'title',
    phrase: 'sponsored',
    action: 'markRead',
  });
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, newFeed.feedUrl);
  expect(res.statusCode).toBe(200);
  expect(res.json().feedId).toBe(newFeed.id);

  const states = await db.select().from(articleStates).where(eq(articleStates.userId, user.id));
  expect(states).toHaveLength(1);
  expect(states[0]).toMatchObject({ articleId: matching.id, read: true, starred: false });
  expect(states.find((s) => s.articleId === other.id)).toBeUndefined();
});

test("keeps another user's rules and saved searches when the last subscriber changes URL", async () => {
  const alice = await seedUser();
  const oldFeed = await seedFeed({ feedUrl: 'https://kept-rules.example/feed.xml' });
  await db.insert(filterRules).values({
    userId: alice.id,
    feedId: oldFeed.id,
    field: 'title',
    phrase: 'sponsored',
    action: 'markRead',
  });
  await db.insert(savedSearches).values({
    userId: alice.id,
    feedId: oldFeed.id,
    name: 'Kept',
    q: 'tag:kept',
  });
  // Alice used to subscribe, then unsubscribed.
  const aliceSub = await seedSubscription(alice.id, oldFeed.id);
  await db.delete(subscriptions).where(eq(subscriptions.id, aliceSub.id));

  const bob = await seedUser();
  const bobSub = await seedSubscription(bob.id, oldFeed.id);
  const cookie = await loginAs(bob);

  const res = await changeUrl(cookie, bobSub.id, 'https://new-kept.example/feed.xml');
  expect(res.statusCode).toBe(200);
  expect(await db.select().from(feeds).where(eq(feeds.id, oldFeed.id))).toHaveLength(1);
  const rules = await db.select().from(filterRules).where(eq(filterRules.userId, alice.id));
  const searches = await db.select().from(savedSearches).where(eq(savedSearches.userId, alice.id));
  expect(rules).toHaveLength(1);
  expect(rules[0]!.feedId).toBe(oldFeed.id);
  expect(searches).toHaveLength(1);
  expect(searches[0]!.feedId).toBe(oldFeed.id);
});

test('still drops the old feed when only read state remains', async () => {
  const user = await seedUser();
  const oldFeed = await seedFeed({ feedUrl: 'https://old-read.example/feed.xml' });
  const article = await seedArticle(oldFeed.id, { title: 'Read post' });
  const sub = await seedSubscription(user.id, oldFeed.id);
  await seedArticleState(user.id, article.id, { read: true });
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://new-read.example/feed.xml');
  expect(res.statusCode).toBe(200);
  expect(await db.select().from(feeds).where(eq(feeds.id, oldFeed.id))).toHaveLength(0);
  expect(await db.select().from(articles).where(eq(articles.id, article.id))).toHaveLength(0);
});

test('rejects a new URL that is not a valid feed (422) and cleans up', async () => {
  const user = await seedUser();
  const oldFeed = await seedFeed();
  const sub = await seedSubscription(user.id, oldFeed.id);
  const cookie = await loginAs(user);
  fetchAndStoreFeed.mockImplementationOnce(async (feed) => {
    await db.update(feeds).set({ lastError: 'not xml' }).where(eq(feeds.id, feed!.id));
  });

  const res = await changeUrl(cookie, sub.id, 'https://bad.example/parking.html');
  expect(res.statusCode).toBe(422);

  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(row!.feedId).toBe(oldFeed.id); // unchanged
  expect(
    await db.select().from(feeds).where(eq(feeds.feedUrl, 'https://bad.example/parking.html')),
  ).toHaveLength(0);
});

test('rejects re-pointing to a feed the user already subscribes to (409)', async () => {
  const user = await seedUser();
  const feedA = await seedFeed({ feedUrl: 'https://a.example/feed.xml' });
  const feedB = await seedFeed({ feedUrl: 'https://b.example/feed.xml' });
  const subA = await seedSubscription(user.id, feedA.id);
  await seedSubscription(user.id, feedB.id);
  const cookie = await loginAs(user);

  expect((await changeUrl(cookie, subA.id, 'https://b.example/feed.xml')).statusCode).toBe(409);
});

test('POST /feeds/refresh force-fetches all of the caller’s feeds only', async () => {
  const user = await seedUser();
  const f1 = await seedFeed();
  const f2 = await seedFeed();
  await seedSubscription(user.id, f1.id);
  await seedSubscription(user.id, f2.id);
  // Another user's feed must not be fetched.
  const other = await seedUser();
  const f3 = await seedFeed();
  await seedSubscription(other.id, f3.id);
  const cookie = await loginAs(user);

  const res = await app.inject({ method: 'POST', url: '/api/feeds/refresh', headers: { cookie } });
  expect(res.statusCode).toBe(200);
  expect(res.json().refreshed).toBe(2);
  expect(fetchAndStoreFeed).toHaveBeenCalledTimes(2);
  const fetched = fetchAndStoreFeed.mock.calls.map((c) => c[0]!.id).sort();
  expect(fetched).toEqual([f1.id, f2.id].sort());
});

test('rejects a second bulk refresh for the same user while one is running', async () => {
  const user = await seedUser();
  const feed = await seedFeed();
  await seedSubscription(user.id, feed.id);
  const cookie = await loginAs(user);
  let release: () => void = () => {};
  fetchAndStoreFeed.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );

  const first = app.inject({ method: 'POST', url: '/api/feeds/refresh', headers: { cookie } });
  await vi.waitFor(() => expect(fetchAndStoreFeed).toHaveBeenCalledTimes(1));
  const second = await app.inject({
    method: 'POST',
    url: '/api/feeds/refresh',
    headers: { cookie },
  });
  expect(second.statusCode).toBe(409);
  expect(second.json()).toMatchObject({ error: 'refresh_in_progress' });

  release();
  const res = await first;
  expect(res.statusCode).toBe(200);
  expect(res.json().refreshed).toBe(1);
});

test('POST /feeds/refresh is rate limited per user', async () => {
  const user = await seedUser();
  const cookie = await loginAs(user);
  const max = FEEDS_FETCH_RATE_LIMITS.refreshAll.max;
  for (let i = 0; i < max; i++) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/feeds/refresh',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
  }
  const blocked = await app.inject({
    method: 'POST',
    url: '/api/feeds/refresh',
    headers: { cookie },
  });
  expect(blocked.statusCode).toBe(429);
});

test('blocks creating a new feed over the per-user feed quota', async () => {
  env.MAX_FEEDS_PER_USER = 2;
  const user = await seedUser();
  // The old feed is someone else's, so leaving it does not free a slot.
  const oldFeed = await seedFeed({ feedUrl: 'https://old.example/feed.xml' });
  for (const n of [1, 2]) {
    const own = await seedFeed({
      feedUrl: `https://own-${n}.example/feed.xml`,
      createdByUserId: user.id,
    });
    await seedSubscription(user.id, own.id);
  }
  const sub = await seedSubscription(user.id, oldFeed.id);
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://new.example/feed.xml');
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'too_many_feeds' });
  expect(fetchAndStoreFeed).not.toHaveBeenCalled();
  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(row!.feedId).toBe(oldFeed.id);
});

test('a user at the feed quota can still move their own feed', async () => {
  env.MAX_FEEDS_PER_USER = 1;
  const user = await seedUser();
  const oldFeed = await seedFeed({
    feedUrl: 'https://old.example/feed.xml',
    createdByUserId: user.id,
  });
  const sub = await seedSubscription(user.id, oldFeed.id);
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://new.example/feed.xml');
  expect(res.statusCode).toBe(200);
  const [row] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(row!.feedId).not.toBe(oldFeed.id);
});

test('a no-op change to the same URL returns 200 without fetching', async () => {
  const user = await seedUser();
  const feed = await seedFeed({ feedUrl: 'https://same.example/feed.xml' });
  const sub = await seedSubscription(user.id, feed.id);
  const cookie = await loginAs(user);

  const res = await changeUrl(cookie, sub.id, 'https://same.example/feed.xml');
  expect(res.statusCode).toBe(200);
  expect(fetchAndStoreFeed).not.toHaveBeenCalled();
});
