import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { transientRetryDelaySec, type FeedCandidate } from '@rss/shared';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { parse } from 'node-html-parser';
import Parser from 'rss-parser';
import { db } from '../db/index.js';
import { articles, feeds } from '../db/schema.js';
import { env } from '../env.js';
import { errorMessage } from './error-message.js';
import { publicFetchText } from './http-dispatcher.js';
import {
  extractText,
  htmlToText,
  looksLikeHtml,
  SANITIZER_VERSION,
  sanitizeArticleHtml,
} from './sanitize.js';
import { dispatchNewArticleNotifications } from './notifications.js';
import { publishFeedArticles } from './feed-events.js';
import { findRenamedEntries } from './renamed-entries.js';
import { applyFilterRules, type RuleArticle } from './rules.js';
import { toSafeHttpUrl } from './safe-url.js';
import { USER_AGENT } from './user-agent.js';
import { discoverWebSubLinks, unsubscribeFromHub } from './websub.js';

export type FeedRow = typeof feeds.$inferSelect;
type NewArticleInsert = typeof articles.$inferInsert;

function hasValidDate(value: unknown): boolean {
  return typeof value === 'string' && !Number.isNaN(new Date(value).getTime());
}

/**
 * rss-parser 3.13.0 calls `new Date(entry.published[0]).toISOString()` for
 * Atom entries without a guard, so one malformed date throws "Invalid time
 * value" and rejects the whole feed. Drop only the invalid date before the
 * original item parser runs; the item is still stored (without a date, or with
 * its valid updated date as fallback).
 */
function createFeedParser(): Parser {
  const p = new Parser({ timeout: 15_000 });
  const atom = p as unknown as {
    parseItemAtom(entry: Record<string, unknown>): unknown;
  };
  const parseItemAtom = atom.parseItemAtom.bind(p);
  atom.parseItemAtom = (entry) => {
    let next = entry;
    for (const field of ['published', 'updated'] as const) {
      const values = entry[field];
      if (Array.isArray(values) && values.length > 0 && !hasValidDate(values[0])) {
        if (next === entry) next = { ...entry };
        delete next[field];
      }
    }
    return parseItemAtom(next);
  };
  return p;
}

// Single shared parser instance (used here and, indirectly, by the worker).
const parser = createFeedParser();
type ParsedFeed = Awaited<ReturnType<typeof parser.parseString>>;

// Bounds for untrusted fetches and stored feed data. These keep one hostile
// feed from holding memory, a worker slot, or a large database write.
export const FEED_FETCH_LIMITS = {
  // Discovery uses this limit too: a pasted URL can be the feed itself, so a
  // feed that can be polled can also be added.
  feedBytes: env.MAX_FEED_BYTES,
  // The part of a homepage searched for feed links, which are in its head.
  discoveryHtmlChars: 2 * 1024 * 1024,
  faviconHtmlBytes: 512 * 1024,
  items: 1000,
  titleChars: 1024,
  authorChars: 512,
  // Bytes, not characters: the guid is in a unique index, and Postgres rejects
  // index entries over about 2700 bytes.
  guidBytes: 2048,
  urlChars: 4096,
  // The card excerpt. A summary that is the whole article gets contentTextChars.
  summaryChars: 4096,
  contentTextChars: 64 * 1024,
  contentHtmlChars: 512 * 1024,
  descriptionChars: 8192,
} as const;

const FEED_FETCH_DEADLINE_MS = 20_000;
const FEED_HEADERS_TIMEOUT_MS = 10_000;
const FEED_BODY_TIMEOUT_MS = 15_000;
const DISCOVERY_DEADLINE_MS = 15_000;
const DISCOVERY_HEADERS_TIMEOUT_MS = 10_000;
const DISCOVERY_BODY_TIMEOUT_MS = 10_000;
const FAVICON_DEADLINE_MS = 10_000;
const FAVICON_HEADERS_TIMEOUT_MS = 10_000;
const FAVICON_BODY_TIMEOUT_MS = 10_000;
const DISCOVERY_PROBE_CONCURRENCY = 2;
const ARTICLE_INSERT_BATCH_SIZE = 100;
const MAX_ENCLOSURE_TYPE_CHARS = 128;

// Content types that indicate a URL is already a feed, not an HTML page.
const FEED_CONTENT_TYPES = [
  'application/rss+xml',
  'application/atom+xml',
  'application/xml',
  'text/xml',
  'application/json',
  'application/feed+json',
];

