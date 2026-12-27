import { eq } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';

// Keep fetches off the network: each test sets the status the feed URL returns.
const responses = vi.hoisted(
  () => new Map<string, { statusCode: number; headers?: Record<string, string>; body?: string }>(),
);
vi.mock('node:dns', () => ({
  lookup: (_hostname: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options.all) cb(null, [{ address: '93.184.216.34', family: 4 }]);
    else cb(null, '93.184.216.34', 4);
  },
}));

vi.mock('undici', () => ({
  request: vi.fn(async (url: string) => {
    const r = responses.get(url);
    if (!r) throw new Error('getaddrinfo EAI_AGAIN example');
    return {
      statusCode: r.statusCode,
      headers: r.headers ?? {},
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(r.body ?? '', 'utf8');
        },
        destroy() {},
        text: async () => r.body ?? '',
      },
    };
  }),
  // Stubs so the module-level composed dispatcher constructs without a network.
  buildConnector: () => () => {},
  Agent: class {
    compose() {
      return this;
    }
  },
  interceptors: { redirect: () => ({}) },
}));

const { FEED_FETCH_LIMITS, fetchAndStoreFeed, storeNewArticles } = await import('./feed-fetch.js');
const { db } = await import('../db/index.js');
const { articles, feeds } = await import('../db/schema.js');
const { loginAs, resetDb, seedArticle, seedFeed, seedSubscription, seedUser } =
  await import('../../test/helpers.js');
const { buildApp } = await import('../app.js');

beforeEach(async () => {
  await resetDb();
  responses.clear();
});

const reload = async (id: string) => (await db.select().from(feeds).where(eq(feeds.id, id)))[0]!;

test('concurrent fetches of one feed share one outbound request', async () => {
  const feed = await seedFeed({ faviconUrl: 'https://x.example/favicon.ico' });
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Once</title>' +
      '<item><title>One</title><guid>g1</guid></item></channel></rss>',
  });
  const { request } = await import('undici');
  const before = vi.mocked(request).mock.calls.length;

  await Promise.all([fetchAndStoreFeed(feed), fetchAndStoreFeed(feed)]);

  expect(vi.mocked(request).mock.calls.length - before).toBe(1);
  expect(await db.select().from(articles).where(eq(articles.feedId, feed.id))).toHaveLength(1);
});

test('a feed with duplicate guids stores one row and records no error', async () => {
  const feed = await seedFeed({ faviconUrl: 'https://x.example/favicon.ico' });
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Dupes</title>' +
      '<item><title>First</title><guid>dup</guid></item>' +
      '<item><title>Second</title><guid>dup</guid></item>' +
      '<item><title>Other</title><guid>other</guid></item></channel></rss>',
  });

  await fetchAndStoreFeed(feed);

  const stored = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(stored).toHaveLength(2);
  expect(stored.map((a) => a.guid).sort()).toEqual(['dup', 'other']);
  expect(stored.find((a) => a.guid === 'dup')!.title).toBe('First');
  expect((await reload(feed.id)).lastError).toBeNull();
});

test('storeNewArticles deduplicates rows before the upsert batch', async () => {
  const feed = await seedFeed();
  await storeNewArticles(feed.id, [
    { feedId: feed.id, guid: 'same', title: 'First' },
    { feedId: feed.id, guid: 'same', title: 'Second' },
  ]);
  const stored = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(stored).toHaveLength(1);
  expect(stored[0]!.title).toBe('First');
});

test('a hub or topic change clears the WebSub credentials and lease', async () => {
  const oldTopic = 'https://blog.example/old-feed.xml';
  const feed = await seedFeed({
    feedUrl: 'https://blog.example/feed.xml',
    websubHubUrl: 'https://old-hub.example/',
    websubTopicUrl: oldTopic,
    websubSecret: 'old-secret',
    websubCallbackToken: 'old-token',
    websubState: 'active',
    websubLeaseExpiresAt: new Date(Date.now() + 86_400_000),
    faviconUrl: 'https://x.example/favicon.ico',
  });
  responses.set(feed.feedUrl, {
    statusCode: 200,
    headers: { link: '<https://new-hub.example/>; rel="hub"' },
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Moved</title>' +
      '<item><title>One</title><guid>g1</guid></item></channel></rss>',
  });

  await fetchAndStoreFeed(feed);

  expect(await reload(feed.id)).toMatchObject({
    websubHubUrl: 'https://new-hub.example/',
    websubTopicUrl: feed.feedUrl,
    websubSecret: null,
    websubCallbackToken: null,
    websubState: 'inactive',
    websubLeaseExpiresAt: null,
  });
});

