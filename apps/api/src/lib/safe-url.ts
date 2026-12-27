import { isIP } from 'node:net';
import { isPublicAddress } from './public-fetch.js';

/**
 * Validation for untrusted, feed-derived URLs that are stored or shown to
 * users (#248, #309). Only absolute http(s) URLs are allowed; userinfo and
 * private or local hosts (IP literals, localhost, local-use names, and
 * single-label names) are rejected. The normalized href is returned, never the
 * raw input. The WHATWG URL parser lowercases the scheme and encodes unsafe
 * characters, so callers that store the result cannot keep schemes such as
 * javascript:, data: or vbscript:. Whitespace around the value is trimmed
 * first. Remaining ASCII control characters are rejected before parsing
 * because browsers strip or ignore some of them around a URL scheme.
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Synchronous check for an obviously private or local host. It does not use
 * DNS; the guarded fetch still checks every resolved address before a server
 * request. This is for values that the browser will load directly.
 */
export function isPublicHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  const bare = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  const address = bare.split('%')[0]!;
  if (isIP(address) !== 0) return isPublicAddress(bare);

  const host = bare.endsWith('.') ? bare.slice(0, -1) : bare;
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
    return false;
  }
  // Single-label names are internal hosts, not public DNS names.
  return host.includes('.');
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
    if (!isPublicHostname(url.hostname)) return null;
    return url.href;
  } catch {
    return null;
  }
}
