const WEBSHUB_CALLBACK_PREFIX = '/api/websub/callback/';

/**
 * Hide the WebSub callback token in a request URL before it is logged. The
 * token is a path segment and acts as a capability; query parameters stay
 * intact for debugging.
 */
export function redactWebSubCallbackToken(url: string): string {
  if (!url.startsWith(WEBSHUB_CALLBACK_PREFIX)) return url;
  const tail = url.slice(WEBSHUB_CALLBACK_PREFIX.length);
  const end = tail.search(/[/?#]/);
  const token = end === -1 ? tail : tail.slice(0, end);
  if (!token) return url;
  const rest = end === -1 ? '' : tail.slice(end);
  return `${WEBSHUB_CALLBACK_PREFIX}[redacted]${rest}`;
}