test('removing the hub also clears the WebSub credentials', async () => {
  const feed = await seedFeed({
    websubHubUrl: 'https://old-hub.example/',
    websubTopicUrl: 'https://blog.example/feed.xml',
    websubSecret: 'old-secret',
    websubCallbackToken: 'old-token',
    websubState: 'active',
    websubLeaseExpiresAt: new Date(Date.now() + 86_400_000),
    faviconUrl: 'https://x.example/favicon.ico',
  });
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>No hub</title>' +
      '<item><title>One</title><guid>g1</guid></item></channel></rss>',
  });

  await fetchAndStoreFeed(feed);

  expect(await reload(feed.id)).toMatchObject({
    websubHubUrl: null,
    websubTopicUrl: null,
    websubSecret: null,
    websubCallbackToken: null,
    websubState: 'inactive',
    websubLeaseExpiresAt: null,
  });
});

test('records a fetch failure on the feed row', async () => {
  const feed = await seedFeed({ faviconUrl: 'https://x.example/favicon.ico' });

  await fetchAndStoreFeed(feed);

  const row = await reload(feed.id);
  expect(row.lastError).toContain('EAI_AGAIN');
  expect(row.failureCount).toBe(1);
});

test('a 304 after a transient failure clears the stale error', async () => {
  const feed = await seedFeed({
    etag: '"abc"',
    lastError: 'getaddrinfo EAI_AGAIN example',
    failureCount: 3,
  });
  responses.set(feed.feedUrl, { statusCode: 304 });

  await fetchAndStoreFeed(feed);

  const row = await reload(feed.id);
  expect(row.lastError).toBeNull();
  expect(row.failureCount).toBe(0);
  expect(row.lastFetchedAt).not.toBeNull();
  expect(row.lastSuccessAt).not.toBeNull();
  expect(row.retryAt).toBeNull();
});

// #29: transient failures retry within minutes.

const minutesUntil = (d: Date | null) => d && Math.round((d.getTime() - Date.now()) / 60_000);

test('a transient failure schedules a retry in 2 minutes, then 10, then none', async () => {
  const feed = await seedFeed();

  await fetchAndStoreFeed(feed); // DNS failure, the first in a row
  expect(minutesUntil((await reload(feed.id)).retryAt)).toBe(2);

  await fetchAndStoreFeed(await reload(feed.id));
  expect(minutesUntil((await reload(feed.id)).retryAt)).toBe(10);

  await fetchAndStoreFeed(await reload(feed.id));
  const row = await reload(feed.id);
  expect(row.retryAt).toBeNull(); // back to the normal interval
  expect(row.failureCount).toBe(3);
  expect(row.lastSuccessAt).toBeNull();
});

test('POST /feeds/:id/refresh fetches that one feed and returns its new state', async () => {
  const app = await buildApp();
  try {
    const user = await seedUser();
    const feed = await seedFeed({ lastError: 'getaddrinfo EAI_AGAIN example', failureCount: 2 });
    const sub = await seedSubscription(user.id, feed.id);
    const cookie = await loginAs(user);
    responses.set(feed.feedUrl, { statusCode: 304 });

    const res = await app.inject({
      method: 'POST',
      url: `/api/feeds/${sub.id}/refresh`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ subscriptionId: sub.id, lastError: null });
    expect(res.json().lastSuccessAt).not.toBeNull();

    // Another user's subscription is not found, and the feed is not fetched (#45).
    const { request } = await import('undici');
    const fetchesBefore = vi.mocked(request).mock.calls.length;
    const other = await loginAs(await seedUser());
    const denied = await app.inject({
      method: 'POST',
      url: `/api/feeds/${sub.id}/refresh`,
      headers: { cookie: other },
    });
    expect(denied.statusCode).toBe(404);
    expect(vi.mocked(request).mock.calls.length).toBe(fetchesBefore);
  } finally {
    await app.close();
  }
});

