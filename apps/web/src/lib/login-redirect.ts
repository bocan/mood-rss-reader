/**
 * Only same-app absolute paths may be used as a post-login target. Reject
 * protocol-relative URLs, backslash variants, control characters, and the auth
 * pages themselves (which would redirect in a loop).
 */
export function safeNextPath(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) return null;
  }
  const pathOnly = value.split(/[?#]/, 1)[0];
  if (pathOnly === '/login' || pathOnly === '/register') return null;
  return value;
}

/** Build the login URL that returns to the current app location after sign-in. */
export function loginRedirectPath(pathname: string, search: string): string {
  const next = safeNextPath(`${pathname}${search}`);
  return next ? `/login?next=${encodeURIComponent(next)}` : '/login';
}

/** Read and validate the post-login target from a login/register query string. */
export function postLoginPath(search: string): string {
  return safeNextPath(new URLSearchParams(search).get('next')) ?? '/';
}
