import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';

// Control readability extraction and count its calls.
const extractMock = vi.hoisted(() => vi.fn<(url: string) => Promise<string | null>>());
vi.mock('../lib/readability.js', () => ({ extractReadableHtml: extractMock }));

const { buildApp } = await import('../app.js');
const { ARTICLE_FETCH_RATE_LIMITS } = await import('./articles.js');
const { loginAs, resetDb, seedArticle, seedFeed, seedSubscription, seedUser, seedArticleState } =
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
  extractMock.mockReset();
});

async function subscribedArticle(over: Record<string, unknown> = {}) {
  const user = await seedUser();
  const feed = await seedFeed({ title: 'Feed T' });
  await seedSubscription(user.id, feed.id);
  const article = await seedArticle(feed.id, {
    title: 'Title',
    url: 'https://site.example/post',
    contentHtml: '<p>body</p>',
    ...over,
  });
  return { user, feed, article, cookie: await loginAs(user) };
}

test('detail returns the full shape with feed context and default state', async () => {
  const { article, feed, cookie } = await subscribedArticle();
  const res = await app.inject({
    method: 'GET',
    url: `/api/articles/${article.id}`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json();
  expect(body.id).toBe(article.id);
  expect(body.feed.id).toBe(feed.id);
  expect(body.read).toBe(false);
  expect(body.starred).toBe(false);
});

test('detail reflects an existing state row', async () => {
  const { user, article, cookie } = await subscribedArticle();
  await seedArticleState(user.id, article.id, { read: true, starred: true });
  const res = await app.inject({
    method: 'GET',
    url: `/api/articles/${article.id}`,
    headers: { cookie },
  });
  expect(res.json()).toMatchObject({ read: true, starred: true });
});

test('random uuid and non-subscribed article both 404 identically', async () => {
  const { cookie } = await subscribedArticle();
  const random = await app.inject({
    method: 'GET',
    url: '/api/articles/00000000-0000-0000-0000-000000000000',
    headers: { cookie },
  });
  // An article in a feed this user does not follow.
  const otherFeed = await seedFeed();
  const otherArticle = await seedArticle(otherFeed.id, {});
  const foreign = await app.inject({
    method: 'GET',
    url: `/api/articles/${otherArticle.id}`,
    headers: { cookie },
  });

  expect(random.statusCode).toBe(404);
  expect(foreign.statusCode).toBe(404);
  expect(random.json()).toEqual(foreign.json());
});

test('malformed id returns 404, not 500', async () => {
  const { cookie } = await subscribedArticle();
  const res = await app.inject({
    method: 'GET',
    url: '/api/articles/not-a-uuid',
    headers: { cookie },
  });
  expect(res.statusCode).toBe(404);
});

test('POST readable extracts once, caches, and refresh re-extracts', async () => {
  const { article, cookie } = await subscribedArticle();
  extractMock.mockResolvedValue('<p>clean</p>');
  const post = (payload: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: `/api/articles/${article.id}/readable`,
      headers: { cookie },
      payload,
    });

  const first = await post();
  expect(first.statusCode).toBe(200);
  expect(first.json().readableHtml).toBe('<p>clean</p>');
  expect(extractMock).toHaveBeenCalledTimes(1);

  const saved = await app.inject({
    method: 'GET',
    url: `/api/articles/${article.id}/readable`,
    headers: { cookie },
  });
  expect(saved.json().readableHtml).toBe('<p>clean</p>');
  expect(extractMock).toHaveBeenCalledTimes(1); // GET reads the cache only

  await post();
  expect(extractMock).toHaveBeenCalledTimes(1); // cache hit, no re-extract

  await post({ refresh: true });
  expect(extractMock).toHaveBeenCalledTimes(2); // refresh forces it
});

test('GET readable does not fetch or write even with refresh in the query', async () => {
  const { article, cookie } = await subscribedArticle();
  extractMock.mockResolvedValue('<p>should not run</p>');

  const res = await app.inject({
    method: 'GET',
    url: `/api/articles/${article.id}/readable?refresh=true`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  expect(res.json().readableHtml).toBeNull();
  expect(res.json().readableFetchedAt).toBeNull();
  expect(extractMock).not.toHaveBeenCalled();
  expect((await snapshotOf(article.id)).readableFetchedAt).toBeNull();
});

test('failed extraction is a 200 with null html and stops retrying', async () => {
  const { article, cookie } = await subscribedArticle();
  extractMock.mockResolvedValue(null);
  const post = () =>
    app.inject({
      method: 'POST',
      url: `/api/articles/${article.id}/readable`,
      headers: { cookie },
      payload: {},
    });

  const res = await post();
  expect(res.statusCode).toBe(200);
  expect(res.json().readableHtml).toBeNull();
  expect(res.json().readableFetchedAt).toBeTruthy();

  await post();
  expect(extractMock).toHaveBeenCalledTimes(1); // failed attempt is cached; no auto-retry
});

test('readable with a null url stamps the attempt (200) without extracting', async () => {
  const { article, cookie } = await subscribedArticle({ url: null });
  const post = () =>
    app.inject({
      method: 'POST',
      url: `/api/articles/${article.id}/readable`,
      headers: { cookie },
      payload: {},
    });
  const res = await post();
  // Degrades gracefully: no extraction, but the attempt is stamped and cached so
  // the Simplified view shows the "could not extract" fallback instead of hanging.
  expect(res.statusCode).toBe(200);
  expect(res.json().readableHtml).toBeNull();
  expect(res.json().readableFetchedAt).toBeTruthy();
  expect(extractMock).not.toHaveBeenCalled();

  // Cached: a second call does not re-attempt.
  extractMock.mockClear();
  const again = await post();
  expect(again.statusCode).toBe(200);
  expect(extractMock).not.toHaveBeenCalled();
});

// SPEC-024: a star or a share takes the readable copy at once.
const snapshotOf = async (id: string) => {
  const { db } = await import('../db/index.js');
  const { articles } = await import('../db/schema.js');
  const { eq } = await import('drizzle-orm');
  return (await db.select().from(articles).where(eq(articles.id, id)))[0]!;
};
const patchState = (id: string, cookie: string, payload: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/api/articles/${id}/state`, headers: { cookie }, payload });

test('a star captures the snapshot once, in the background; a repeat star does not refetch', async () => {
  const { article, cookie } = await subscribedArticle();
  let release: (html: string) => void = () => {};
  extractMock.mockImplementation(() => new Promise((r) => (release = r)));

  // The reply comes while the extraction is still running.
  const res = await patchState(article.id, cookie, { starred: true });
  expect(res.statusCode).toBe(204);
  await vi.waitFor(() => expect(extractMock).toHaveBeenCalledTimes(1));
  expect((await snapshotOf(article.id)).readableFetchedAt).toBeNull();

  release('<p>kept safe</p>');
  await vi.waitFor(async () =>
    expect((await snapshotOf(article.id)).readableHtml).toBe('<p>kept safe</p>'),
  );

  await patchState(article.id, cookie, { starred: false });
  await patchState(article.id, cookie, { starred: true });
  await new Promise((r) => setTimeout(r, 50));
  expect(extractMock).toHaveBeenCalledTimes(1);
});

test('a share captures too; a read or an unstar does not', async () => {
  const { article, cookie } = await subscribedArticle();
  extractMock.mockResolvedValue('<p>shared copy</p>');

  await patchState(article.id, cookie, { read: true });
  await patchState(article.id, cookie, { starred: false });
  await new Promise((r) => setTimeout(r, 50));
  expect(extractMock).not.toHaveBeenCalled();

  await patchState(article.id, cookie, { shared: true });
  await vi.waitFor(async () =>
    expect((await snapshotOf(article.id)).readableHtml).toBe('<p>shared copy</p>'),
  );
});

test('a failed capture on star stamps the attempt, as the view does', async () => {
  const { article, cookie } = await subscribedArticle();
  extractMock.mockResolvedValue(null);
  await patchState(article.id, cookie, { starred: true });
  await vi.waitFor(async () =>
    expect((await snapshotOf(article.id)).readableFetchedAt).not.toBeNull(),
  );
  expect((await snapshotOf(article.id)).readableHtml).toBeNull();
});

test('PATCH state: a malformed or unknown id is a 404, not a 500', async () => {
  const { cookie } = await subscribedArticle();
  expect((await patchState('nope', cookie, { read: true })).statusCode).toBe(404);
  expect((await patchState(crypto.randomUUID(), cookie, { starred: true })).statusCode).toBe(404);
});

test('PATCH state cannot star an article of a feed the user does not follow', async () => {
  const { cookie } = await subscribedArticle();
  const otherFeed = await seedFeed();
  const other = await seedArticle(otherFeed.id, { url: 'https://x.example/p' });

  // Else the star would give access to the article, and fetch its page.
  expect((await patchState(other.id, cookie, { starred: true })).statusCode).toBe(404);
  const detail = await app.inject({
    method: 'GET',
    url: `/api/articles/${other.id}`,
    headers: { cookie },
  });
  expect(detail.statusCode).toBe(404);
  await new Promise((r) => setTimeout(r, 50));
  expect(extractMock).not.toHaveBeenCalled();
});

test('PATCH state still works on a starred article after an unsubscribe (#16)', async () => {
  const user = await seedUser();
  const feed = await seedFeed();
  const article = await seedArticle(feed.id, {});
  await seedArticleState(user.id, article.id, { starred: true }); // no subscription
  const cookie = await loginAs(user);

  expect((await patchState(article.id, cookie, { read: true })).statusCode).toBe(204);
  expect((await patchState(article.id, cookie, { starred: false })).statusCode).toBe(204);
});

test('readable refresh on a dead page keeps the stored copy', async () => {
  const { article, cookie } = await subscribedArticle({
    readableHtml: '<p>taken while alive</p>',
    readableFetchedAt: new Date('2026-01-01T00:00:00Z'),
  });
  extractMock.mockResolvedValue(null);
  const res = await app.inject({
    method: 'POST',
    url: `/api/articles/${article.id}/readable`,
    headers: { cookie },
    payload: { refresh: true },
  });
  expect(res.json().readableHtml).toBe('<p>taken while alive</p>');
  expect(extractMock).toHaveBeenCalledTimes(1);
});

test('POST /articles/:id/embeddable refuses a private article URL', async () => {
  const { article, cookie } = await subscribedArticle({
    url: 'http://127.0.0.1:18099/page.html',
  });
  const res = await app.inject({
    method: 'POST',
    url: `/api/articles/${article.id}/embeddable`,
    headers: { cookie },
    payload: {},
  });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ embeddable: false, reason: null });
});

test('POST /articles/:id/embeddable is rate limited per user', async () => {
  const { article, cookie } = await subscribedArticle({
    url: 'http://127.0.0.1:18099/page.html',
  });
  const max = ARTICLE_FETCH_RATE_LIMITS.embeddable.max;
  for (let i = 0; i < max; i++) {
    const res = await app.inject({
      method: 'POST',
      url: `/api/articles/${article.id}/embeddable`,
      headers: { cookie },
      payload: {},
    });
    expect(res.statusCode).toBe(200);
  }
  const blocked = await app.inject({
    method: 'POST',
    url: `/api/articles/${article.id}/embeddable`,
    headers: { cookie },
    payload: {},
  });
  expect(blocked.statusCode).toBe(429);
});

test('readable POST enforces subscription scope (404, no extract)', async () => {
  const { cookie } = await subscribedArticle();
  const otherFeed = await seedFeed();
  const otherArticle = await seedArticle(otherFeed.id, { url: 'https://x.example/p' });
  const res = await app.inject({
    method: 'POST',
    url: `/api/articles/${otherArticle.id}/readable`,
    headers: { cookie },
    payload: {},
  });
  expect(res.statusCode).toBe(404);
  expect(extractMock).not.toHaveBeenCalled();
});
