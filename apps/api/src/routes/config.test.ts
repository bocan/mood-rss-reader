import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';
import { env } from '../env.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

test('GET /api/config reports the configured OPML limit', async () => {
  const original = env.OPML_MAX_BYTES;
  try {
    env.OPML_MAX_BYTES = 2 * 1024 * 1024;
    const res = await app.inject({ method: 'GET', url: '/api/config' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ opmlMaxBytes: 2 * 1024 * 1024 });
    expect(res.headers['cache-control']).toBe('no-store');
  } finally {
    env.OPML_MAX_BYTES = original;
  }
});
