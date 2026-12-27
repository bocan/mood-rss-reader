import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';

interface RespSpec {
  statusCode?: number;
  headers?: Record<string, string>;
  body?: string;
}
const responses = vi.hoisted(() => new Map<string, RespSpec>());
const requestMock = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:dns', () => ({
  lookup: (_hostname: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options.all) cb(null, [{ address: '93.184.216.34', family: 4 }]);
    else cb(null, '93.184.216.34', 4);
  },
}));

vi.mock('undici', () => ({
  request: vi.fn(async (url: string) => {
    requestMock.count++;
    const r = responses.get(url);
    if (!r) throw new Error(`no mock for ${url}`);
    return {
      statusCode: r.statusCode ?? 200,
      headers: r.headers ?? { 'content-type': 'text/html' },
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(r.body ?? '', 'utf8');
        },
        destroy() {},
        dump: async () => {},
        text: async () => r.body ?? '',
      },
    };
  }),
  buildConnector: () => () => {},
  Agent: class {
    compose() {
      return this;
    }
  },
  interceptors: { redirect: () => ({}) },
}));

const { buildApp } = await import('../app.js');
const { db } = await import('../db/index.js');
const { feeds, subscriptions } = await import('../db/schema.js');
const { env } = await import('../env.js');
const { loginAs, resetDb, seedFeed, seedFolder, seedUser } = await import('../../test/helpers.js');

const RSS = (title: string, items = 2) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title>` +
  `<link>https://site.example</link><description>d</description>` +
  Array.from(
    { length: items },
    (_, i) =>
      `<item><title>Item ${i}</title><link>https://site.example/${i}</link><guid>g${i}</guid></item>`,
  ).join('') +
  `</channel></rss>`;

let app: FastifyInstance;
let cookie: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
const defaultMaxFeeds = env.MAX_FEEDS_PER_USER;
const defaultMaxSubscriptions = env.MAX_SUBSCRIPTIONS_PER_USER;
const defaultMaxCreatedFeeds = env.MAX_CREATED_FEEDS_PER_USER;

beforeEach(async () => {
  await resetDb();
  responses.clear();
  requestMock.count = 0;
  cookie = await loginAs(await seedUser());
});
afterEach(() => {
  env.MAX_FEEDS_PER_USER = defaultMaxFeeds;
  env.MAX_SUBSCRIPTIONS_PER_USER = defaultMaxSubscriptions;
  env.MAX_CREATED_FEEDS_PER_USER = defaultMaxCreatedFeeds;
});

test('subscribe to a direct feed populates metadata and stores articles', async () => {
  const feedUrl = 'https://site.example/rss.xml';
  responses.set(feedUrl, {
    headers: { 'content-type': 'application/rss+xml' },
    body: RSS('My Feed', 3),
  });
  responses.set('https://site.example', {
    headers: { 'content-type': 'text/html' },
    body: '<html></html>',
  });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feedUrl },
  });
  expect(res.statusCode).toBe(201);
  expect(res.json().feed.title).toBe('My Feed');
  expect(res.json().feed.faviconUrl).toBeTruthy();

  const list = await app.inject({ method: 'GET', url: '/api/feeds', headers: { cookie } });
  expect(list.json().items).toHaveLength(1);
  expect(list.json().items[0].unreadCount).toBe(3); // three stored articles, all unread
});

test('subscribing returns only the feed fields a client may see', async () => {
  // Someone else added this feed, and it has an active WebSub subscription.
  const owner = await seedUser();
  const known = await seedFeed({
    feedUrl: 'https://known.example/rss',
    createdByUserId: owner.id,
    websubSecret: 'the-secret',
    websubCallbackToken: 'the-token',
    websubState: 'active',
  });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: known.feedUrl },
  });
  expect(res.statusCode).toBe(201);
  expect(Object.keys(res.json().feed).sort()).toEqual([
    'description',
    'faviconUrl',
    'feedUrl',
    'id',
    'lastError',
    'lastFetchedAt',
    'siteUrl',
    'title',
  ]);
  for (const hidden of ['the-secret', 'the-token', owner.id]) {
    expect(res.body).not.toContain(hidden);
  }
});

