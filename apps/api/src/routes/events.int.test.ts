import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';

const { buildApp } = await import('../app.js');
const { storeNewArticles } = await import('../lib/feed-fetch.js');
const { deliverFeedEvent, feedEventHub, MAX_FEED_EVENT_CONNECTIONS_PER_USER } =
  await import('../lib/feed-events.js');
const { loginAs, resetDb, seedFeed, seedSubscription, seedUser } =
  await import('../../test/helpers.js');

let app: FastifyInstance;
let address: string;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
  address = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  await app.close();
});
beforeEach(async () => {
  await resetDb();
});
afterEach(() => {
  feedEventHub.closeAll();
});

async function openStream(cookie: string) {
  const controller = new AbortController();
  const res = await fetch(`${address}/api/events`, {
    headers: { cookie },
    signal: controller.signal,
  });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';

  async function readUntil(needle: string, timeoutMs = 5_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (!text.includes(needle)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`timed out waiting for ${needle}: ${text}`);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out waiting for ${needle}`)), remaining);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      if (chunk.done) throw new Error(`stream ended waiting for ${needle}: ${text}`);
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text;
  }

  async function close() {
    controller.abort();
    await reader.cancel().catch(() => {});
  }

  return { res, readUntil, close };
}

test('GET /api/events requires a session', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/events' });
  expect(res.statusCode).toBe(401);
});

test('a stored article is streamed to a subscribed user over SSE', async () => {
  const user = await seedUser();
  const feed = await seedFeed();
  await seedSubscription(user.id, feed.id);
  const cookie = await loginAs(user);

  const stream = await openStream(cookie);
  expect(stream.res.status).toBe(200);
  expect(stream.res.headers.get('content-type')).toContain('text/event-stream');
  await stream.readUntil(': connected');

  await storeNewArticles(feed.id, [
    { feedId: feed.id, guid: 'g1', title: 'First', url: 'https://example.com/1' },
    { feedId: feed.id, guid: 'g2', title: 'Second', url: 'https://example.com/2' },
  ]);

  const text = await stream.readUntil('"count":2');
  expect(text).toContain('event: articles');
  expect(text).toContain(`"feedId":"${feed.id}"`);
  await stream.close();
});

test('feed events reach subscribed connections only', async () => {
  const subscriber = await seedUser();
  const outsider = await seedUser();
  const feed = await seedFeed();
  await seedSubscription(subscriber.id, feed.id);
  const sentToSubscriber: string[] = [];
  const sentToOutsider: string[] = [];
  feedEventHub.add({
    userId: subscriber.id,
    send: (event) => sentToSubscriber.push(event.feedId),
    close: () => {},
  });
  feedEventHub.add({
    userId: outsider.id,
    send: (event) => sentToOutsider.push(event.feedId),
    close: () => {},
  });

  await deliverFeedEvent(
    JSON.stringify({ feedId: feed.id, count: 1, at: new Date().toISOString() }),
  );

  expect(sentToSubscriber).toEqual([feed.id]);
  expect(sentToOutsider).toEqual([]);
});

test('GET /api/events returns 429 at the per-user connection limit', async () => {
  const user = await seedUser();
  const cookie = await loginAs(user);
  for (let i = 0; i < MAX_FEED_EVENT_CONNECTIONS_PER_USER; i++) {
    feedEventHub.add({ userId: user.id, send: () => {}, close: () => {} });
  }
  const res = await app.inject({
    method: 'GET',
    url: '/api/events',
    headers: { cookie },
  });
  expect(res.statusCode).toBe(429);
  expect(res.json().error).toBe('too_many_event_streams');
});