// <link rel="alternate" type="..."> values we treat as feed links.
const FEED_LINK_TYPES = [
  'application/rss+xml',
  'application/atom+xml',
  'application/json',
  'application/feed+json',
];

// Common feed locations probed when a homepage advertises no <link> tags.
const FALLBACK_PATHS = [
  '/feed',
  '/feed.xml',
  '/rss',
  '/rss.xml',
  '/atom.xml',
  '/index.xml',
  '/feed/',
];

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

interface HttpGetOptions {
  headers?: Record<string, string>;
  maxBytes: number;
  overflow?: 'reject' | 'truncate';
  deadlineMs: number;
  headersTimeoutMs: number;
  bodyTimeoutMs: number;
}

const DISCOVERY_FETCH = {
  maxBytes: FEED_FETCH_LIMITS.feedBytes,
  deadlineMs: DISCOVERY_DEADLINE_MS,
  headersTimeoutMs: DISCOVERY_HEADERS_TIMEOUT_MS,
  bodyTimeoutMs: DISCOVERY_BODY_TIMEOUT_MS,
} as const;

/**
 * Low-level GET used by every fetch below so the user-agent, redirect handling,
 * timeout, and bounded body read are consistent. The shared guarded dispatcher
 * follows redirects and blocks internal address ranges.
 */
async function httpGet(
  url: string,
  opts: HttpGetOptions,
): Promise<{ statusCode: number; headers: IncomingHttpHeaders; body: string; finalUrl: string }> {
  const res = await publicFetchText(url, {
    headers: { 'user-agent': USER_AGENT, ...opts.headers },
    headersTimeout: opts.headersTimeoutMs,
    bodyTimeout: opts.bodyTimeoutMs,
    deadlineMs: opts.deadlineMs,
    maxBytes: opts.maxBytes,
    overflow: opts.overflow,
  });
  return {
    statusCode: res.statusCode,
    headers: res.headers,
    body: res.body,
    finalUrl: res.finalUrl,
  };
}

export type FetchFeedResult =
  | { status: 'not-modified' }
  | {
      status: 'ok';
      parsed: ParsedFeed;
      etag?: string;
      lastModified?: string;
      /** WebSub discovery (SPEC-021): advertised hub + canonical topic. */
      hubUrl: string | null;
      topicUrl: string;
    };

/** Parse a feed document with the shared rss-parser instance (SPEC-021:
 *  pushed WebSub content goes through the exact same parser as polls). */
export async function parseFeedString(xml: string): Promise<ParsedFeed> {
  return parser.parseString(xml);
}

/**
 * Conditional GET + parse of a feed URL. No database access. Throws on HTTP
 * >= 400 (matching the worker's previous error text) and lets network errors
 * propagate.
 */
export async function fetchAndParseFeed(
  feedUrl: string,
  opts: { etag?: string | null; lastModified?: string | null } = {},
): Promise<FetchFeedResult> {
  const extra: Record<string, string> = {};
  if (opts.etag) extra['if-none-match'] = opts.etag;
  if (opts.lastModified) extra['if-modified-since'] = opts.lastModified;

  const res = await httpGet(feedUrl, {
    headers: extra,
    maxBytes: FEED_FETCH_LIMITS.feedBytes,
    deadlineMs: FEED_FETCH_DEADLINE_MS,
    headersTimeoutMs: FEED_HEADERS_TIMEOUT_MS,
    bodyTimeoutMs: FEED_BODY_TIMEOUT_MS,
  });
  if (res.statusCode === 304) return { status: 'not-modified' };
  if (res.statusCode >= 300) throw new Error(`HTTP ${res.statusCode}`);

  const parsed = await parseFeedString(res.body);
  return {
    status: 'ok',
    parsed,
    etag: firstHeader(res.headers['etag']),
    lastModified: firstHeader(res.headers['last-modified']),
    ...discoverWebSubLinks(res.headers['link'], res.body, res.finalUrl),
  };
}

/**
 * Canonical form of a feed URL for storage and lookup. Feeds are globally
 * deduplicated by exact string, so trivial variants of the same URL (trailing
 * slash, host case, fragment, default port) must collapse to one form or the
 * same podcast ends up as two feed rows. Scheme is left alone (http is not
 * upgraded) and the query string is preserved: both can be load-bearing.
 * Non-parseable or non-http(s) input is returned trimmed but untouched; the
 * fetch layer will surface the real error.
 */