test('subscribing into another user folder returns 400 before any fetch or insert', async () => {
  const other = await seedUser();
  const foreignFolder = await seedFolder(other.id);
  const feedUrl = 'https://site.example/foreign-folder.xml';

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feedUrl, folderId: foreignFolder.id },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'invalid_folder' });
  expect(requestMock.count).toBe(0);

  const subRows = await db.select().from(subscriptions);
  expect(subRows).toHaveLength(0);
});

test('subscribing into an unknown folder returns 400, not 500', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: {
      url: 'https://site.example/no-folder.xml',
      folderId: '00000000-0000-4000-8000-000000000000',
    },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'invalid_folder' });
  expect(requestMock.count).toBe(0);
});

test('homepage with multiple feeds returns 409 with candidates and writes nothing', async () => {
  const home = 'https://blog.example/';
  responses.set(home, {
    headers: { 'content-type': 'text/html' },
    body:
      '<html><head>' +
      '<link rel="alternate" type="application/rss+xml" href="/rss.xml">' +
      '<link rel="alternate" type="application/atom+xml" href="/atom.xml">' +
      '</head></html>',
  });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: home },
  });
  expect(res.statusCode).toBe(409);
  expect(res.json().error).toBe('ambiguous_feed');
  expect(res.json().candidates).toHaveLength(2);

  const list = await app.inject({ method: 'GET', url: '/api/feeds', headers: { cookie } });
  expect(list.json().items).toHaveLength(0); // nothing subscribed
});

test('a new feed whose first fetch fails is dropped and not subscribed', async () => {
  const feedUrl = 'https://broken.example/rss.xml';
  responses.set(feedUrl, {
    headers: { 'content-type': 'application/rss+xml' },
    body: '<not-a-feed>',
  });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feedUrl },
  });
  expect(res.statusCode).toBe(422);
  expect(res.json().error).toBe('invalid_feed');
  expect(await db.select().from(feeds).where(eq(feeds.feedUrl, feedUrl))).toHaveLength(0);
  expect(await db.select().from(subscriptions)).toHaveLength(0);
});

test('homepage with no discoverable feed returns 422', async () => {
  const home = 'https://empty.example/';
  responses.set(home, {
    headers: { 'content-type': 'text/html' },
    body: '<html><body>nope</body></html>',
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: home },
  });
  expect(res.statusCode).toBe(422);
  expect(res.json().error).toBe('no_feed_found');
});

test('re-subscribing to an existing feed dedups and does not refetch', async () => {
  const feedUrl = 'https://site.example/rss.xml';
  responses.set(feedUrl, {
    headers: { 'content-type': 'application/rss+xml' },
    body: RSS('My Feed'),
  });
  responses.set('https://site.example', {
    headers: { 'content-type': 'text/html' },
    body: '<html></html>',
  });

  const first = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feedUrl },
  });
  expect(first.statusCode).toBe(201);
  const fetchesAfterFirst = requestMock.count;
  expect(fetchesAfterFirst).toBeGreaterThan(0);

  // A different user re-subscribes to the same feed URL.
  const cookie2 = await loginAs(await seedUser());
  const second = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie: cookie2 },
    payload: { url: feedUrl },
  });
  expect(second.statusCode).toBe(201);
  expect(requestMock.count).toBe(fetchesAfterFirst); // fast path: no new network fetch
});

test('POST /feeds/discover returns candidates and writes nothing', async () => {
  const home = 'https://blog.example/';
  responses.set(home, {
    headers: { 'content-type': 'text/html' },
    body: '<html><head><link rel="alternate" type="application/rss+xml" href="/rss.xml"></head></html>',
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds/discover',
    headers: { cookie },
    payload: { url: home },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().candidates).toHaveLength(1);

  const list = await app.inject({ method: 'GET', url: '/api/feeds', headers: { cookie } });
  expect(list.json().items).toHaveLength(0);
});

// SPEC-023: a social profile URL subscribes to its feed.
test('subscribe to a Bluesky profile URL stores its /rss feed', async () => {
  const profile = 'https://bsky.app/profile/somebody.bsky.social';
  responses.set(`${profile}/rss`, {
    headers: { 'content-type': 'application/rss+xml' },
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>@somebody.bsky.social - Somebody</title>' +
      `<link>${profile}</link><description>d</description>` +
      `<item><link>${profile}/post/3k1</link><guid>at://did:plc:x/app.bsky.feed.post/3k1</guid>` +
      '<description>Hello from Bluesky</description></item></channel></rss>',
  });
  responses.set(profile, { headers: { 'content-type': 'text/html' }, body: '<html></html>' });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: profile },
  });
  expect(res.statusCode).toBe(201);
  expect(res.json().feed).toMatchObject({
    feedUrl: `${profile}/rss`,
    title: '@somebody.bsky.social - Somebody',
  });

  const list = await app.inject({ method: 'GET', url: '/api/feeds', headers: { cookie } });
  expect(list.json().items).toHaveLength(1);
  expect(list.json().items[0].unreadCount).toBe(1);
});