// #47: rows stored before an HTML summary became the body get it on the next
// fetch, while the entry is still in the feed. A stored body never changes.
// #317: the body fill also refreshes the fields derived from the body.
test('a later fetch fills a missing body from an HTML summary, and keeps a stored one', async () => {
  const feed = await seedFeed();
  const oldSummary = '<p>Old summary</p>';
  const empty = await seedArticle(feed.id, {
    guid: 'https://ex.com/1',
    summary: oldSummary,
    contentText: 'Old text',
  });
  const kept = await seedArticle(feed.id, {
    guid: 'https://ex.com/2',
    contentHtml: '<p>Stored</p>',
    summary: oldSummary,
    contentText: 'Stored text',
    sanitizerVersion: 1,
  });
  const entry = (id: string) =>
    `<entry><id>${id}</id><title>t</title><link href="${id}"/><updated>2026-01-01T00:00:00Z</updated>` +
    `<summary type="html">&lt;p&gt;Hello &lt;em&gt;world&lt;/em&gt;.&lt;/p&gt;` +
    `&lt;img src="https://cdn.example/card.jpg"&gt;</summary></entry>`;
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title>' +
      entry('https://ex.com/1') +
      entry('https://ex.com/2') +
      '</feed>',
  });

  await fetchAndStoreFeed(feed);

  const row = async (id: string) =>
    (await db.select().from(articles).where(eq(articles.id, id)))[0]!;
  const filled = await row(empty.id);
  expect(filled.contentHtml).toBe(
    '<p>Hello <em>world</em>.</p><img src="https://cdn.example/card.jpg" loading="lazy" decoding="async" />',
  );
  expect(filled.contentText).toBe('Hello world.');
  expect(filled.summary).toBe('Hello world.');
  expect(filled.imageUrl).toBe('https://cdn.example/card.jpg');
  expect(filled.sanitizedAt).not.toBeNull();
  expect(filled.sanitizerVersion).toBeGreaterThan(1);

  const unchanged = await row(kept.id);
  expect(unchanged.contentHtml).toBe('<p>Stored</p>');
  expect(unchanged.contentText).toBe('Stored text');
  expect(unchanged.summary).toBe(oldSummary);
  expect(unchanged.imageUrl).toBeNull();
  expect(unchanged.sanitizedAt).toBeNull();
  expect(unchanged.sanitizerVersion).toBe(1);
});

test('filling only an enclosure leaves stored body-derived fields alone', async () => {
  const feed = await seedFeed();
  const stored = await seedArticle(feed.id, {
    guid: 'g1',
    contentHtml: '<p>Stored</p>',
    contentText: 'Stored text',
    summary: 'Stored summary',
    sanitizerVersion: 1,
  });
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>x</title>' +
      '<item><title>t</title><guid>g1</guid>' +
      '<enclosure url="https://cdn.example/ep.mp3" type="audio/mpeg"/></item>' +
      '</channel></rss>',
  });

  await fetchAndStoreFeed(feed);

  const row = (await db.select().from(articles).where(eq(articles.id, stored.id)))[0]!;
  expect(row.enclosureUrl).toBe('https://cdn.example/ep.mp3');
  expect(row.enclosureType).toBe('audio/mpeg');
  expect(row.contentHtml).toBe('<p>Stored</p>');
  expect(row.contentText).toBe('Stored text');
  expect(row.summary).toBe('Stored summary');
  expect(row.sanitizerVersion).toBe(1);
  expect(row.sanitizedAt).toBeNull();
});

// #51: a fixed post URL (the entry id) is the same post, not a second one.
test('a post whose URL changed updates the stored article; a same-title post on another day is new', async () => {
  const feed = await seedFeed();
  const OLD = 'https://hamatti.org/posts/notes-ofmovie-theater/';
  const NEW = 'https://hamatti.org/posts/notes-of-movie-theater/';
  const stored = await seedArticle(feed.id, {
    guid: OLD,
    url: OLD,
    title: 'Notes of movie theater',
    publishedAt: new Date('2026-09-20T10:00:00Z'),
    contentText: 'I went to the movies.',
  });
  const entry = (id: string, date: string) =>
    `<entry><id>${id}</id><title>Notes of movie theater</title><link href="${id}"/>` +
    `<published>${date}</published><updated>${date}</updated>` +
    `<content type="html">&lt;p&gt;I went to the movies.&lt;/p&gt;</content></entry>`;
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>x</title>' +
      entry(NEW, '2026-09-20T10:00:00Z') +
      entry('https://hamatti.org/posts/notes-of-movie-theater-2/', '2026-09-27T10:00:00Z') +
      '</feed>',
  });

  await fetchAndStoreFeed(feed);

  const rows = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(rows).toHaveLength(2);
  const same = rows.find((r) => r.id === stored.id)!;
  expect(same.guid).toBe(NEW);
  expect(same.url).toBe(NEW);
  expect(rows.map((r) => r.guid)).toContain('https://hamatti.org/posts/notes-of-movie-theater-2/');
});

