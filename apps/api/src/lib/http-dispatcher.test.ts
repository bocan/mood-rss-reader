import { createServer, type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { request } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { AGENT_OPTIONS, CONNECT_ATTEMPT_TIMEOUT_MS, dispatcher } from './http-dispatcher.js';

// A local server: /old redirects to /new, every other path answers 'ok <path>'.
let server: Server;
let origin: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url === '/old') {
      res.writeHead(301, { location: '/new' }).end();
      return;
    }
    if (req.url !== '/new') {
      res.writeHead(404).end();
      return;
    }
    res.end('ok /new');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('connect attempt timeout', () => {
  test('lets a resent SYN (about 1 s) through, and stays below the 10 s connect timeout', () => {
    expect(CONNECT_ATTEMPT_TIMEOUT_MS).toBeGreaterThan(1_000);
    expect(CONNECT_ATTEMPT_TIMEOUT_MS).toBeLessThan(10_000);
  });

  test('sets autoSelectFamily, because undici drops the attempt timeout without it', () => {
    expect(AGENT_OPTIONS).toEqual({
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
    });
  });

  test('undici passes the options to the socket connect', async () => {
    const connect = vi.spyOn(net, 'connect');
    // This is the file's first request, so the pool has no socket to reuse and
    // undici must connect. reset closes the socket afterwards.
    const res = await request(`${origin}/spy`, { dispatcher, reset: true });
    await res.body.text();

    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
      }),
    );
  });
});

describe('redirects', () => {
  test('follows a redirect to the final page', async () => {
    const res = await request(`${origin}/old`, { dispatcher });
    expect(res.statusCode).toBe(200);
    expect(await res.body.text()).toBe('ok /new');
  });
});