test('POST /feeds/discover on a Mastodon profile offers <profile>.rss', async () => {
  responses.set('https://hachyderm.io/@someone.rss', {
    headers: { 'content-type': 'application/rss+xml' },
    body: RSS('Someone'),
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds/discover',
    headers: { cookie },
    payload: { url: 'https://hachyderm.io/@someone' },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().candidates).toEqual([
    { feedUrl: 'https://hachyderm.io/@someone.rss', title: 'Someone' },
  ]);
  expect(requestMock.count).toBe(1); // the probe only, never the profile page
});

// SPEC-025: the articles that come with a subscription pass the user's rules.
test("subscribing to a known feed runs the user's rules over its stored articles", async () => {
  const { db } = await import('../db/index.js');
  const { articleStates, filterRules } = await import('../db/schema.js');
  const { seedArticle, seedFeed } = await import('../../test/helpers.js');
  const feed = await seedFeed({ feedUrl: 'https://known.example/rss', title: 'Known' });
  const ad = await seedArticle(feed.id, { title: 'Sponsored: a thing' });
  await seedArticle(feed.id, { title: 'A real post' });
  const me = (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } })).json();
  await db
    .insert(filterRules)
    .values({ userId: me.id, field: 'title', phrase: 'sponsored', action: 'markRead' });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feed.feedUrl },
  });
  expect(res.statusCode).toBe(201);
  expect(requestMock.count).toBe(0); // the fast path: nothing fetched
  const states = await db.select().from(articleStates);
  expect(states).toEqual([
    expect.objectContaining({ articleId: ad.id, read: true, starred: false }),
  ]);
});

test('unsubscribe removes only the caller subscription', async () => {
  const feedUrl = 'https://site.example/rss.xml';
  responses.set(feedUrl, {
    headers: { 'content-type': 'application/rss+xml' },
    body: RSS('My Feed'),
  });
  responses.set('https://site.example', {
    headers: { 'content-type': 'text/html' },
    body: '<html></html>',
  });

  const sub = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feedUrl },
  });
  const subscriptionId = sub.json().subscription.id;

  const del = await app.inject({
    method: 'DELETE',
    url: `/api/feeds/${subscriptionId}`,
    headers: { cookie },
  });
  expect(del.statusCode).toBe(204);
  const list = await app.inject({ method: 'GET', url: '/api/feeds', headers: { cookie } });
  expect(list.json().items).toHaveLength(0);
});

test('blocks a new subscription over the per-user quota before fetching', async () => {
  env.MAX_SUBSCRIPTIONS_PER_USER = 2;
  const user = await seedUser();
  const cookie = await loginAs(user);
  const feedRows = await db
    .insert(feeds)
    .values(Array.from({ length: 2 }, (_, i) => ({ feedUrl: `https://quota-${i}.example/rss` })))
    .returning({ id: feeds.id });
  await db.insert(subscriptions).values(feedRows.map((f) => ({ userId: user.id, feedId: f.id })));
  requestMock.count = 0;

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: 'https://new.example/rss' },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'too_many_subscriptions' });
  expect(requestMock.count).toBe(0);
});

