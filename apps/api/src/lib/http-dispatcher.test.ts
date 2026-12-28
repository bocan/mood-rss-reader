import { createServer, type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent, interceptors, request } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  AGENT_OPTIONS,
  CONNECT_ATTEMPT_TIMEOUT_MS,
  createGuardedConnector,
  dispatcher,
  finalResponseUrl,
  publicRequest,
} from './http-dispatcher.js';
import { SsrfBlockedError } from './public-fetch.js';

// A local server: /old redirects to /new, /to-private redirects to another
// loopback literal, and /new answers with a fixed body.
let server: Server;
let origin: string;
let hits = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    hits++;
    if (req.url === '/old') {
      res.writeHead(301, { location: '/new' }).end();
      return;
    }
    if (req.url === '/to-private') {
      res
        .writeHead(301, {
          location: `http://127.0.0.2:${(server.address() as AddressInfo).port}/new`,
        })
        .end();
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
    // Allow only this loopback address so the local check can connect while
    // still using the production guarded connector and its options.
    const probe = new Agent({ connect: createGuardedConnector((a) => a === '127.0.0.1') }).compose(
      interceptors.redirect({ maxRedirections: 5 }),
    );
    try {
      const res = await request(`${origin}/new`, { dispatcher: probe, reset: true });
      await res.body.text();

      expect(connect).toHaveBeenCalledWith(
        expect.objectContaining({
          autoSelectFamily: true,
          autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
        }),
      );
    } finally {
      await probe.close();
    }
  });
});

describe('redirects', () => {
  test('follows a redirect to the final page when the connector allows the host', async () => {
    const probe = new Agent({ connect: createGuardedConnector((a) => a === '127.0.0.1') }).compose(
      interceptors.redirect({ maxRedirections: 5 }),
    );
    try {
      const res = await request(`${origin}/old`, { dispatcher: probe });
      expect(res.statusCode).toBe(200);
      expect(await res.body.text()).toBe('ok /new');
      expect(finalResponseUrl(`${origin}/old`, res)).toBe(`${origin}/new`);
    } finally {
      await probe.close();
    }
  });

  test('blocks a redirect hop to a private IP literal', async () => {
    const connector = createGuardedConnector((address) => address === '127.0.0.1');
    const probe = new Agent({ connect: connector }).compose(
      interceptors.redirect({ maxRedirections: 5 }),
    );
    try {
      await expect(request(`${origin}/to-private`, { dispatcher: probe })).rejects.toThrow(
        SsrfBlockedError,
      );
    } finally {
      await probe.close();
    }
  });
});

describe('finalResponseUrl', () => {
  test('uses the last URL in redirect history', () => {
    expect(
      finalResponseUrl('https://old.example/a', {
        context: {
          history: [new URL('https://old.example/a'), new URL('https://new.example/b')],
        },
      }),
    ).toBe('https://new.example/b');
  });

  test('falls back to the requested URL without redirect history', () => {
    expect(finalResponseUrl('https://old.example/a', {})).toBe('https://old.example/a');
    expect(finalResponseUrl('https://old.example/a', { context: { history: [] } })).toBe(
      'https://old.example/a',
    );
  });
});

describe('SSRF guard', () => {
  test('the shared dispatcher rejects a loopback literal before connecting', async () => {
    const connect = vi.spyOn(net, 'connect');
    await expect(request(`${origin}/new`, { dispatcher, reset: true })).rejects.toThrow(
      SsrfBlockedError,
    );
    expect(connect).not.toHaveBeenCalled();
  });

  test('publicRequest rejects a private URL before touching the server', async () => {
    const before = hits;
    await expect(publicRequest(`${origin}/new`)).rejects.toThrow(SsrfBlockedError);
    expect(hits).toBe(before);
  });
});
