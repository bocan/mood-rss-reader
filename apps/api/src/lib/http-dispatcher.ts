import { Agent, interceptors } from 'undici';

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

/**
 * The dispatcher for every outbound fetch: feeds, homepages, articles and
 * WebSub hubs. undici's request() does not follow redirects on its own; the
 * redirect interceptor adds that. Feed, homepage and article URLs often
 * redirect, so following them is required.
 */
export const dispatcher = new Agent(AGENT_OPTIONS).compose(
  interceptors.redirect({ maxRedirections: 5 }),
);
