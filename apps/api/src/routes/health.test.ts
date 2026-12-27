import { afterAll, beforeAll, expect, test } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../app.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

function parseCsp(header: string | string[] | undefined): Map<string, string> {
  const value = Array.isArray(header) ? header.join(';') : (header ?? '');
  return new Map(
    value
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...sources] = part.split(/\s+/);
        return [name!, sources.join(' ')];
      }),
  );
}

test('GET /api/healthz reports ok', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/healthz' });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toEqual({ status: 'ok' });
});

test('API responses carry no-store so browser caches keep no private data', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/healthz' });
  expect(res.headers['cache-control']).toBe('no-store');
});

test('responses include an enforcing Content Security Policy', async () => {
  for (const url of ['/api/healthz', '/']) {
    const res = await app.inject({ method: 'GET', url });
    const directives = parseCsp(res.headers['content-security-policy']);
    expect(directives.get('default-src')).toBe("'self'");
    expect(directives.get('script-src')).toBe("'self'");
    expect(directives.get('style-src')).toBe("'self' 'unsafe-inline'");
    expect(directives.get('object-src')).toBe("'none'");
    expect(directives.get('base-uri')).toBe("'none'");
    expect(directives.get('form-action')).toBe("'self'");
    expect(directives.get('frame-ancestors')).toBe("'self'");
    expect(directives.get('media-src')).toContain('https:');
    expect(directives.get('frame-src')).toContain('https:');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  }
});

test('unknown API route returns a structured 404', async () => {
  const res = await app.inject({ method: 'GET', url: '/api/nope' });
  expect(res.statusCode).toBe(404);
  expect(res.json()).toMatchObject({ statusCode: 404, error: 'NotFound' });
});
