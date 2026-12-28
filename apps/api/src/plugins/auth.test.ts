import cookie from '@fastify/cookie';
import Fastify from 'fastify';
import { beforeEach, expect, test, vi } from 'vitest';
import type { PublicUser } from '@rss/shared';

const resolveSession = vi.hoisted(() => vi.fn());
vi.mock('../lib/session.js', () => ({
  SESSION_COOKIE: 'rss_session',
  resolveSession,
}));

const { registerAuth } = await import('./auth.js');

const user: PublicUser = {
  id: '00000000-0000-4000-8000-000000000001',
  email: 'u@example.com',
  username: 'u',
  displayName: 'User',
  role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
};

async function makeApp() {
  const app = Fastify();
  await app.register(cookie);
  registerAuth(app);
  app.get('/api/me', async (request) => ({ user: request.user }));
  app.get('/u/:slug', async () => ({ ok: true }));
  app.get('/u/:slug/feed.xml', async () => ({ ok: true }));
  app.get('/assets/app.js', async () => ({ ok: true }));
  app.get('/index.html', async () => ({ ok: true }));
  await app.ready();
  return app;
}

beforeEach(() => {
  resolveSession.mockReset();
  resolveSession.mockResolvedValue(user);
});

test('resolves sessions only for API routes', async () => {
  const app = await makeApp();
  try {
    for (const url of ['/u/chris', '/u/chris/feed.xml', '/assets/app.js', '/index.html']) {
      const res = await app.inject({
        method: 'GET',
        url,
        headers: { cookie: 'rss_session=token' },
      });
      expect(res.statusCode, url).toBe(200);
      expect(resolveSession, url).not.toHaveBeenCalled();
    }

    const res = await app.inject({
      method: 'GET',
      url: '/api/me',
      headers: { cookie: 'rss_session=token' },
    });
    expect(resolveSession).toHaveBeenCalledWith('token');
    expect(res.json()).toEqual({ user });
  } finally {
    await app.close();
  }
});
