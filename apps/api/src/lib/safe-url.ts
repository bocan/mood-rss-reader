/**
 * Validation for untrusted, feed-derived URLs that are stored or shown to
 * users (#248). Only absolute http(s) URLs are allowed; userinfo is rejected
 * and the normalized href is returned, never the raw input. The WHATWG URL
 * parser lowercases the scheme and encodes unsafe characters, so callers that
 * store the result cannot keep schemes such as javascript:, data: or vbscript:.
 * Whitespace around the value is trimmed first. Remaining ASCII control
 * characters are rejected before parsing because browsers strip or ignore some
 * of them around a URL scheme.
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function toSafeHttpUrl(
  value: string | undefined | null,
  baseUrl: string | null = null,
): string | null {
  const trimmed = value?.trim();
  if (!trimmed || hasControlCharacter(trimmed)) return null;

  try {
    const url = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}
