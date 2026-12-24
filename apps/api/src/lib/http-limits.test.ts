import { Readable } from 'node:stream';
import { beforeEach, describe, expect, test, vi } from 'vitest';

type Handler = (opts: { signal?: AbortSignal; [key: string]: unknown }) => Promise<{
  statusCode: number;
  headers: Record<string, string | string[]>;
  body: Readable;
}>;

const handlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock('node:dns', () => ({
  lookup: (_hostname: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options.all) cb(null, [{ address: '93.184.216.34', family: 4 }]);
    else cb(null, '93.184.216.34', 4);
  },
}));

vi.mock('undici', () => ({
  request: vi.fn((url: string, opts: { signal?: AbortSignal }) => {
    const handler = handlers.get(url);
    if (!handler) return Promise.reject(new Error(`no handler for ${url}`));
    return handler(opts);
  }),
  buildConnector: () => () => {},
  Agent: class {
    compose() {
      return this;
    }
  },
  interceptors: { redirect: () => ({}) },
}));

const { FetchDeadlineError, ResponseTooLargeError, publicFetchHeaders, publicFetchText } =
  await import('./http-dispatcher.js');

const URL = 'https://site.example/feed';

beforeEach(() => handlers.clear());

describe('publicFetchText response size cap', () => {
  test('rejects a body that exceeds maxBytes and stops reading', async () => {
    let yielded = 0;
    const stream = Readable.from(
      (async function* () {
        for (let i = 0; i < 10; i++) {
          yielded++;
          yield Buffer.alloc(4, 97);
        }
      })(),
    );
    handlers.set(URL, async () => ({ statusCode: 200, headers: {}, body: stream }));

    await expect(publicFetchText(URL, { deadlineMs: 1000, maxBytes: 10 })).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
    expect(stream.destroyed).toBe(true);
    expect(yielded).toBeLessThan(10);
  });

  test('rejects early on a content-length over the limit without reading', async () => {
    let read = false;
    const stream = new Readable({
      read() {
        read = true;
        this.push('hello');
        this.push(null);
      },
    });
    handlers.set(URL, async () => ({
      statusCode: 200,
      headers: { 'content-length': '100' },
      body: stream,
    }));

    await expect(publicFetchText(URL, { deadlineMs: 1000, maxBytes: 10 })).rejects.toBeInstanceOf(
      ResponseTooLargeError,
    );
    expect(stream.destroyed).toBe(true);
    expect(read).toBe(false);
  });

  test('with overflow truncate, returns the first maxBytes and stops reading', async () => {
    let yielded = 0;
    const stream = Readable.from(
      (async function* () {
        for (let i = 0; i < 10; i++) {
          yielded++;
          yield Buffer.from('abcd');
        }
      })(),
    );
    handlers.set(URL, async () => ({
      statusCode: 200,
      headers: { 'content-length': '40' },
      body: stream,
    }));

    await expect(
      publicFetchText(URL, { deadlineMs: 1000, maxBytes: 10, overflow: 'truncate' }),
    ).resolves.toMatchObject({ statusCode: 200, body: 'abcdabcdab' });
    expect(stream.destroyed).toBe(true);
    expect(yielded).toBeLessThan(10);
  });

  test('returns a body within the limit', async () => {
    handlers.set(URL, async () => ({
      statusCode: 200,
      headers: {},
      body: Readable.from([Buffer.from('hello '), Buffer.from('world')]),
    }));
    await expect(publicFetchText(URL, { deadlineMs: 1000, maxBytes: 100 })).resolves.toMatchObject({
      statusCode: 200,
      body: 'hello world',
    });
  });
});

describe('publicFetch deadlines', () => {
  test('aborts while waiting for response headers', async () => {
    handlers.set(
      URL,
      (opts) =>
        new Promise((_resolve, reject) => {
          opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        }),
    );
    const started = Date.now();
    await expect(publicFetchText(URL, { deadlineMs: 40, maxBytes: 100 })).rejects.toBeInstanceOf(
      FetchDeadlineError,
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('aborts a trickling body at the total deadline even when bodyTimeout is larger', async () => {
    let timer: NodeJS.Timeout | undefined;
    const stream = new Readable({
      read() {
        timer = setTimeout(() => this.push('x'), 10);
      },
      destroy(err, cb) {
        if (timer) clearTimeout(timer);
        cb(err);
      },
    });
    handlers.set(URL, async (opts) => {
      opts.signal?.addEventListener('abort', () => stream.destroy(), { once: true });
      return { statusCode: 200, headers: {}, body: stream };
    });
    const started = Date.now();
    await expect(
      publicFetchText(URL, {
        deadlineMs: 60,
        headersTimeout: 5000,
        bodyTimeout: 5000,
        maxBytes: 1024,
      }),
    ).rejects.toBeInstanceOf(FetchDeadlineError);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('publicFetchHeaders destroys the body without reading it', async () => {
    let read = false;
    const stream = new Readable({
      read() {
        read = true;
        this.push('hello');
        this.push(null);
      },
    });
    handlers.set(URL, async () => ({
      statusCode: 200,
      headers: { 'x-frame-options': 'DENY' },
      body: stream,
    }));
    await expect(publicFetchHeaders(URL, { deadlineMs: 1000 })).resolves.toMatchObject({
      statusCode: 200,
      headers: { 'x-frame-options': 'DENY' },
    });
    expect(stream.destroyed).toBe(true);
    expect(read).toBe(false);
  });
});
