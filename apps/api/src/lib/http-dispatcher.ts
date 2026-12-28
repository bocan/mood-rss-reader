import type { IncomingHttpHeaders } from 'node:http';
import { isIP } from 'node:net';
import { Agent, buildConnector, interceptors, request } from 'undici';
import {
  assertPublicUrl,
  createGuardedLookup,
  isPublicAddress,
  SsrfBlockedError,
} from './public-fetch.js';

/**
 * How long one connection attempt to one address may take before Node gives
 * it up and tries the host's next address (Happy Eyeballs). Node's default is
 * 250 ms, and Node closes the slow attempt instead of racing it.
 *
 * 250 ms is too short. A busy server often drops the first SYN (hnrss.org
 * does), and the kernel resends it after about 1 s. At 250 ms the good
 * address is given up before that resend, and the rest of the connect timeout
 * goes to the next address. When that address leads nowhere (a DNS64 address
 * with no NAT64 behind it), the fetch fails with "Connect Timeout Error".
 *
 * 2.5 s lets one resent SYN through and leaves most of undici's 10 s connect
 * timeout for the next address.
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2_500;

/** Exported so a test can check them. */
export const AGENT_OPTIONS = {
  // undici passes the attempt timeout to Node only when autoSelectFamily is a
  // boolean. Node already defaults it to true, but it must be set here.
  autoSelectFamily: true,
  autoSelectFamilyAttemptTimeout: CONNECT_ATTEMPT_TIMEOUT_MS,
} satisfies Agent.Options;

/** Default timeouts for publicRequest() calls that do not set their own. */
export const DEFAULT_HEADERS_TIMEOUT_MS = 10_000;
export const DEFAULT_BODY_TIMEOUT_MS = 20_000;

export class FetchDeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`Fetch timed out after ${deadlineMs}ms`);
    this.name = 'FetchDeadlineError';
  }
}

