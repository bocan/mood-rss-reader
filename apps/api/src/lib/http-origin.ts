/**
 * Parse and normalize one HTTP(S) origin: scheme + host (+ port), with no
 * path, trailing slash, query, hash, or credentials. Returns null otherwise.
 */
export function normalizeHttpOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}