test('a lasting failure (404) gets no early retry', async () => {
  const feed = await seedFeed();
  responses.set(feed.feedUrl, { statusCode: 404 });

  await fetchAndStoreFeed(feed);

  const row = await reload(feed.id);
  expect(row.lastError).toBe('HTTP 404');
  expect(row.retryAt).toBeNull();
});

test('keeps feed links padded with newlines and spaces', async () => {
  const feed = await seedFeed();
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Pad</title>' +
      '<link>\n https://site.example/ \n</link>' +
      '<item><title>Post</title><guid>g1</guid><link>\n https://site.example/post \n</link></item>' +
      '</channel></rss>',
  });

  await fetchAndStoreFeed(feed);

  const row = await reload(feed.id);
  expect(row.lastError).toBeNull();
  expect(row.siteUrl).toBe('https://site.example/');
  const [article] = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(article).toBeDefined();
  expect(article!.url).toBe('https://site.example/post');
});

test('caps stored items per poll and inserts them in batches', async () => {
  const feed = await seedFeed();
  const item = (i: number) =>
    `<item><title>Item ${i}</title><link>https://site.example/${i}</link><guid>g${i}</guid></item>`;
  const items = Array.from({ length: FEED_FETCH_LIMITS.items + 250 }, (_, i) => item(i)).join('');
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Many</title>' +
      `<link>https://site.example</link>${items}</channel></rss>`,
  });

  await fetchAndStoreFeed(feed);

  const rows = await db
    .select({ id: articles.id })
    .from(articles)
    .where(eq(articles.feedId, feed.id));
  expect(rows).toHaveLength(FEED_FETCH_LIMITS.items);
});

test('finds the icon of a homepage that is over the size limit', async () => {
  const feed = await seedFeed();
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Big home</title>' +
      '<link>https://site.example/</link></channel></rss>',
  });
  responses.set('https://site.example/', {
    statusCode: 200,
    body:
      '<html><head><link rel="icon" href="/real-icon.png"></head><body>' +
      'x'.repeat(FEED_FETCH_LIMITS.faviconHtmlBytes),
  });

  await fetchAndStoreFeed(feed);

  expect((await reload(feed.id)).faviconUrl).toBe('https://site.example/real-icon.png');
});

test('does not save the ETag when the articles could not be stored', async () => {
  const feed = await seedFeed();
  responses.set(feed.feedUrl, {
    statusCode: 200,
    headers: { etag: '"v1"' },
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>T</title>' +
      '<link>https://site.example</link><item><title>One</title><guid>g1</guid></item></channel></rss>',
  });
  const failure = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('database gone'));

  await fetchAndStoreFeed(feed);
  failure.mockRestore();
  const failed = await reload(feed.id);
  expect(failed.lastError).toBe('database gone');
  expect(failed.etag).toBeNull(); // so the next poll asks for the full feed

  await fetchAndStoreFeed(failed);
  expect((await reload(feed.id)).etag).toBe('"v1"');
  expect(await db.select().from(articles).where(eq(articles.feedId, feed.id))).toHaveLength(1);
});

test('drops unsafe feed metadata and article URLs from a fetched feed', async () => {
  const feed = await seedFeed();
  responses.set(feed.feedUrl, {
    statusCode: 200,
    body:
      '<?xml version="1.0"?><rss version="2.0"><channel><title>Evil</title>' +
      '<link>javascript:alert(1)</link>' +
      '<item><title>Post</title><guid>g1</guid><link>JaVaScRiPt:alert(2)</link></item>' +
      '</channel></rss>',
  });

  await fetchAndStoreFeed(feed);

  const row = await reload(feed.id);
  expect(row.lastError).toBeNull();
  expect(row.siteUrl).toBeNull();
  const [article] = await db.select().from(articles).where(eq(articles.feedId, feed.id));
  expect(article).toBeDefined();
  expect(article!.url).toBeNull();
});