test('blocks creating a new feed over the per-user feed quota', async () => {
  env.MAX_FEEDS_PER_USER = 2;
  const user = await seedUser();
  const cookie = await loginAs(user);
  const owned = await db
    .insert(feeds)
    .values(
      Array.from({ length: 2 }, (_, i) => ({
        feedUrl: `https://owned-${i}.example/rss`,
        createdByUserId: user.id,
      })),
    )
    .returning({ id: feeds.id });
  await db.insert(subscriptions).values(owned.map((f) => ({ userId: user.id, feedId: f.id })));

  const feedUrl = 'https://new-owned.example/rss';
  responses.set(feedUrl, {
    headers: { 'content-type': 'application/rss+xml' },
    body: RSS('Blocked'),
  });
  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: feedUrl },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'too_many_feeds' });
  expect(await db.select().from(feeds).where(eq(feeds.feedUrl, feedUrl))).toHaveLength(0);
  expect(
    await db.select().from(subscriptions).where(eq(subscriptions.userId, user.id)),
  ).toHaveLength(2);

  // An existing feed (created by someone else) does not use the feed quota.
  const existing = await seedFeed({ feedUrl: 'https://existing-other.example/rss' });
  const ok = await app.inject({
    method: 'POST',
    url: '/api/feeds',
    headers: { cookie },
    payload: { url: existing.feedUrl },
  });
  expect(ok.statusCode).toBe(201);
});

const addFeed = (n: number) => {
  const url = `https://parallel-${n}.example/rss`;
  responses.set(url, { headers: { 'content-type': 'application/rss+xml' }, body: RSS(`P${n}`) });
  return app.inject({ method: 'POST', url: '/api/feeds', headers: { cookie }, payload: { url } });
};

test('unsubscribing gives a feed quota slot back', async () => {
  env.MAX_FEEDS_PER_USER = 1;
  const first = await addFeed(1);
  expect(first.statusCode).toBe(201);
  expect((await addFeed(2)).json()).toMatchObject({ error: 'too_many_feeds' });

  await app.inject({
    method: 'DELETE',
    url: `/api/feeds/${first.json().subscription.id}`,
    headers: { cookie },
  });
  expect((await addFeed(2)).statusCode).toBe(201);
});

test('caps total created feed rows per user even after unsubscribing', async () => {
  env.MAX_FEEDS_PER_USER = 1;
  env.MAX_CREATED_FEEDS_PER_USER = 2;
  const first = await addFeed(1);
  expect(first.statusCode).toBe(201);
  await app.inject({
    method: 'DELETE',
    url: `/api/feeds/${first.json().subscription.id}`,
    headers: { cookie },
  });

  const second = await addFeed(2);
  expect(second.statusCode).toBe(201);
  await app.inject({
    method: 'DELETE',
    url: `/api/feeds/${second.json().subscription.id}`,
    headers: { cookie },
  });

  const third = await addFeed(3);
  expect(third.statusCode).toBe(400);
  expect(third.json()).toMatchObject({
    error: 'too_many_feeds',
    message: expect.stringContaining('in total'),
  });
});

test.each([
  ['MAX_SUBSCRIPTIONS_PER_USER', 'too_many_subscriptions'],
  ['MAX_FEEDS_PER_USER', 'too_many_feeds'],
] as const)('parallel requests cannot go over %s', async (setting, code) => {
  env[setting] = 2;
  const results = await Promise.all([1, 2, 3, 4, 5, 6].map(addFeed));

  expect(results.filter((r) => r.statusCode === 201)).toHaveLength(2);
  const refused = results.filter((r) => r.statusCode !== 201);
  for (const r of refused) {
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: code, message: expect.any(String), statusCode: 400 });
  }
  // The refused requests leave no feed behind.
  expect(await db.select().from(subscriptions)).toHaveLength(2);
  expect(await db.select().from(feeds)).toHaveLength(2);
});

test('blocks restoring a subscription over the per-user quota', async () => {
  env.MAX_SUBSCRIPTIONS_PER_USER = 1;
  const user = await seedUser();
  const cookie = await loginAs(user);
  const followed = await seedFeed({ feedUrl: 'https://followed.example/rss' });
  await db.insert(subscriptions).values({ userId: user.id, feedId: followed.id });
  const other = await seedFeed({ feedUrl: 'https://other-restore.example/rss' });

  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds/restore',
    headers: { cookie },
    payload: {
      feedId: other.id,
      folderId: null,
      title: null,
      position: 0,
      viewMode: null,
      sortOrder: null,
      articleView: null,
      hideFromAll: false,
      inBlogroll: true,
      attention: 'normal',
    },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'too_many_subscriptions' });
});
