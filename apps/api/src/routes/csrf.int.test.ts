import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { env } from '../env.js';
import {
  loginAs,
  resetDb,
  seedArticle,
  seedFeed,
  seedSubscription,
  seedUser,
} from '../../test/helpers.js';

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
});

test('state-changing API requests with an untrusted Origin are rejected', async () => {
  const user = await seedUser();
  const feed = await seedFeed();
  await seedSubscription(user.id, feed.id);
  const article = await seedArticle(feed.id, { url: 'https://site.example/p' });
  const cookie = await loginAs(user);
  const cases: {
    method: 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    url: string;
    payload?: Record<string, unknown>;
  }[] = [
    { method: 'POST', url: '/api/auth/login', payload: { identifier: 'x', password: 'y' } },
    { method: 'POST', url: '/api/feeds/discover', payload: { url: 'https://site.example' } },
    { method: 'PATCH', url: `/api/articles/${article.id}/state`, payload: { read: true } },
    { method: 'PATCH', url: '/api/auth/me', payload: { displayName: 'X' } },
    { method: 'PUT', url: '/api/profile', payload: { bio: 'x' } },
    { method: 'DELETE', url: `/api/feeds/${crypto.randomUUID()}` },
  ];

  for (const { method, url, payload } of cases) {
    const res = await app.inject({
      method,
      url,
      headers: { cookie, origin: 'https://evil.example' },
      ...(payload !== undefined ? { payload } : {}),
    });
    expect(res.statusCode, `${method} ${url}`).toBe(403);
    expect(res.json().message).toBe('Invalid request origin');
  }
});

test('same-origin requests with the app Origin are allowed', async () => {
  const user = await seedUser();
  const cookie = await loginAs(user);
  const res = await app.inject({
    method: 'POST',
    url: '/api/feeds/refresh',
    headers: { cookie, origin: new URL(env.APP_ORIGIN).origin },
  });
  expect(res.statusCode).toBe(200);
});

test('CORS and CSRF use the same normalized APP_ORIGIN', async () => {
  const oldOrigin = env.APP_ORIGIN;
  env.APP_ORIGIN = 'https://app.example/some/path/';
  const normalizedApp = await buildApp();
  try {
    await normalizedApp.ready();
    const preflight = await normalizedApp.inject({
      method: 'OPTIONS',
      url: '/api/feeds/refresh',
      headers: {
        origin: 'https://app.example',
        'access-control-request-method': 'POST',
      },
    });
    expect(preflight.headers['access-control-allow-origin']).toBe('https://app.example');

    const user = await seedUser();
    const cookie = await loginAs(user);
    const res = await normalizedApp.inject({
      method: 'POST',
      url: '/api/feeds/refresh',
      headers: { cookie, origin: 'https://app.example' },
    });
    expect(res.statusCode).toBe(200);
  } finally {
    await normalizedApp.close();
    env.APP_ORIGIN = oldOrigin;
  }
});

test('an untrusted Referer is rejected when Origin is absent', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/logout',
    headers: { referer: 'https://evil.example/page' },
  });
  expect(res.statusCode).toBe(403);
});

test('cross-site Fetch Metadata is rejected when Origin and Referer are absent', async () => {
  for (const site of ['cross-site', 'same-site']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { 'sec-fetch-site': site },
    });
    expect(res.statusCode).toBe(403);
  }
});

test('WebSub callback POST is exempt from the app Origin check', async () => {
  const res = await app.inject({
    method: 'POST',
    url: '/api/websub/callback/bad',
    headers: { origin: 'https://hub.example', 'content-type': 'application/rss+xml' },
    payload: 'x',
  });
  expect(res.statusCode).toBe(410);
});