export function normalizeFeedUrl(raw: string): string {
  const trimmed = raw.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return trimmed;
    url.hash = '';
    if (url.pathname !== '/' && url.pathname.endsWith('/')) {
      url.pathname = url.pathname.replace(/\/+$/, '');
    }
    return url.href;
  } catch {
    return trimmed;
  }
}

/**
 * Pick a thumbnail for the card/magazine views (SPEC-010): the first usable
 * <img> in the item's HTML (body first, then the summary, since summary-only
 * feeds like xkcd put the image there), else an image enclosure or
 * media:content. og:image is deliberately skipped: it would need a per-article
 * page fetch, which must not be added to the poll loop.
 *
 * Summary HTML is only ever parsed to read an attribute; nothing from it is
 * stored or rendered, and the URL is validated as http(s) below.
 */
export function extractImageUrl(
  htmlSources: (string | null | undefined)[],
  item: Record<string, unknown>,
  baseUrl: string | null,
): string | null {
  for (const html of htmlSources) {
    if (!html) continue;
    for (const img of parse(html).querySelectorAll('img')) {
      // Skip spacers/tracking pixels the sanitizer left behind.
      const width = Number(img.getAttribute('width') ?? '0');
      const height = Number(img.getAttribute('height') ?? '0');
      if ((width > 0 && width <= 2) || (height > 0 && height <= 2)) continue;
      const resolved = toSafeHttpUrl(img.getAttribute('src'), baseUrl);
      if (resolved) return resolved;
    }
  }

  const enclosure = item.enclosure as { url?: string; type?: string } | undefined;
  if (enclosure?.url && (enclosure.type ?? '').startsWith('image')) {
    const resolved = toSafeHttpUrl(enclosure.url, baseUrl);
    if (resolved) return resolved;
  }

  for (const key of ['media:content', 'media:thumbnail']) {
    const media = item[key] as { $?: { url?: string } } | undefined;
    const resolved = toSafeHttpUrl(media?.$?.url, baseUrl);
    if (resolved) return resolved;
  }

  return null;
}

/**
 * The item's playable enclosure (podcast audio, video), if any. Only declared
 * audio/* and video/* types are kept: image enclosures feed the thumbnail
 * picker above, and anything else (pdf, torrent) has no in-app player.
 */
export function extractEnclosure(
  item: Record<string, unknown>,
  baseUrl: string | null,
): { url: string; type: string } | null {
  const enclosure = item.enclosure as { url?: string; type?: string } | undefined;
  if (!enclosure?.url) return null;
  const type = (enclosure.type ?? '').trim().toLowerCase();
  if (!type.startsWith('audio/') && !type.startsWith('video/')) return null;
  if (type.length > MAX_ENCLOSURE_TYPE_CHARS) return null;
  const url = toSafeHttpUrl(enclosure.url, baseUrl);
  return url ? { url, type } : null;
}

/** Pure mapping of parsed feed items to sanitized article insert rows. */
/**
 * rss-parser returns nested OBJECTS for xhtml/html Atom fields (e.g.
 * `<title type="xhtml">`) and for RSS nodes carrying attributes (e.g. a
 * `<guid isPermaLink>` or an Atom `<author>`). An object landing in a text
 * column breaks the whole insert batch (this is why some valid Atom feeds
 * imported with zero articles), so flatten any value to plain text. `$` holds
 * the XML attributes and is skipped.
 */
function flattenXmlText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(flattenXmlText).join(' ');
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .filter(([k]) => k !== '$')
      .map(([, v]) => flattenXmlText(v))
      .join(' ');
  }
  return '';
}

/** Display text: a string as-is (trimmed) or a flattened XML node; null if empty. */
function asText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() || null;
  const s = flattenXmlText(value).replace(/\s+/g, ' ').trim();
  return s || null;
}

/** An id/URL: preserved verbatim when already a string, else flattened. */
function asId(value: unknown): string | null {
  if (typeof value === 'string') return value || null;
  return asText(value);
}

/** Author name, preferring dc:creator, then an Atom author object's `name`. */
function authorText(item: { creator?: unknown; author?: unknown }): string | null {
  if (typeof item.creator === 'string') return item.creator.trim() || null;
  const a = item.author;
  if (a && typeof a === 'object' && 'name' in a) return asText((a as { name?: unknown }).name);
  return asText(a);
}

