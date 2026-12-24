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
 * The one way outbound client code should fetch a URL. Validates the URL and
 * uses the guarded dispatcher; do not call undici's request() directly from
 * fetch paths.
 */
export async function publicRequest(
  url: string,
  opts: Omit<NonNullable<Parameters<typeof request>[1]>, 'dispatcher'> = {},
) {
  await assertPublicUrl(url);
  return request(url, { ...opts, dispatcher });
}
