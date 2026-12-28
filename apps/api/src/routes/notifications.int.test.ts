import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';

// The delivery transport is mocked at undici (the same seam as feed tests), so
// no test reaches the network. Webhook requests are recorded for assertions.
const mock = vi.hoisted(() => {
  const feedResponses = new Map<string, string>();
  const requests: {
    url: string;
    method: string;
    headers: Record<string, string> | undefined;
    body: string | undefined;
  }[] = [];
  const failHosts = new Set<string>();
  const statusByHost = new Map<string, number>();

  function emptyBody() {
    return {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('');
      },
      destroy() {},
    };
  }

  return { feedResponses, requests, failHosts, statusByHost, emptyBody };
});

vi.mock('node:dns', () => ({
  lookup: (
    _hostname: string,
    options: { all?: boolean },
    callback: (...args: unknown[]) => void,
  ) => {
    if (options.all) callback(null, [{ address: '93.184.216.34', family: 4 }]);
    else callback(null, '93.184.216.34', 4);
  },
}));

vi.mock('undici', () => ({
  request: vi.fn(async (url: string, options?: Record<string, unknown>) => {
    const method = String(options?.method ?? 'GET');
    const host = new URL(url).hostname.toLowerCase();
    const feedBody = mock.feedResponses.get(url);
    if (method === 'GET') {
      return {
        statusCode: 200,
        headers: {},
        body: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from(feedBody ?? '', 'utf8');
          },
          destroy() {},
        },
      };
    }
    mock.requests.push({
      url,
      method,
      headers: options?.headers as Record<string, string> | undefined,
      body: typeof options?.body === 'string' ? options.body : undefined,
    });
    if (mock.failHosts.has(host)) throw new Error('ECONNREFUSED');
    return {
      statusCode: mock.statusByHost.get(host) ?? 200,
      headers: {},
      body: mock.emptyBody(),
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
const { articles, articleStates, filterRules, notificationDeliveries, notificationSettings } =
  await import('../db/schema.js');
const { fetchAndStoreFeed } = await import('../lib/feed-fetch.js');
const { dispatchNewArticleNotifications } = await import('../lib/notifications.js');
const { loginAs, resetDb, seedFeed, seedNotificationSettings, seedSubscription, seedUser } =
  await import('../../test/helpers.js');

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
  mock.feedResponses.clear();
  mock.requests.length = 0;
  mock.failHosts.clear();
  mock.statusByHost.clear();
});

const RSS = (items: { guid: string; title: string }[]) =>
  '<?xml version="1.0"?><rss version="2.0"><channel>' +
  '<title>Feed</title><link>https://feed.example</link>' +
  items
    .map(
      (item) =>
        `<item><guid>${item.guid}</guid><title>${item.title}</title>` +
        `<link>https://feed.example/${item.guid}</link></item>`,
    )
    .join('') +
  '</channel></rss>';

const get = (cookie: string) =>
  app.inject({ method: 'GET', url: '/api/notifications', headers: { cookie } });
const put = (cookie: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PUT', url: '/api/notifications', headers: { cookie }, payload });
const testSend = (cookie: string) =>
  app.inject({ method: 'POST', url: '/api/notifications/test', headers: { cookie } });

async function setupUser(overrides: Parameters<typeof seedNotificationSettings>[1]) {
  const user = await seedUser();
  await seedNotificationSettings(user.id, overrides);
  return user;
}

test('GET /notifications returns defaults and requires a session', async () => {
  expect((await app.inject({ method: 'GET', url: '/api/notifications' })).statusCode).toBe(401);
  const cookie = await loginAs(await seedUser());
  const res = await get(cookie);
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    mode: 'off',
    targetUrl: null,
    quietHoursStart: null,
    quietHoursEnd: null,
    timezone: 'UTC',
  });
});

test('PUT /notifications saves, merges, and validates its fields', async () => {
  const cookie = await loginAs(await seedUser());
  const first = await put(cookie, {
    mode: 'must_read',
    targetUrl: ' https://hooks.example/notify ',
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
    timezone: 'Europe/Amsterdam',
  });
  expect(first.statusCode).toBe(200);
  expect(first.json()).toEqual({
    mode: 'must_read',
    targetUrl: 'https://hooks.example/notify',
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
    timezone: 'Europe/Amsterdam',
  });

  const merged = await put(cookie, { mode: 'all' });
  expect(merged.json()).toMatchObject({
    mode: 'all',
    targetUrl: 'https://hooks.example/notify',
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
  });

  expect((await put(cookie, { targetUrl: 'ftp://example.com/x' })).statusCode).toBe(400);
  expect((await put(cookie, { quietHoursStart: '25:00' })).statusCode).toBe(400);
  expect((await put(cookie, { timezone: 'Mars/Olympus_Mons' })).statusCode).toBe(400);

  const oneSided = await put(cookie, { quietHoursStart: '23:00', quietHoursEnd: null });
  expect(oneSided.statusCode).toBe(400);
  expect(oneSided.json().error).toBe('invalid_quiet_hours');

  const fresh = await loginAs(await seedUser());
  const noTarget = await put(fresh, { mode: 'all' });
  expect(noTarget.statusCode).toBe(400);
  expect(noTarget.json().error).toBe('missing_notification_target');
});

test('DELETE /notifications/target turns notifications off and clears the URL', async () => {
  const user = await setupUser({
    mode: 'all',
    targetUrl: 'https://hooks.example/notify',
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
  });
  const cookie = await loginAs(user);
  const res = await app.inject({
    method: 'DELETE',
    url: '/api/notifications/target',
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({
    mode: 'off',
    targetUrl: null,
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
    timezone: 'UTC',
  });
  const [row] = await db
    .select()
    .from(notificationSettings)
    .where(eq(notificationSettings.userId, user.id));
  expect(row!.mode).toBe('off');
  expect(row!.targetUrl).toBeNull();
});

test('POST /notifications/test sends a test payload, refuses missing/private targets, and reports failure', async () => {
  const user = await setupUser({ mode: 'off', targetUrl: 'https://hooks.example/test' });
  const cookie = await loginAs(user);
  const ok = await testSend(cookie);
  expect(ok.statusCode).toBe(200);
  expect(mock.requests).toHaveLength(1);
  expect(mock.requests[0]!.url).toBe('https://hooks.example/test');
  expect(mock.requests[0]!.method).toBe('POST');
  expect(JSON.parse(mock.requests[0]!.body!)).toEqual({
    event: 'test',
    message: 'Mood Reader test notification.',
  });

  await put(cookie, { targetUrl: 'https://fail.example/hook' });
  mock.failHosts.add('fail.example');
  const failed = await testSend(cookie);
  expect(failed.statusCode).toBe(502);
  expect(failed.json().error).toBe('notification_failed');

  await put(cookie, { targetUrl: 'http://127.0.0.1/hook' });
  const before = mock.requests.length;
  const blocked = await testSend(cookie);
  expect(blocked.statusCode).toBe(502);
  expect(mock.requests.length).toBe(before);

  const noTarget = await loginAs(await seedUser());
  expect((await testSend(noTarget)).statusCode).toBe(400);
});

test('a new article notifies an all-feeds subscriber once and dedupes by user/article', async () => {
  const feed = await seedFeed({ title: 'Feed' });
  const user = await setupUser({ mode: 'all', targetUrl: 'https://hooks.example/all' });
  await seedSubscription(user.id, feed.id);
  mock.feedResponses.set(feed.feedUrl, RSS([{ guid: 'n1', title: 'New One' }]));

  await fetchAndStoreFeed(feed);

  expect(mock.requests).toHaveLength(1);
  const request = mock.requests[0]!;
  expect(request.url).toBe('https://hooks.example/all');
  expect(request.method).toBe('POST');
  expect(request.headers?.['content-type']).toBe('application/json');
  const payload = JSON.parse(request.body!);
  const [article] = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(payload).toEqual({
    event: 'new_article',
    article: {
      id: article!.id,
      title: 'New One',
      url: 'https://feed.example/n1',
      publishedAt: null,
      feedId: feed.id,
      feedTitle: 'Feed',
    },
  });
  expect(
    await db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.userId, user.id)),
  ).toHaveLength(1);

  // Re-dispatching the same article is a no-op.
  expect(await dispatchNewArticleNotifications(feed.id, [article!])).toBe(0);
  expect(mock.requests).toHaveLength(1);

  // Re-polling the same feed does not notify again.
  await fetchAndStoreFeed(feed);
  expect(mock.requests).toHaveLength(1);
});

test('must_read mode notifies precious feeds only', async () => {
  const precious = await seedFeed({ title: 'Precious' });
  const normal = await seedFeed({ title: 'Normal' });
  const user = await setupUser({ mode: 'must_read', targetUrl: 'https://hooks.example/must' });
  await seedSubscription(user.id, precious.id, { attention: 'precious' });
  await seedSubscription(user.id, normal.id, { attention: 'normal' });
  mock.feedResponses.set(precious.feedUrl, RSS([{ guid: 'p1', title: 'Precious item' }]));
  mock.feedResponses.set(normal.feedUrl, RSS([{ guid: 'n1', title: 'Normal item' }]));

  await fetchAndStoreFeed(precious);
  await fetchAndStoreFeed(normal);

  expect(mock.requests).toHaveLength(1);
  expect(JSON.parse(mock.requests[0]!.body!).article.title).toBe('Precious item');
});

test('rules that mark an article read skip that user only', async () => {
  const feed = await seedFeed({ title: 'Rules' });
  const alice = await setupUser({ mode: 'all', targetUrl: 'https://hooks.example/alice' });
  const bob = await setupUser({ mode: 'all', targetUrl: 'https://hooks.example/bob' });
  await seedSubscription(alice.id, feed.id);
  await seedSubscription(bob.id, feed.id);
  await db.insert(filterRules).values({
    userId: alice.id,
    feedId: feed.id,
    field: 'title',
    phrase: 'sponsored',
    action: 'markRead',
  });
  mock.feedResponses.set(
    feed.feedUrl,
    RSS([
      { guid: 'ad', title: 'SPONSORED post' },
      { guid: 'good', title: 'Good post' },
    ]),
  );

  await fetchAndStoreFeed(feed);

  const aliceTitles = mock.requests
    .filter((r) => r.url.endsWith('/alice'))
    .map((r) => JSON.parse(r.body!).article.title);
  const bobTitles = mock.requests
    .filter((r) => r.url.endsWith('/bob'))
    .map((r) => JSON.parse(r.body!).article.title);
  expect(aliceTitles).toEqual(['Good post']);
  expect(bobTitles.sort()).toEqual(['Good post', 'SPONSORED post']);

  const [ad] = await db.select().from(articles).where(eq(articles.guid, 'ad'));
  const [state] = await db.select().from(articleStates).where(eq(articleStates.userId, alice.id));
  expect(ad).toBeTruthy();
  expect(state!.articleId).toBe(ad!.id);
  expect(state!.read).toBe(true);
});

test('quiet hours suppress delivery, then new articles notify outside the window', async () => {
  const utcClock = (offsetMinutes: number) => {
    const d = new Date(Date.now() + offsetMinutes * 60_000);
    return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  };
  const feed = await seedFeed({ title: 'Quiet' });
  const user = await setupUser({
    mode: 'all',
    targetUrl: 'https://hooks.example/quiet',
    quietHoursStart: utcClock(-120),
    quietHoursEnd: utcClock(120),
    timezone: 'UTC',
  });
  await seedSubscription(user.id, feed.id);
  mock.feedResponses.set(feed.feedUrl, RSS([{ guid: 'q1', title: 'During quiet' }]));

  await fetchAndStoreFeed(feed);
  expect(mock.requests).toHaveLength(0);

  // Shift the window away from now, then poll a second new article.
  await db
    .update(notificationSettings)
    .set({ quietHoursStart: utcClock(180), quietHoursEnd: utcClock(240) })
    .where(eq(notificationSettings.userId, user.id));
  mock.feedResponses.set(
    feed.feedUrl,
    RSS([
      { guid: 'q1', title: 'During quiet' },
      { guid: 'q2', title: 'Outside quiet' },
    ]),
  );
  await fetchAndStoreFeed(feed);
  expect(mock.requests).toHaveLength(1);
  expect(JSON.parse(mock.requests[0]!.body!).article.title).toBe('Outside quiet');
});

test('a failing target does not stop ingestion or another target', async () => {
  const feed = await seedFeed({ title: 'Fail' });
  const bad = await setupUser({ mode: 'all', targetUrl: 'https://bad.example/hook' });
  const good = await setupUser({ mode: 'all', targetUrl: 'https://good.example/hook' });
  await seedSubscription(bad.id, feed.id);
  await seedSubscription(good.id, feed.id);
  mock.failHosts.add('bad.example');
  mock.feedResponses.set(feed.feedUrl, RSS([{ guid: 'f1', title: 'Still stored' }]));

  await fetchAndStoreFeed(feed);

  expect(mock.requests).toHaveLength(2);
  expect(mock.requests.some((r) => r.url === 'https://good.example/hook')).toBe(true);
  const stored = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(stored.map((a) => a.title)).toEqual(['Still stored']);
});

test('notifications off or with no target send nothing', async () => {
  const feed = await seedFeed();
  const off = await setupUser({ mode: 'off', targetUrl: 'https://hooks.example/off' });
  const noTarget = await setupUser({ mode: 'all', targetUrl: null });
  await seedSubscription(off.id, feed.id);
  await seedSubscription(noTarget.id, feed.id);
  mock.feedResponses.set(feed.feedUrl, RSS([{ guid: 'x1', title: 'No notify' }]));

  await fetchAndStoreFeed(feed);
  expect(mock.requests).toHaveLength(0);
});

test('a signed WebSub push triggers a notification', async () => {
  const secret = 'test-secret';
  const token = '0123456789abcdef0123456789abcdef';
  const topic = 'https://blog.example/feed.xml';
  const feed = await seedFeed({
    feedUrl: topic,
    title: 'Pushed feed',
    websubHubUrl: 'https://hub.example/',
    websubTopicUrl: topic,
    websubSecret: secret,
    websubCallbackToken: token,
    websubState: 'active',
  });
  const user = await setupUser({ mode: 'all', targetUrl: 'https://hooks.example/websub' });
  await seedSubscription(user.id, feed.id);
  const body =
    '<?xml version="1.0"?><rss version="2.0"><channel><title>Pushed</title>' +
    '<link>https://blog.example</link><item><guid>w1</guid><title>Pushed post</title>' +
    '<link>https://blog.example/1</link></item></channel></rss>';
  const signature = `sha256=${createHmac('sha256', secret).update(Buffer.from(body, 'utf8')).digest('hex')}`;

  const res = await app.inject({
    method: 'POST',
    url: `/api/websub/callback/${token}`,
    headers: { 'content-type': 'application/rss+xml', 'x-hub-signature': signature },
    payload: body,
  });

  expect(res.statusCode).toBe(200);
  expect(mock.requests).toHaveLength(1);
  expect(mock.requests[0]!.url).toBe('https://hooks.example/websub');
  expect(JSON.parse(mock.requests[0]!.body!).article.title).toBe('Pushed post');
});