function capText(value: string | null, maxChars: number): string | null {
  if (!value) return null;
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function capUrl(value: string | null): string | null {
  return value && value.length <= FEED_FETCH_LIMITS.urlChars ? value : null;
}

/**
 * The article key for an entry id. A very long id becomes a hash of all of it:
 * a cut id would give two entries that differ only near the end the same key.
 */
function guidKey(id: string | null): string | null {
  if (!id || Buffer.byteLength(id) <= FEED_FETCH_LIMITS.guidBytes) return id;
  return `sha256:${createHash('sha256').update(id).digest('hex')}`;
}

/**
 * At most `limit` items, in feed order. A longer feed keeps its newest items,
 * so one that lists the oldest first still gets its new posts. Items with no
 * date count as the oldest; with no dates at all, the first ones are kept.
 */
function newestItems(items: ParsedFeed['items'], limit: number): ParsedFeed['items'] {
  if (items.length <= limit) return items;
  const time = (item: ParsedFeed['items'][number]) => Date.parse(item.isoDate ?? '') || 0;
  const keep = new Set([...items].sort((a, b) => time(b) - time(a)).slice(0, limit));
  return items.filter((item) => keep.has(item));
}

/**
 * One row per guid. Postgres rejects an upsert batch that affects the same
 * (feed_id, guid) row twice, so duplicate entries in a feed must collapse
 * before the insert. The first row in feed order wins.
 */
function uniqueByGuid(rows: NewArticleInsert[]): NewArticleInsert[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.guid)) return false;
    seen.add(row.guid);
    return true;
  });
}

export function feedArticleRows(feedId: string, parsed: ParsedFeed): NewArticleInsert[] {
  const feedSiteUrl = capUrl(toSafeHttpUrl(parsed.link));
  const rows = newestItems(parsed.items, FEED_FETCH_LIMITS.items)
    .map((item): NewArticleInsert | null => {
      const guid = guidKey(asId(item.guid) ?? asId(item.link) ?? asId(item.id));
      if (!guid) return null;
      const rawContent = item['content:encoded'] ?? item.content ?? null;
      const raw = typeof rawContent === 'string' ? rawContent : asText(rawContent);
      const url = capUrl(toSafeHttpUrl(asId(item.link), feedSiteUrl));
      const baseUrl = url ?? feedSiteUrl;
      const rawSummary = asText(item.summary);
      // With no body, an HTML summary is the body (#47): some Atom feeds (e.g.
      // simonwillison.net) send the whole post in <summary type="html">.
      const bodyHtml = raw || (rawSummary && looksLikeHtml(rawSummary) ? rawSummary : null);
      // Sanitize first, then cap. The sanitizer drops inline data: images, so a
      // cap on the raw body could cut inside one and lose all the text after it.
      // The feed size limit bounds the input.
      const cleanHtml = capText(
        bodyHtml ? sanitizeArticleHtml(bodyHtml, baseUrl) : null,
        FEED_FETCH_LIMITS.contentHtmlChars,
      );
      // Search text: prefer the body, fall back to the summary so summary-only
      // feeds stay searchable (SPEC-006). searchVector regenerates on write.
      // contentSnippet is already plain text; an Atom summary may be HTML
      // (type="html"), so strip it to text before it reaches a card, and cap the
      // text, not the markup. With no body, the reading pane shows the summary
      // as the article, so it gets the larger limit.
      const fullSummary =
        asText(item.contentSnippet) ?? (rawSummary ? htmlToText(rawSummary) || null : null);
      const summaryText = capText(
        fullSummary,
        cleanHtml ? FEED_FETCH_LIMITS.summaryChars : FEED_FETCH_LIMITS.contentTextChars,
      );
      const contentText = capText(
        cleanHtml ? extractText(cleanHtml) : summaryText ? extractText(summaryText) : null,
        FEED_FETCH_LIMITS.contentTextChars,
      );
      const enclosure = extractEnclosure(item as Record<string, unknown>, baseUrl);
      const rawSummaryHtml = typeof item.summary === 'string' ? item.summary : null;
      return {
        feedId,
        guid,
        url,
        title: capText(asText(item.title), FEED_FETCH_LIMITS.titleChars),
        author: capText(authorText(item), FEED_FETCH_LIMITS.authorChars),
        contentHtml: cleanHtml,
        contentText,
        imageUrl: capUrl(
          extractImageUrl([cleanHtml, rawSummaryHtml], item as Record<string, unknown>, baseUrl),
        ),
        enclosureUrl: capUrl(enclosure?.url ?? null),
        enclosureType: enclosure ? capText(enclosure.type, MAX_ENCLOSURE_TYPE_CHARS) : null,
        summary: summaryText,
        publishedAt: item.isoDate ? new Date(item.isoDate) : null,
        sanitizedAt: new Date(),
        sanitizerVersion: SANITIZER_VERSION,
      };
    })
    .filter((r): r is NewArticleInsert => r !== null);
  return uniqueByGuid(rows);
}

