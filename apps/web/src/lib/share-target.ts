import { isSubscribableUrl, normalizeSubscribeInput } from './subscribe-input';

const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/gi;

/** Drop sentence punctuation and unmatched closing brackets after a URL. */
function trimUrlPunctuation(value: string): string {
  let result = value.replace(/[.,;:!?]+$/u, '');
  const pairs: [string, string][] = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
  ];
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of pairs) {
      if (result.endsWith(close) && result.split(open).length < result.split(close).length) {
        result = result.slice(0, -1).replace(/[.,;:!?]+$/u, '');
        changed = true;
      }
    }
  }
  return result;
}

/** Find the first http(s) URL inside shared text, ignoring trailing punctuation. */
export function extractSharedUrl(text: string | null | undefined): string | null {
  if (!text) return null;
  for (const match of text.matchAll(URL_IN_TEXT)) {
    const candidate = trimUrlPunctuation(match[0]);
    if (isSubscribableUrl(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the URL from a PWA share target or bookmarklet query. The `url`
 * parameter wins when valid; otherwise look for a URL in `text`, then `title`.
 */
export function resolveSharedUrl(search: string | URLSearchParams): string | null {
  const params = typeof search === 'string' ? new URLSearchParams(search) : search;
  const direct = params.get('url')?.trim();
  if (direct) {
    const normalized = normalizeSubscribeInput(direct);
    if (isSubscribableUrl(normalized)) return normalized;
  }
  return extractSharedUrl(params.get('text')) ?? extractSharedUrl(params.get('title'));
}

/**
 * A desktop bookmarklet that opens this instance's subscribe dialog for the
 * current page URL and title.
 */
export function bookmarkletHref(origin: string): string {
  const base = `${origin.replace(/\/+$/, '')}/subscribe`;
  return (
    `javascript:(function(){window.open(${JSON.stringify(base)}` +
    `+'?url='+encodeURIComponent(location.href)` +
    `+'&title='+encodeURIComponent(document.title),'_blank','noopener')})()`
  );
}