export class ResponseTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Response body exceeds the ${maxBytes} byte limit`);
    this.name = 'ResponseTooLargeError';
  }
}

export interface PublicFetchRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  headersTimeout?: number;
  bodyTimeout?: number;
  /** Total time for connecting, waiting for headers, and reading the body. */
  deadlineMs: number;
}

export interface PublicFetchTextOptions extends PublicFetchRequestOptions {
  /** Maximum response body bytes to buffer. */
  maxBytes: number;
  /**
   * What to do with a body over maxBytes. 'reject' (the default) fails the
   * fetch. 'truncate' keeps the first maxBytes and stops reading, for callers
   * that need only the start of a page (an icon link in its head).
   */
  overflow?: 'reject' | 'truncate';
}

export interface PublicFetchResponse {
  statusCode: number;
  headers: IncomingHttpHeaders;
  /** URL of the final response after following redirects. */
  finalUrl: string;
}

export interface PublicTextResponse extends PublicFetchResponse {
  body: string;
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * Connect via the normal undici connector, but first reject any address that
 * is not public. The check runs for IP literals here (Node skips DNS lookup
 * for those) and for hostnames in the lookup callback. Every redirect hop
 * goes through this connector, so it covers redirects and DNS rebinding too.
 */
export function createGuardedConnector(
  allows: (address: string) => boolean = isPublicAddress,
): ReturnType<typeof buildConnector> {
  const baseConnect = buildConnector({
    ...AGENT_OPTIONS,
    lookup: createGuardedLookup(allows),
  });

  return (opts, callback) => {
    const hostname = stripBrackets(opts.hostname);
    if (isIP(hostname) !== 0 && !allows(hostname)) {
      callback(new SsrfBlockedError(opts.hostname), null);
      return;
    }
    baseConnect(opts, callback);
  };
}

export const guardedConnect = createGuardedConnector();

/**
 * The dispatcher for every outbound fetch: feeds, homepages, articles and
 * WebSub hubs. undici's request() does not follow redirects on its own; the
 * redirect interceptor adds that. Feed, homepage and article URLs often
 * redirect, so following them is required.
 */
export const dispatcher = new Agent({ connect: guardedConnect }).compose(
  interceptors.redirect({ maxRedirections: 5 }),
);

/**
 * The low-level way outbound client code starts a request. It validates the
 * URL, applies default header and body timeouts, and uses the guarded
 * dispatcher. Untrusted response bodies must go through publicFetchText() or
 * publicFetchHeaders(); do not read them without a size limit.
 */
export async function publicRequest(
  url: string,
  opts: Omit<NonNullable<Parameters<typeof request>[1]>, 'dispatcher'> = {},
) {
  await assertPublicUrl(url);
  return request(url, {
    ...opts,
    headersTimeout: opts.headersTimeout ?? DEFAULT_HEADERS_TIMEOUT_MS,
    bodyTimeout: opts.bodyTimeout ?? DEFAULT_BODY_TIMEOUT_MS,
    dispatcher,
  });
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The final URL after redirects. The redirect interceptor records each hop in
 * `context.history`; the last entry is the URL that supplied the response.
 */
export function finalResponseUrl(requestedUrl: string, response: { context?: unknown }): string {
  const history = (response.context as { history?: unknown } | undefined)?.history;
  if (!Array.isArray(history)) return requestedUrl;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    const candidate = entry instanceof URL ? entry.href : typeof entry === 'string' ? entry : null;
    if (!candidate) continue;
    try {
      return new URL(candidate).href;
    } catch {
      // Ignore malformed history entries and keep looking back.
    }
  }
  return requestedUrl;
}

/**
 * Run one operation under a wall-clock deadline. undici's bodyTimeout only
 * limits the gap between body chunks, so a server that trickles bytes can hold
 * a request open forever without this. Aborting the signal cancels the request
 * and destroys the response stream.
 */
async function withDeadline<T>(
  deadlineMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, deadlineMs);
  timer.unref();
  try {
    return await run(controller.signal);
  } catch (err) {
    if (timedOut) throw new FetchDeadlineError(deadlineMs);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Read only status and headers, then destroy the response body unread. */
export async function publicFetchHeaders(
  url: string,
  opts: PublicFetchRequestOptions,
): Promise<PublicFetchResponse> {
  return withDeadline(opts.deadlineMs, async (signal) => {
    const res = await publicRequest(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      headersTimeout: opts.headersTimeout,
      bodyTimeout: opts.bodyTimeout,
      signal,
    });
    const finalUrl = finalResponseUrl(url, res);
    res.body.destroy();
    return { statusCode: res.statusCode, headers: res.headers, finalUrl };
  });
}

/**
 * Fetch a URL and read its body as UTF-8 text with a byte cap and a total
 * wall-clock deadline. The body is streamed and the read stops at the first
 * chunk that would exceed maxBytes; `overflow` decides if that fails the fetch
 * or returns the part read so far. No compression is requested, so the raw
 * byte count is also the decoded byte count.
 */
export async function publicFetchText(
  url: string,
  opts: PublicFetchTextOptions,
): Promise<PublicTextResponse> {
  return withDeadline(opts.deadlineMs, async (signal) => {
    const res = await publicRequest(url, {
      method: opts.method ?? 'GET',
      headers: opts.headers,
      body: opts.body,
      headersTimeout: opts.headersTimeout,
      bodyTimeout: opts.bodyTimeout,
      signal,
    });

    const truncate = opts.overflow === 'truncate';
    const declared = Number(firstHeader(res.headers['content-length']));
    if (!truncate && Number.isFinite(declared) && declared > opts.maxBytes) {
      res.body.destroy();
      throw new ResponseTooLargeError(opts.maxBytes);
    }

    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of res.body) {
        const buf =
          typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array);
        if (total + buf.length > opts.maxBytes) {
          if (!truncate) throw new ResponseTooLargeError(opts.maxBytes);
          chunks.push(buf.subarray(0, opts.maxBytes - total));
          break; // leaving the loop destroys the stream
        }
        total += buf.length;
        chunks.push(buf);
      }
    } catch (err) {
      res.body.destroy();
      throw err;
    }
    return {
      statusCode: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks).toString('utf8'),
      finalUrl: finalResponseUrl(url, res),
    };
  });
}