/**
 * Resolve a site's favicon URL from its HTML (if provided), else fall back to
 * the origin's /favicon.ico. Returns null when siteUrl is not a safe http(s)
 * URL; an unsafe icon href also falls back to /favicon.ico.
 */
export function resolveFavicon(siteUrl: string, html?: string): string | null {
  const base = capUrl(toSafeHttpUrl(siteUrl));
  if (!base) return null;

  if (html) {
    const root = parse(html);
    const links = root.querySelectorAll('link');
    const relTokens = (el: (typeof links)[number]) =>
      (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    // Priority: rel containing "icon" (covers "icon" and "shortcut icon"),
    // then apple-touch-icon.
    const pick =
      links.find((l) => relTokens(l).includes('icon')) ??
      links.find((l) => relTokens(l).includes('apple-touch-icon'));
    const href = pick?.getAttribute('href');
    if (href) {
      const resolved = capUrl(toSafeHttpUrl(href, base));
      if (resolved) return resolved;
    }
  }

  return capUrl(toSafeHttpUrl('/favicon.ico', base));
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function parsesAsFeed(body: string): Promise<ParsedFeed | null> {
  try {
    return await parseFeedString(body);
  } catch {
    return null;
  }
}

/**
 * Candidate feed URLs to probe for well-known social profile URLs
 * (SPEC-023). Pure URL rewriting: every candidate is still verified by
 * fetching and parsing it before it is offered.
 *
 * - Bluesky: `https://bsky.app/profile/<handle or did>` -> `.../rss`.
 * - Medium: `https://medium.com/@user` -> `https://medium.com/feed/@user`.
 *   Medium answers 403 to non-browser requests for the profile page, so the
 *   generic `<link rel="alternate">` path cannot find it there.
 * - Mastodon-style (any other host; also Pleroma, Akkoma, GoToSocial):
 *   `https://instance/@user` -> `https://instance/@user.rss`. A remote
 *   account shown on another instance (`/@user@other.host`) does not match:
 *   that instance serves no feed for it.
 */
export function socialFeedProbes(url: string): string[] {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return [];
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return [];

  if (u.hostname === 'bsky.app') {
    const m = u.pathname.match(/^\/profile\/([^/]+)\/?$/);
    return m ? [`https://bsky.app/profile/${m[1]}/rss`] : [];
  }
  const handle = u.pathname.match(/^\/(@[^/@]+)\/?$/);
  if (u.hostname === 'medium.com' || u.hostname === 'www.medium.com') {
    return handle ? [`https://medium.com/feed/${handle[1]}`] : [];
  }
  if (handle) {
    return [`${u.origin}${u.pathname.replace(/\/$/, '')}.rss`];
  }
  return [];
}

/**
 * Discover feed candidates for a URL that may be a direct feed or an HTML
 * homepage. Never throws: an unreachable host yields an empty array.
 */
export async function discoverFeedCandidates(url: string): Promise<FeedCandidate[]> {
  const safeInput = toSafeHttpUrl(url);
  if (!safeInput) return [];

  // Social profiles (SPEC-023): try the platform's own feed URL first. A miss
  // costs one request and falls through to generic discovery, so a site whose
  // URLs only look like a profile (medium.com/@user) still resolves.
  for (const probeUrl of socialFeedProbes(safeInput)) {
    const safeProbe = toSafeHttpUrl(probeUrl);
    if (!safeProbe) continue;
    try {
      const probe = await httpGet(safeProbe, DISCOVERY_FETCH);
      if (probe.statusCode < 400) {
        const parsed = await parsesAsFeed(probe.body);
        if (parsed) {
          const feedUrl = toSafeHttpUrl(probe.finalUrl) ?? safeProbe;
          return [{ feedUrl, title: parsed.title ?? null }];
        }
      }
    } catch {
      // fall through to generic discovery
    }
  }

  let res: Awaited<ReturnType<typeof httpGet>>;
  try {
    res = await httpGet(safeInput, DISCOVERY_FETCH);
  } catch {
    return [];
  }

  // Direct feed: matching content-type, or the body parses as a feed.
  const finalUrl = toSafeHttpUrl(res.finalUrl) ?? safeInput;
  const contentType = (firstHeader(res.headers['content-type']) ?? '').toLowerCase();
  const isFeedContentType = FEED_CONTENT_TYPES.some((t) => contentType.includes(t));
  const directParsed = await parsesAsFeed(res.body);
  if (directParsed) return [{ feedUrl: finalUrl, title: directParsed.title ?? null }];
  if (isFeedContentType) return [{ feedUrl: finalUrl, title: null }];

  // HTML page: collect <link rel="alternate" type="feed-ish">.
  const root = parse(res.body.slice(0, FEED_FETCH_LIMITS.discoveryHtmlChars));
  const candidates: FeedCandidate[] = [];
  for (const link of root.querySelectorAll('link')) {
    const rel = (link.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
    if (!rel.includes('alternate')) continue;
    const type = (link.getAttribute('type') ?? '').toLowerCase();
    if (!FEED_LINK_TYPES.includes(type)) continue;
    const href = link.getAttribute('href');
    if (!href) continue;
    const feedUrl = toSafeHttpUrl(href, finalUrl);
    if (!feedUrl) continue;
    candidates.push({
      feedUrl,
      title: link.getAttribute('title') ?? null,
    });
  }

  // Fallback: probe common feed paths against the origin.
  if (candidates.length === 0) {
    let origin: string;
    try {
      origin = new URL(finalUrl).origin;
    } catch {
      origin = finalUrl;
    }
    const probes = await mapWithConcurrency(
      FALLBACK_PATHS,
      DISCOVERY_PROBE_CONCURRENCY,
      async (path): Promise<FeedCandidate | null> => {
        try {
          const probeUrl = toSafeHttpUrl(path, origin);
          if (!probeUrl) return null;
          const probe = await httpGet(probeUrl, DISCOVERY_FETCH);
          if (probe.statusCode >= 400) return null;
          const parsed = await parsesAsFeed(probe.body);
          if (!parsed) return null;
          return {
            feedUrl: toSafeHttpUrl(probe.finalUrl) ?? probeUrl,
            title: parsed.title ?? null,
          };
        } catch {
          return null;
        }
      },
    );
    for (const p of probes) if (p) candidates.push(p);
  }

  // Dedup by feedUrl.
  const seen = new Set<string>();
  return candidates.filter((c) => (seen.has(c.feedUrl) ? false : (seen.add(c.feedUrl), true)));
}

/**
 * The single article-insert path, shared by polling and WebSub pushes
 * (SPEC-021). Known articles are left alone, except to fill a gap from a
 * later fetch (an enclosure or a body) while the item is still in the feed.
 * When a body fills a gap, its derived text, summary, image, and sanitizer
 * stamps update in the same write. The setWhere keeps this a no-op write on
 * every ordinary poll. New articles then go through each subscriber's filter
 * rules (SPEC-025).
 *
 * All batches are one transaction. The rules see an article only in the call
 * that inserts it, so a batch that stayed after a later one failed would never
 * get its rules. A failure now stores nothing, and the next poll tries again.
 */
export async function storeNewArticles(feedId: string, rows: NewArticleInsert[]): Promise<void> {
  const uniqueRows = uniqueByGuid(rows);
  if (uniqueRows.length === 0) return;
  await adoptRenamedEntries(feedId, uniqueRows);
  const written = await db.transaction(async (tx) => {
    const stored: (RuleArticle & { url: string | null; inserted: boolean })[] = [];
    for (let offset = 0; offset < uniqueRows.length; offset += ARTICLE_INSERT_BATCH_SIZE) {
      const batch = uniqueRows.slice(offset, offset + ARTICLE_INSERT_BATCH_SIZE);
      const batchRows = await tx
        .insert(articles)
        .values(batch)
        .onConflictDoUpdate({
          target: [articles.feedId, articles.guid],
          // A stored article never changes, except to fill a gap from a later
          // fetch: an enclosure, or a body (#47: rows stored before HTML summaries
          // became the body, which is still in the feed). Each field keeps its
          // stored value when it has one; a body fill also refreshes the fields
          // derived from the body (#317).
          set: {
            enclosureUrl: sql`coalesce(${articles.enclosureUrl}, excluded.enclosure_url)`,
            enclosureType: sql`case when ${articles.enclosureUrl} is null then excluded.enclosure_type else ${articles.enclosureType} end`,
            contentHtml: sql`coalesce(${articles.contentHtml}, excluded.content_html)`,
            contentText: sql`case when ${articles.contentHtml} is null and excluded.content_html is not null then excluded.content_text else ${articles.contentText} end`,
            summary: sql`case when ${articles.contentHtml} is null and excluded.content_html is not null then excluded.summary else ${articles.summary} end`,
            imageUrl: sql`case when ${articles.contentHtml} is null and excluded.content_html is not null then excluded.image_url else ${articles.imageUrl} end`,
            sanitizedAt: sql`case when ${articles.contentHtml} is null and excluded.content_html is not null then excluded.sanitized_at else ${articles.sanitizedAt} end`,
            sanitizerVersion: sql`case when ${articles.contentHtml} is null and excluded.content_html is not null then excluded.sanitizer_version else ${articles.sanitizerVersion} end`,
          },
          setWhere: sql`(${articles.enclosureUrl} is null and excluded.enclosure_url is not null)
            or (${articles.contentHtml} is null and excluded.content_html is not null)`,
        })
        .returning({
          id: articles.id,
          title: articles.title,
          url: articles.url,
          author: articles.author,
          contentText: articles.contentText,
          summary: articles.summary,
          publishedAt: articles.publishedAt,
          fetchedAt: articles.fetchedAt,
          // Postgres sets xmax only on a row the upsert UPDATED (a gap filled
          // above), so xmax = 0 means this call inserted it.
          inserted: sql<boolean>`(xmax = 0)`,
        });
      stored.push(...batchRows);
    }
    return stored;
  });
  // Filter rules (SPEC-025) act on new articles only. Polling and WebSub
  // pushes both come through here, so both get them.
  const inserted = written.filter((r) => r.inserted);
  await applyFilterRules(feedId, inserted);
  // Publish before notification webhooks so open tabs update at once even if
  // a delivery target is slow. Both polling and WebSub come through here.
  if (inserted.length > 0) await publishFeedArticles(feedId, inserted.length);
  // Notifications run after rules so a rule that marks an article read wins.
  await dispatchNewArticleNotifications(feedId, inserted);
}

/**
 * #51: an entry whose guid changed (the author fixed the post URL) is the same
 * post. Give the stored article the new guid and URL, so the insert that
 * follows finds it and does not store a second copy. The rule is in
 * renamed-entries.ts.
 */
async function adoptRenamedEntries(feedId: string, rows: NewArticleInsert[]): Promise<void> {
  const titles = [...new Set(rows.filter((r) => r.title && r.publishedAt).map((r) => r.title!))];
  if (titles.length === 0) return;
  const stored = await db
    .select({
      id: articles.id,
      guid: articles.guid,
      title: articles.title,
      publishedAt: articles.publishedAt,
      contentText: articles.contentText,
    })
    .from(articles)
    .where(
      and(
        eq(articles.feedId, feedId),
        or(
          inArray(
            articles.guid,
            rows.map((r) => r.guid),
          ),
          inArray(articles.title, titles),
        ),
      ),
    );
  const renamed = findRenamedEntries(
    rows.map((r) => ({
      guid: r.guid,
      title: r.title ?? null,
      publishedAt: r.publishedAt ?? null,
      contentText: r.contentText ?? null,
    })),
    stored,
  );
  for (const row of rows) {
    const id = renamed.get(row.guid);
    if (id)
      await db.update(articles).set({ guid: row.guid, url: row.url }).where(eq(articles.id, id));
  }
}

// One fetch per feed at a time in this process: concurrent refreshes, subscribe
// requests, and worker polls share the running promise instead of opening
// duplicate outbound requests.
const inflightFeeds = new Map<string, Promise<void>>();

/**
 * Fetch a feed and persist its metadata, favicon, and articles. Errors are
 * recorded on the row (lastError / failureCount), never thrown, so a feed that
 * is momentarily down still yields a usable row. Concurrent calls for the same
 * feed share one fetch.
 */
export function fetchAndStoreFeed(feed: FeedRow): Promise<void> {
  const running = inflightFeeds.get(feed.id);
  if (running) return running;
  const job = fetchAndStoreFeedOnce(feed).finally(() => inflightFeeds.delete(feed.id));
  inflightFeeds.set(feed.id, job);
  return job;
}

async function fetchAndStoreFeedOnce(feed: FeedRow): Promise<void> {
  try {
    const result = await fetchAndParseFeed(feed.feedUrl, {
      etag: feed.etag,
      lastModified: feed.lastModified,
    });

    // A 304 is a successful fetch: it must clear a stale error too, or one
    // transient failure (e.g. DNS on wake) sticks until the feed next changes.
    if (result.status === 'not-modified') {
      const now = new Date();
      await db
        .update(feeds)
        .set({
          lastFetchedAt: now,
          lastSuccessAt: now,
          lastError: null,
          failureCount: 0,
          retryAt: null,
        })
        .where(eq(feeds.id, feed.id));
      return;
    }

    const parsed = result.parsed;
    const siteUrl =
      capUrl(toSafeHttpUrl(parsed.link)) ?? capUrl(toSafeHttpUrl(feed.siteUrl)) ?? null;

    // Resolve the favicon only on first success (when not already set), so
    // steady-state polling makes no extra request.
    let faviconUrl: string | null | undefined;
    if (!feed.faviconUrl && siteUrl) {
      let html: string | undefined;
      let pageUrl = siteUrl;
      try {
        const page = await httpGet(siteUrl, {
          maxBytes: FEED_FETCH_LIMITS.faviconHtmlBytes,
          // The icon links are in the head, so the start of a large page is
          // enough. A wrong guess here is stored and never looked up again.
          overflow: 'truncate',
          deadlineMs: FAVICON_DEADLINE_MS,
          headersTimeoutMs: FAVICON_HEADERS_TIMEOUT_MS,
          bodyTimeoutMs: FAVICON_BODY_TIMEOUT_MS,
        });
        html = page.body;
        pageUrl = page.finalUrl;
      } catch {
        html = undefined;
      }
      faviconUrl = resolveFavicon(pageUrl, html);
    }

    // WebSub bookkeeping (SPEC-021): persist the discovered hub/topic. Any
    // change resets the state machine (which also un-sticks 'denied'), rotates
    // the callback credentials so the old hub loses signing power, and sends a
    // best-effort unsubscribe to the old hub with its old values. The worker
    // sends the subscribe request (see pollFeed), keeping interactive
    // subscribes fast.
    const websubChanges: Partial<typeof feeds.$inferInsert> = {};
    const topicUrl = result.hubUrl ? result.topicUrl : null;
    if (result.hubUrl !== feed.websubHubUrl || topicUrl !== feed.websubTopicUrl) {
      if (feed.websubHubUrl) void unsubscribeFromHub(feed);
      websubChanges.websubHubUrl = result.hubUrl;
      websubChanges.websubTopicUrl = topicUrl;
      websubChanges.websubState = 'inactive';
      websubChanges.websubLeaseExpiresAt = null;
      websubChanges.websubSecret = null;
      websubChanges.websubCallbackToken = null;
    }

    // Before the row update: that saves the ETag, and after it an unchanged feed
    // answers 304, so articles that failed to store would not be tried again.
    await storeNewArticles(feed.id, feedArticleRows(feed.id, parsed));

    await db
      .update(feeds)
      .set({
        title: capText(parsed.title ?? feed.title, FEED_FETCH_LIMITS.titleChars),
        siteUrl,
        description: capText(
          parsed.description ?? feed.description,
          FEED_FETCH_LIMITS.descriptionChars,
        ),
        etag: result.etag ?? feed.etag,
        lastModified: result.lastModified ?? feed.lastModified,
        lastFetchedAt: new Date(),
        lastSuccessAt: new Date(),
        lastError: null,
        failureCount: 0,
        retryAt: null,
        updatedAt: new Date(),
        ...(faviconUrl !== undefined ? { faviconUrl } : {}),
        ...websubChanges,
      })
      .where(eq(feeds.id, feed.id));
  } catch (err) {
    const message = errorMessage(err);
    // A short network problem gets an early retry (#29), so a feed that failed
    // while the network was down recovers in minutes, not a full interval.
    const delay = transientRetryDelaySec(message, feed.failureCount + 1);
    await db
      .update(feeds)
      .set({
        lastFetchedAt: new Date(),
        lastError: message,
        failureCount: sql`${feeds.failureCount} + 1`,
        retryAt: delay === null ? null : new Date(Date.now() + delay * 1000),
      })
      .where(eq(feeds.id, feed.id));
  }
}
