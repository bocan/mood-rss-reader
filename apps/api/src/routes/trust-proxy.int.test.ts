import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { env } from '../env.js';

const defaultTrustedProxies = env.TRUSTED_PROXIES;

let app: FastifyInstance;

beforeAll(async () => {
  env.TRUSTED_PROXIES = undefined;
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  env.TRUSTED_PROXIES = defaultTrustedProxies;
});

afterEach(() => {
  env.TRUSTED_PROXIES = defaultTrustedProxies;
});

test('direct clients cannot spoof their IP with X-Forwarded-For', async () => {
  let last = 0;
  for (let i = 0; i <= 300; i++) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/healthz',
      headers: { 'x-forwarded-for': `203.0.${Math.floor(i / 250)}.${i % 250}` },
      remoteAddress: '198.51.100.30',
    });
    last = res.statusCode;
  }
  expect(last).toBe(429);
});

test('a configured trusted proxy sets the client IP from X-Forwarded-For', async () => {
  env.TRUSTED_PROXIES = '198.51.100.40';
  const proxyApp = await buildApp();
  try {
    await proxyApp.ready();
    const throughProxy = (xff: string, address = '198.51.100.40') =>
      proxyApp.inject({
        method: 'GET',
        url: '/api/healthz',
        headers: { 'x-forwarded-for': xff },
        remoteAddress: address,
      });

    const first = await throughProxy('203.0.113.10');
    const second = await throughProxy('203.0.113.11');
    expect(first.headers['x-ratelimit-remaining']).toBe('299');
    expect(second.headers['x-ratelimit-remaining']).toBe('299');

    const directA = await throughProxy('203.0.113.12', '198.51.100.41');
    const directB = await throughProxy('203.0.113.13', '198.51.100.41');
    expect(directA.headers['x-ratelimit-remaining']).toBe('299');
    expect(directB.headers['x-ratelimit-remaining']).toBe('298');
  } finally {
    await proxyApp.close();
  }
});
