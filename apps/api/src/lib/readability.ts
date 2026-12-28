import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { publicFetchText } from './http-dispatcher.js';
import { sanitizeArticleHtml } from './sanitize.js';
import { BROWSER_LIKE_USER_AGENT } from './user-agent.js';

export const READABLE_LIMITS = {
  htmlBytes: 5 * 1024 * 1024,
  htmlChars: 512 * 1024,
} as const;

const FETCH_DEADLINE_MS = 15_000;
const HEADERS_TIMEOUT_MS = 10_000;
const BODY_TIMEOUT_MS = 15_000;

// Readability's types reference the DOM `Document`, which the API tsconfig does
// not load; borrow the exact constructor parameter type instead of naming it.
type ReadabilityDoc = ConstructorParameters<typeof Readability>[0];

// Characters that, when they are the entire content of a small element, mark it
// as a leftover layout separator (e.g. a byline "date | read-time" whose pipe
// ends up alone). em/en dashes via \u escapes to keep them out of the source.
const SEPARATOR_ONLY = /^[\s|/\\*·•‧∙・\u2014\u2013-]+$/;

/**
 * Remove isolated separator elements (a <p>/<span>/etc. whose whole text is just
 * a separator character and which holds no media or links). Pipes and dashes
 * inside real prose are left untouched because such elements have other text.
 */
interface MinimalElement {
  querySelector(selectors: string): unknown;
  textContent: string | null;
  remove(): void;
}

export function stripSeparatorNodes(html: string): string {
  const { document } = parseHTML(`<!DOCTYPE html><html><body>${html}</body></html>`);
  const elements = document.querySelectorAll('p, div, li, span, h1, h2, h3, h4, h5, h6, td');
  for (const el of Array.from(elements) as MinimalElement[]) {
    if (el.querySelector('img, video, audio, iframe, picture, source, a')) continue;
    const text = (el.textContent ?? '').trim();
    if (text.length > 0 && text.length <= 3 && SEPARATOR_ONLY.test(text)) {
      el.remove();
    }
  }
  return document.body?.innerHTML ?? html;
}

/**
 * Fetch `url`, extract the main article with Readability, and return sanitized
 * HTML, or null on any failure (bad scheme, network, timeout, non-HTML, empty
 * extraction). Never throws for expected failures.
 */
export async function extractReadableHtml(url: string): Promise<string | null> {
  // SSRF guard: only ever fetch http(s), and publicRequest validates the
  // target and every redirect hop against internal address ranges.
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  try {
    const res = await publicFetchText(url, {
      method: 'GET',
      headersTimeout: HEADERS_TIMEOUT_MS,
      bodyTimeout: BODY_TIMEOUT_MS,
      deadlineMs: FETCH_DEADLINE_MS,
      maxBytes: READABLE_LIMITS.htmlBytes,
      // The browser-like form: some publishers block a bare or library UA.
      headers: { 'user-agent': BROWSER_LIKE_USER_AGENT, accept: 'text/html,application/xhtml+xml' },
    });

    if (res.statusCode >= 400) return null;
    const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.includes('html')) return null;

    const { document } = parseHTML(res.body);
    const article = new Readability(document as unknown as ReadabilityDoc).parse();
    if (!article?.content) return null;

    // Drop isolated layout separators Readability leaves behind, then sanitize.
    // linkedom does not track the document's URL, so Readability cannot
    // absolutize relative links itself; the sanitizer resolves them against
    // the final URL after redirects, matching SPEC-001's ingestion path.
    const baseUrl = res.finalUrl ?? url;
    let clean = sanitizeArticleHtml(stripSeparatorNodes(article.content), baseUrl);
    if (clean.length > READABLE_LIMITS.htmlChars) {
      clean = sanitizeArticleHtml(clean.slice(0, READABLE_LIMITS.htmlChars), baseUrl);
    }
    return clean.trim() ? clean : null;
  } catch {
    // Timeouts, DNS/connection errors, malformed HTML: all "no readable
    // version", never a 5xx to the client.
    return null;
  }
}
