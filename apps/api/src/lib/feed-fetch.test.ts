import { beforeEach, describe, expect, test, vi } from 'vitest';

// Shared mock response table, hoisted so the vi.mock factory can reference it.
interface RespSpec {
  statusCode?: number;
  headers?: Record<string, string | string[]>;
  body?: string;
  /** Simulate a redirect whose final response came from this URL. */
  finalUrl?: string;
}
const responses = vi.hoisted(() => new Map<string, RespSpec>());

vi.mock('node:dns', () => ({
  lookup: (_hostname: string, options: { all?: boolean }, cb: (...args: unknown[]) => void) => {
    if (options.all) cb(null, [{ address: '93.184.216.34', family: 4 }]);
    else cb(null, '93.184.216.34', 4);
  },
}));

vi.mock('undici', () => ({
  request: vi.fn(async (url: string) => {
    const r = responses.get(url);
    if (!r) throw new Error(`no mock for ${url}`);
    return {
      statusCode: r.statusCode ?? 200,
      headers: r.headers ?? {},
      context: r.finalUrl ? { history: [new URL(url), new URL(r.finalUrl)] } : undefined,
      body: {
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(r.body ?? '', 'utf8');
        },
        destroy() {},
        text: async () => r.body ?? '',
      },
    };
  }),
  // Stubs so the module-level composed dispatcher constructs without a network.
  buildConnector: () => () => {},
  Agent: class {
    compose() {
      return this;
    }
  },
  interceptors: { redirect: () => ({}) },
}));

// Import after the mock is registered.
const {
  FEED_FETCH_LIMITS,
  discoverFeedCandidates,
  extractEnclosure,
  fetchAndParseFeed,
  feedArticleRows,
  normalizeFeedUrl,
  resolveFavicon,
  socialFeedProbes,
} = await import('./feed-fetch.js');
const { ResponseTooLargeError } = await import('./http-dispatcher.js');
const { request } = await import('undici');

const RSS = (title = 'My Feed') =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title>` +
  `<link>https://site.example</link><item><title>One</title>` +
  `<link>https://site.example/1</link></item></channel></rss>`;

function html(body: string): RespSpec {
  return { headers: { 'content-type': 'text/html; charset=utf-8' }, body };
}

beforeEach(() => responses.clear());

describe('discoverFeedCandidates', () => {
  test('returns a single candidate for a direct feed URL', async () => {
    const url = 'https://site.example/feed.xml';
    responses.set(url, { headers: { 'content-type': 'application/rss+xml' }, body: RSS('Direct') });
    const out = await discoverFeedCandidates(url);
    expect(out).toEqual([{ feedUrl: url, title: 'Direct' }]);
  });

  test('extracts multiple <link rel="alternate"> candidates from a homepage', async () => {
    const url = 'https://blog.example/';
    responses.set(
      url,
      html(
        '<html><head>' +
          '<link rel="alternate" type="application/rss+xml" href="/rss.xml" title="RSS" />' +
          '<link rel="alternate" type="application/atom+xml" href="https://blog.example/atom" title="Atom" />' +
          '</head><body>hi</body></html>',
      ),
    );
    const out = await discoverFeedCandidates(url);
    expect(out).toHaveLength(2);
    expect(out.map((c) => c.feedUrl)).toEqual([
      'https://blog.example/rss.xml',
      'https://blog.example/atom',
    ]);
    expect(out.map((c) => c.title)).toEqual(['RSS', 'Atom']);
  });

  test('resolves a single homepage link candidate to an absolute URL', async () => {
    const url = 'https://blog.example/';
    responses.set(
      url,
      html('<link rel="alternate" type="application/rss+xml" href="/feed" title="Feed" />'),
    );
    const out = await discoverFeedCandidates(url);
    expect(out).toEqual([{ feedUrl: 'https://blog.example/feed', title: 'Feed' }]);
  });

  test('resolves alternate links against the final redirect URL', async () => {
    const url = 'https://old.example/';
    const finalUrl = 'https://new.example/blog/';
    responses.set(url, {
      ...html('<link rel="alternate" type="application/rss+xml" href="feed.xml" title="Feed" />'),
      finalUrl,
    });
    const feedUrl = 'https://new.example/blog/feed.xml';
    responses.set(feedUrl, {
      headers: { 'content-type': 'application/rss+xml' },
      body: RSS('Redirected'),
    });
    expect(await discoverFeedCandidates(url)).toEqual([{ feedUrl, title: 'Feed' }]);
  });

  test('returns the final URL for a redirected direct feed', async () => {
    const url = 'https://old.example/feed';
    const finalUrl = 'https://new.example/feed.xml';
    responses.set(url, {
      headers: { 'content-type': 'application/rss+xml' },
      body: RSS('Redirected'),
      finalUrl,
    });
    expect(await discoverFeedCandidates(url)).toEqual([{ feedUrl: finalUrl, title: 'Redirected' }]);
  });

  test('falls back to probing common paths when no link tags exist', async () => {
    const url = 'https://nolinks.example/';
    responses.set(url, html('<html><head></head><body>no feeds here</body></html>'));
    responses.set('https://nolinks.example/feed', {
      headers: { 'content-type': 'application/rss+xml' },
      body: RSS('Probed'),
    });
    const out = await discoverFeedCandidates(url);
    expect(out).toEqual([{ feedUrl: 'https://nolinks.example/feed', title: 'Probed' }]);
  });

  test('returns empty when nothing is discoverable', async () => {
    const url = 'https://empty.example/';
    responses.set(url, html('<html><head></head><body>nothing</body></html>'));
    const out = await discoverFeedCandidates(url);
    expect(out).toEqual([]);
  });

  test('skips alternate links with non-HTTP schemes or credentials', async () => {
    const url = 'https://links.example/';
    const feedUrl = 'https://links.example/safe.xml';
    responses.set(
      url,
      html(
        '<html><head>' +
          '<link rel="alternate" type="application/rss+xml" href="javascript:alert(1)">' +
          '<link rel="alternate" type="application/rss+xml" href="https://user:pass@evil.example/feed.xml">' +
          '<link rel="alternate" type="application/rss+xml" href="/safe.xml" title="Safe">' +
          '</head></html>',
      ),
    );
    responses.set(feedUrl, {
      headers: { 'content-type': 'application/rss+xml' },
      body: RSS('Safe'),
    });

    expect(await discoverFeedCandidates(url)).toEqual([{ feedUrl, title: 'Safe' }]);
  });

  test('rejects a direct candidate with credentials', async () => {
    vi.mocked(request).mockClear();
    expect(await discoverFeedCandidates('https://user:pass@site.example/feed.xml')).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  test('returns empty for an unreachable host (no throw)', async () => {
    const out = await discoverFeedCandidates('https://down.example/');
    expect(out).toEqual([]);
  });

  test('returns empty for an internal IP literal without fetching', async () => {
    vi.mocked(request).mockClear();
    expect(await discoverFeedCandidates('http://127.0.0.1:18099/')).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  test('rejects an oversized homepage body without probing fallbacks', async () => {
    const url = 'https://huge.example/';
    responses.set(url, html('x'.repeat(FEED_FETCH_LIMITS.feedBytes + 1)));
    vi.mocked(request).mockClear();
    expect(await discoverFeedCandidates(url)).toEqual([]);
    expect(vi.mocked(request)).toHaveBeenCalledTimes(1);
  });

  test('accepts a large feed that polling would accept', async () => {
    const url = 'https://podcast.example/feed.xml';
    const padding = `<!--${'x'.repeat(6 * 1024 * 1024)}-->`;
    responses.set(url, {
      headers: { 'content-type': 'application/rss+xml' },
      body: RSS('Big podcast').replace('<item>', `${padding}<item>`),
    });
    expect(await discoverFeedCandidates(url)).toEqual([{ feedUrl: url, title: 'Big podcast' }]);
  });
});

// SPEC-023: social profiles are feeds too.
describe('socialFeedProbes', () => {
  test.each([
    [
      'https://bsky.app/profile/somebody.bsky.social',
      'https://bsky.app/profile/somebody.bsky.social/rss',
    ],
    [
      'https://bsky.app/profile/somebody.bsky.social/',
      'https://bsky.app/profile/somebody.bsky.social/rss',
    ],
    [
      'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur',
      'https://bsky.app/profile/did:plc:z72i7hdynmk6r22z27h6tvur/rss',
    ],
    ['https://hachyderm.io/@someone', 'https://hachyderm.io/@someone.rss'],
    ['https://hachyderm.io/@someone/', 'https://hachyderm.io/@someone.rss'],
    ['https://Social.Example.ORG/@Some_One', 'https://social.example.org/@Some_One.rss'],
    // Medium serves its own feed path; its profile page is 403 to non-browsers.
    ['https://medium.com/@writer', 'https://medium.com/feed/@writer'],
    ['https://www.medium.com/@writer/', 'https://medium.com/feed/@writer'],
  ])('%s -> %s', (input, probe) => {
    expect(socialFeedProbes(input)).toEqual([probe]);
  });

  test.each([
    'https://hachyderm.io/@someone/posts',
    'https://hachyderm.io/@someone@mastodon.social',
    'https://bsky.app/profile/x/feed',
    'https://bsky.app/profile/x/post/abc',
    'https://bsky.app/',
    'https://medium.com/some-publication',
    'https://blog.example/',
    'https://blog.example/about',
    'ftp://host/@user',
    'not a url',
    '',
  ])('no probe for %s', (input) => {
    expect(socialFeedProbes(input)).toEqual([]);
  });
});

describe('discoverFeedCandidates with social profiles', () => {
  const requested = () => vi.mocked(request).mock.calls.map(([u]) => String(u));
  // A block body: a function returned from beforeEach runs as a teardown.
  beforeEach(() => {
    vi.mocked(request).mockClear();
  });

  test('a Bluesky profile discovers exactly its /rss feed', async () => {
    const feed = 'https://bsky.app/profile/somebody.bsky.social/rss';
    responses.set(feed, {
      headers: { 'content-type': 'application/rss+xml' },
      body: RSS('@somebody.bsky.social'),
    });
    const out = await discoverFeedCandidates('https://bsky.app/profile/somebody.bsky.social');
    expect(out).toEqual([{ feedUrl: feed, title: '@somebody.bsky.social' }]);
  });

  test('a Mastodon profile discovers <profile>.rss with one request, and never fetches the HTML', async () => {
    responses.set('https://hachyderm.io/@someone.rss', { body: RSS('Someone') });
    responses.set('https://hachyderm.io/@someone', html('<html>big profile page</html>'));
    const out = await discoverFeedCandidates('https://hachyderm.io/@someone');
    expect(out).toEqual([{ feedUrl: 'https://hachyderm.io/@someone.rss', title: 'Someone' }]);
    expect(requested()).toEqual(['https://hachyderm.io/@someone.rss']);
  });

  test('a /@user URL whose .rss 404s falls back to generic discovery', async () => {
    responses.set('https://writing.example/@writer.rss', { statusCode: 404, body: 'Not found' });
    responses.set(
      'https://writing.example/@writer',
      html(
        '<link rel="alternate" type="application/rss+xml" title="RSS" href="https://writing.example/feed/@writer">',
      ),
    );
    const out = await discoverFeedCandidates('https://writing.example/@writer');
    expect(out).toEqual([{ feedUrl: 'https://writing.example/feed/@writer', title: 'RSS' }]);
  });

  test('a Medium profile finds medium.com/feed/@user, without the 403 profile page', async () => {
    responses.set('https://medium.com/feed/@writer', { body: RSS('Stories by Writer on Medium') });
    responses.set('https://medium.com/@writer', { statusCode: 403, body: '<html>blocked</html>' });
    const out = await discoverFeedCandidates('https://medium.com/@writer');
    expect(out).toEqual([
      { feedUrl: 'https://medium.com/feed/@writer', title: 'Stories by Writer on Medium' },
    ]);
    expect(requested()).toEqual(['https://medium.com/feed/@writer']);
  });

  test('a probe that answers with HTML, not a feed, also falls back', async () => {
    responses.set('https://misskey.example/@user.rss', html('<html>app shell</html>'));
    responses.set(
      'https://misskey.example/@user',
      html('<link rel="alternate" type="application/atom+xml" href="/@user.atom">'),
    );
    const out = await discoverFeedCandidates('https://misskey.example/@user');
    expect(out).toEqual([{ feedUrl: 'https://misskey.example/@user.atom', title: null }]);
  });

  test('a YouTube channel page resolves through its <link rel="alternate"> (regression pin)', async () => {
    const page = 'https://www.youtube.com/@SomeChannel';
    // The probe is tried first (the path is /@handle) and misses.
    responses.set('https://www.youtube.com/@SomeChannel.rss', { statusCode: 404 });
    responses.set(
      page,
      html(
        '<html><head><link rel="alternate" type="application/rss+xml" title="RSS" ' +
          'href="https://www.youtube.com/feeds/videos.xml?channel_id=UC123"></head></html>',
      ),
    );
    const out = await discoverFeedCandidates(page);
    expect(out).toEqual([
      { feedUrl: 'https://www.youtube.com/feeds/videos.xml?channel_id=UC123', title: 'RSS' },
    ]);
  });

  test('a YouTube /channel/ URL makes no probe at all', async () => {
    const page = 'https://www.youtube.com/channel/UC123';
    responses.set(
      page,
      html(
        '<link rel="alternate" type="application/rss+xml" href="https://www.youtube.com/feeds/videos.xml?channel_id=UC123">',
      ),
    );
    await discoverFeedCandidates(page);
    expect(requested()[0]).toBe(page);
  });
});

describe('feedArticleRows text coercion', () => {
  // rss-parser returns objects for xhtml/html Atom fields; those must never
  // reach a text column (they broke the whole insert -> feeds imported empty).
  test('flattens xhtml/object titles and Atom author objects to strings', () => {
    const parsed = {
      link: 'https://ex.com',
      items: [
        {
          id: 'g1',
          link: 'https://ex.com/1',
          title: { $: { type: 'xhtml' }, div: [{ _: 'Hello World', $: {} }] },
          isoDate: '2026-01-01T00:00:00.000Z',
        },
        // A title-less note (empty xhtml div, attributes only) -> null title.
        {
          id: 'g2',
          link: 'https://ex.com/2',
          title: { $: { type: 'xhtml' }, div: [{ $: { class: 'x' } }] },
        },
        // Atom <author> object -> its name.
        {
          id: 'g3',
          link: 'https://ex.com/3',
          title: 'plain',
          author: { name: 'Jane', email: 'j@x.com' },
        },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];

    const rows = feedArticleRows('feed-1', parsed);
    expect(rows).toHaveLength(3);
    expect(rows[0]!.title).toBe('Hello World');
    expect(rows[1]!.title).toBeNull();
    expect(rows[2]!.author).toBe('Jane');
    // Nothing bound to a text column is ever a non-string object.
    for (const r of rows) {
      for (const v of [r.title, r.author, r.guid, r.url, r.summary, r.contentHtml]) {
        expect(v === null || typeof v === 'string').toBe(true);
      }
    }
  });

  // An Atom <summary type="html"> with no <content> (simonwillison.net) comes
  // back from rss-parser as raw markup and no contentSnippet.
  test('stores an HTML Atom summary as plain, decoded text', () => {
    const parsed = {
      link: 'https://ex.com',
      items: [
        {
          id: 'g1',
          link: 'https://ex.com/1',
          title: 't',
          summary:
            '<p><a href="https://x.example">Tom &amp; Jerry</a> said hi.</p><h4>Next</h4>' +
            '<pre><span class="pl-k">from</span> x</pre><script>bad()</script>',
        },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];

    expect(feedArticleRows('feed-1', parsed)[0]!.summary).toBe('Tom & Jerry said hi. Next from x');
  });

  // #47: with no body, that HTML summary is the body, sanitized.
  test('uses an HTML summary as the sanitized body when there is no content', () => {
    const parsed = {
      link: 'https://ex.com',
      items: [
        {
          id: 'g1',
          link: 'https://ex.com/1',
          title: 't',
          summary: '<p><a href="/tom">Tom</a> said <em>hi</em>.</p><script>bad()</script>',
        },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];

    const row = feedArticleRows('feed-1', parsed)[0]!;
    expect(row.contentHtml).toContain('<em>hi</em>');
    expect(row.contentHtml).toContain('href="https://ex.com/tom"');
    expect(row.contentHtml).not.toContain('script');
    // The card text stays plain.
    expect(row.summary).toBe('Tom said hi.');
  });

  test('a real body wins over an HTML summary', () => {
    const parsed = {
      link: 'https://ex.com',
      items: [
        {
          id: 'g1',
          link: 'https://ex.com/1',
          title: 't',
          content: '<p>Body</p>',
          summary: '<p>Teaser</p>',
        },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];

    expect(feedArticleRows('feed-1', parsed)[0]!.contentHtml).toBe('<p>Body</p>');
  });

  test('a plain-text summary does not become a body', () => {
    const parsed = {
      link: 'https://ex.com',
      items: [
        {
          id: 'g1',
          link: 'https://ex.com/1',
          title: 't',
          contentSnippet: 'Just text.',
          summary: 'Just text.',
        },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];

    const row = feedArticleRows('feed-1', parsed)[0]!;
    expect(row.contentHtml).toBeNull();
    expect(row.summary).toBe('Just text.');
  });

  test('keeps a plain-text contentSnippet as is, even with a stray "<"', () => {
    const parsed = {
      link: 'https://ex.com',
      items: [
        { id: 'g1', link: 'https://ex.com/1', title: 't', contentSnippet: 'use <div> when 5 < 6' },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];

    expect(feedArticleRows('feed-1', parsed)[0]!.summary).toBe('use <div> when 5 < 6');
  });
});

describe('feedArticleRows URL safety', () => {
  const parseItems = (items: unknown[], link?: string) =>
    ({ link, items }) as unknown as Parameters<typeof feedArticleRows>[1];

  test.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<h1>x</h1>',
    'vbscript:msgbox(1)',
    'ftp://files.example/post',
    'https://user:pass@example.com/post',
  ])('drops unsafe item link %j', (link) => {
    const rows = feedArticleRows(
      'feed-1',
      parseItems([{ id: 'g1', link, title: 't' }], 'https://site.example'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.url).toBeNull();
  });

  test('keeps http and https item links', () => {
    const rows = feedArticleRows(
      'feed-1',
      parseItems([
        { id: 'g1', link: 'http://site.example/a', title: 'a' },
        { id: 'g2', link: 'https://site.example/b', title: 'b' },
      ]),
    );
    expect(rows.map((r) => r.url)).toEqual(['http://site.example/a', 'https://site.example/b']);
  });

  test('trims whitespace around item links', () => {
    const rows = feedArticleRows(
      'feed-1',
      parseItems(
        [
          { id: 'g1', link: '\n https://site.example/post \n', title: 'a' },
          { id: 'g2', link: ' /relative ', title: 'b' },
        ],
        'https://site.example',
      ),
    );
    expect(rows.map((r) => r.url)).toEqual([
      'https://site.example/post',
      'https://site.example/relative',
    ]);
  });

  test('resolves a relative item link against the feed site link', () => {
    const rows = feedArticleRows(
      'feed-1',
      parseItems(
        [{ id: 'g1', link: '/post/1', title: 't', summary: '<p><a href="next">n</a></p>' }],
        'https://site.example',
      ),
    );
    expect(rows[0]!.url).toBe('https://site.example/post/1');
    expect(rows[0]!.contentHtml).toContain('href="https://site.example/post/next"');
  });

  test('does not use an unsafe site link as the HTML base', () => {
    const rows = feedArticleRows(
      'feed-1',
      parseItems(
        [{ id: 'g1', link: '/post/1', title: 't', summary: '<p><a href="next">n</a></p>' }],
        'javascript:alert(1)',
      ),
    );
    expect(rows[0]!.url).toBeNull();
    expect(rows[0]!.contentHtml).not.toContain('javascript:');
    expect(rows[0]!.contentHtml).not.toContain('href=');
  });

  test('drops private hosts from stored links, images, and media', () => {
    const rows = feedArticleRows(
      'feed-1',
      parseItems(
        [
          {
            id: 'g1',
            link: 'http://169.254.169.254/latest/meta-data/',
            title: 't',
            content:
              '<p><img src="http://127.0.0.1/p.png"><a href="http://localhost/admin">x</a></p>',
            summary: '<img src="http://192.168.1.1/card.jpg">',
            enclosure: { url: 'http://[::1]/a.mp3', type: 'audio/mpeg' },
            'media:content': { $: { url: 'http://10.0.0.5/t.jpg' } },
          },
        ],
        'http://127.0.0.1:8080/',
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.url).toBeNull();
    expect(rows[0]!.imageUrl).toBeNull();
    expect(rows[0]!.enclosureUrl).toBeNull();
    expect(rows[0]!.enclosureType).toBeNull();
    expect(rows[0]!.contentHtml).not.toMatch(/127\.0\.0\.1|localhost/);
  });
});

describe('feedArticleRows limits', () => {
  test('caps the item count and text field lengths', () => {
    const items = Array.from({ length: FEED_FETCH_LIMITS.items + 25 }, (_, i) =>
      i === 0
        ? {
            guid: 'g0',
            link: 'https://ex.com/0',
            title: 't'.repeat(FEED_FETCH_LIMITS.titleChars + 100),
            creator: 'a'.repeat(FEED_FETCH_LIMITS.authorChars + 100),
            summary: 's'.repeat(FEED_FETCH_LIMITS.summaryChars + 100),
            content: 'b'.repeat(FEED_FETCH_LIMITS.contentHtmlChars + 1000),
          }
        : { guid: `g${i}`, link: `https://ex.com/${i}`, title: `Item ${i}` },
    );
    const parsed = {
      link: 'https://ex.com',
      items,
    } as unknown as Parameters<typeof feedArticleRows>[1];

    const rows = feedArticleRows('feed-1', parsed);
    expect(rows).toHaveLength(FEED_FETCH_LIMITS.items);
    expect(rows[0]!.title).toHaveLength(FEED_FETCH_LIMITS.titleChars);
    expect(rows[0]!.author).toHaveLength(FEED_FETCH_LIMITS.authorChars);
    expect(rows[0]!.summary).toHaveLength(FEED_FETCH_LIMITS.summaryChars);
    expect(rows[0]!.contentHtml!.length).toBeLessThanOrEqual(FEED_FETCH_LIMITS.contentHtmlChars);
    expect(rows[0]!.contentText!.length).toBeLessThanOrEqual(FEED_FETCH_LIMITS.contentTextChars);
  });

  const rowsOf = (items: object[]) =>
    feedArticleRows('feed-1', { link: 'https://ex.com', items } as unknown as Parameters<
      typeof feedArticleRows
    >[1]);

  test('keeps the newest items of a feed that lists the oldest first', () => {
    const extra = 25;
    const start = Date.UTC(2020, 0, 1);
    const rows = rowsOf(
      Array.from({ length: FEED_FETCH_LIMITS.items + extra }, (_, i) => ({
        guid: `g${i}`,
        isoDate: new Date(start + i * 86_400_000).toISOString(),
      })),
    );
    expect(rows).toHaveLength(FEED_FETCH_LIMITS.items);
    // The oldest are dropped, and the rest stay in feed order.
    expect(rows[0]!.guid).toBe(`g${extra}`);
    expect(rows.at(-1)!.guid).toBe(`g${FEED_FETCH_LIMITS.items + extra - 1}`);
  });

  test('keeps the first items when none has a date', () => {
    const rows = rowsOf(
      Array.from({ length: FEED_FETCH_LIMITS.items + 25 }, (_, i) => ({ guid: `g${i}` })),
    );
    expect(rows[0]!.guid).toBe('g0');
    expect(rows.at(-1)!.guid).toBe(`g${FEED_FETCH_LIMITS.items - 1}`);
  });

  test('keeps the text after a large inline image', () => {
    const image = `<img src="data:image/png;base64,${'A'.repeat(FEED_FETCH_LIMITS.contentHtmlChars)}">`;
    const [row] = rowsOf([{ guid: 'g', content: `<p>Before</p>${image}<p>After the image</p>` }]);
    expect(row!.contentHtml).toContain('After the image');
    expect(row!.contentText).toContain('After the image');
  });

  test('keeps a long plain-text summary when it is the whole article', () => {
    const summary = `${'word '.repeat(2000)}the end`;
    expect(summary.length).toBeGreaterThan(FEED_FETCH_LIMITS.summaryChars);
    const [row] = rowsOf([{ guid: 'g', summary }]);
    expect(row!.contentHtml ?? null).toBeNull();
    expect(row!.summary).toMatch(/the end$/);
    expect(row!.contentText).toMatch(/the end$/);
  });

  test('keeps one row per duplicate guid', () => {
    const rows = rowsOf([
      { guid: 'dup', title: 'First' },
      { guid: 'dup', title: 'Second' },
      { guid: 'other', title: 'Other' },
    ]);
    expect(rows.map((r) => r.guid)).toEqual(['dup', 'other']);
    expect(rows[0]!.title).toBe('First');
  });

  test('gives long ids that differ only at the end different keys', () => {
    const long = 'x'.repeat(FEED_FETCH_LIMITS.guidBytes);
    const items = [{ guid: `${long}1` }, { guid: `${long}2` }, { guid: long }];
    const guids = rowsOf(items).map((r) => r.guid);
    expect(new Set(guids).size).toBe(3);
    for (const guid of guids) {
      expect(Buffer.byteLength(guid)).toBeLessThanOrEqual(FEED_FETCH_LIMITS.guidBytes);
    }
    expect(guids[2]).toBe(long); // at the limit: kept as it is
    expect(rowsOf(items).map((r) => r.guid)).toEqual(guids); // the same on every poll
  });
});

describe('normalizeFeedUrl', () => {
  test('strips a trailing slash from a path (the day2cloud duplicate)', () => {
    expect(normalizeFeedUrl('https://feeds.packetpushers.net/day2cloud/')).toBe(
      'https://feeds.packetpushers.net/day2cloud',
    );
    expect(normalizeFeedUrl('https://feeds.packetpushers.net/day2cloud')).toBe(
      'https://feeds.packetpushers.net/day2cloud',
    );
  });

  test('collapses root-URL variants to one form', () => {
    expect(normalizeFeedUrl('https://example.com')).toBe(normalizeFeedUrl('https://example.com/'));
  });

  test('lowercases the host, drops fragments and default ports, keeps the query', () => {
    expect(normalizeFeedUrl('https://Example.COM:443/Feed?a=1#frag')).toBe(
      'https://example.com/Feed?a=1',
    );
    expect(normalizeFeedUrl('https://www.youtube.com/feeds/videos.xml?channel_id=UC1')).toBe(
      'https://www.youtube.com/feeds/videos.xml?channel_id=UC1',
    );
  });

  test('does not upgrade http to https or touch unparseable input', () => {
    expect(normalizeFeedUrl('http://example.com/feed/')).toBe('http://example.com/feed');
    expect(normalizeFeedUrl('  not a url  ')).toBe('not a url');
    expect(normalizeFeedUrl('ftp://example.com/feed/')).toBe('ftp://example.com/feed/');
  });
});

describe('extractEnclosure', () => {
  const base = 'https://pod.example/ep1';

  test('keeps a declared audio enclosure and lowercases its type', () => {
    const out = extractEnclosure(
      { enclosure: { url: 'https://cdn.example/ep1.mp3', type: 'Audio/MPEG' } },
      base,
    );
    expect(out).toEqual({ url: 'https://cdn.example/ep1.mp3', type: 'audio/mpeg' });
  });

  test('keeps a video enclosure and resolves a relative URL against the item', () => {
    const out = extractEnclosure({ enclosure: { url: '/media/ep1.mp4', type: 'video/mp4' } }, base);
    expect(out).toEqual({ url: 'https://pod.example/media/ep1.mp4', type: 'video/mp4' });
  });

  test('rejects image enclosures (those feed the thumbnail picker instead)', () => {
    expect(
      extractEnclosure({ enclosure: { url: 'https://x.example/a.jpg', type: 'image/jpeg' } }, base),
    ).toBeNull();
  });

  test('rejects missing/undeclared types and non-http schemes', () => {
    expect(extractEnclosure({ enclosure: { url: 'https://x.example/a.mp3' } }, base)).toBeNull();
    expect(
      extractEnclosure({ enclosure: { url: 'ftp://x.example/a.mp3', type: 'audio/mpeg' } }, base),
    ).toBeNull();
    expect(extractEnclosure({}, base)).toBeNull();
  });

  test('flows into feedArticleRows rows', () => {
    const parsed = {
      link: 'https://pod.example',
      items: [
        {
          id: 'ep1',
          link: 'https://pod.example/ep1',
          title: 'Episode 1',
          enclosure: { url: 'https://cdn.example/ep1.mp3', type: 'audio/mpeg' },
        },
        { id: 'post', link: 'https://pod.example/post', title: 'Plain post' },
      ],
    } as unknown as Parameters<typeof feedArticleRows>[1];
    const rows = feedArticleRows('feed-1', parsed);
    expect(rows[0]!.enclosureUrl).toBe('https://cdn.example/ep1.mp3');
    expect(rows[0]!.enclosureType).toBe('audio/mpeg');
    expect(rows[1]!.enclosureUrl).toBeNull();
    expect(rows[1]!.enclosureType).toBeNull();
  });
});

describe('resolveFavicon', () => {
  test('resolves a relative <link rel="icon"> against the site URL', () => {
    const out = resolveFavicon(
      'https://site.example/blog',
      '<link rel="icon" href="/favicon-32.png">',
    );
    expect(out).toBe('https://site.example/favicon-32.png');
  });

  test('keeps an absolute icon href', () => {
    const out = resolveFavicon(
      'https://site.example',
      '<link rel="shortcut icon" href="https://cdn.example/i.ico">',
    );
    expect(out).toBe('https://cdn.example/i.ico');
  });

  test('uses apple-touch-icon when no plain icon link is present', () => {
    const out = resolveFavicon(
      'https://site.example',
      '<link rel="apple-touch-icon" href="/touch.png">',
    );
    expect(out).toBe('https://site.example/touch.png');
  });

  test('falls back to /favicon.ico when no link tag matches', () => {
    expect(resolveFavicon('https://site.example/x', '<html><head></head></html>')).toBe(
      'https://site.example/favicon.ico',
    );
    expect(resolveFavicon('https://site.example')).toBe('https://site.example/favicon.ico');
  });

  test('rejects an unsafe site URL and falls back for an unsafe icon href', () => {
    expect(resolveFavicon('javascript:alert(1)')).toBeNull();
    expect(resolveFavicon('data:text/html,<h1>x</h1>')).toBeNull();
    expect(resolveFavicon('http://127.0.0.1:8080/')).toBeNull();
    expect(resolveFavicon('http://localhost/')).toBeNull();
    expect(
      resolveFavicon('https://site.example', '<link rel="icon" href="javascript:alert(1)">'),
    ).toBe('https://site.example/favicon.ico');
    expect(
      resolveFavicon('https://site.example', '<link rel="icon" href="data:image/png;base64,AAAA">'),
    ).toBe('https://site.example/favicon.ico');
    expect(
      resolveFavicon('https://site.example', '<link rel="icon" href="http://10.0.0.5/i.ico">'),
    ).toBe('https://site.example/favicon.ico');
  });
});

describe('fetchAndParseFeed', () => {
  test('treats an unfollowed 3xx response as an error', async () => {
    const url = 'https://site.example/redirected-feed';
    responses.set(url, {
      statusCode: 302,
      headers: { location: 'https://other.example/feed.xml' },
      body: RSS('Not parsed'),
    });
    await expect(fetchAndParseFeed(url)).rejects.toThrow('HTTP 302');
  });

  test('reports not-modified on a 304 response', async () => {
    const url = 'https://site.example/feed';
    responses.set(url, { statusCode: 304 });
    const result = await fetchAndParseFeed(url, { etag: 'abc' });
    expect(result).toEqual({ status: 'not-modified' });
  });

  test('parses an Atom feed even when one entry has a malformed date', async () => {
    const url = 'https://site.example/atom-bad-date';
    const atom = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Bad dates</title>
  <link href="https://site.example"/>
  <updated>2026-01-04T00:00:00Z</updated>
  <entry>
    <id>tag:site.example,1</id>
    <title>Bad published</title>
    <link href="https://site.example/1"/>
    <published>not-a-date</published>
    <updated>2026-01-03T00:00:00Z</updated>
    <content>one</content>
  </entry>
  <entry>
    <id>tag:site.example,2</id>
    <title>Bad updated</title>
    <link href="https://site.example/2"/>
    <updated>also-bad</updated>
    <content>two</content>
  </entry>
  <entry>
    <id>tag:site.example,3</id>
    <title>Good</title>
    <link href="https://site.example/3"/>
    <published>2026-01-01T12:00:00Z</published>
    <content>three</content>
  </entry>
</feed>`;
    responses.set(url, { headers: { 'content-type': 'application/atom+xml' }, body: atom });
    const result = await fetchAndParseFeed(url);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.parsed.items).toHaveLength(3);
      expect(result.parsed.items[0]!.title).toBe('Bad published');
      expect(result.parsed.items[0]!.isoDate).toBe('2026-01-03T00:00:00.000Z');
      expect(result.parsed.items[1]!.title).toBe('Bad updated');
      expect(result.parsed.items[1]!.isoDate).toBeUndefined();
      expect(result.parsed.items[2]!.isoDate).toBe('2026-01-01T12:00:00.000Z');
    }
  });

  test('resolves WebSub links against the final feed URL after redirects', async () => {
    const url = 'https://old.example/feed';
    const finalUrl = 'https://new.example/blog/feed.xml';
    responses.set(url, {
      headers: { 'content-type': 'application/atom+xml' },
      finalUrl,
      body:
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">' +
        '<title>T</title><link rel="hub" href="hub"/></feed>',
    });
    const result = await fetchAndParseFeed(url);
    expect(result).toMatchObject({
      status: 'ok',
      hubUrl: 'https://new.example/blog/hub',
      topicUrl: finalUrl,
    });
  });

  test('parses a 200 feed and returns caching headers', async () => {
    const url = 'https://site.example/feed';
    responses.set(url, {
      headers: { 'content-type': 'application/rss+xml', etag: 'W/"1"', 'last-modified': 'Mon' },
      body: RSS('Ok Feed'),
    });
    const result = await fetchAndParseFeed(url);
    expect(result.status).toBe('ok');
    if (result.status === 'ok') {
      expect(result.parsed.title).toBe('Ok Feed');
      expect(result.etag).toBe('W/"1"');
      expect(result.lastModified).toBe('Mon');
    }
  });

  test('throws on an HTTP error status', async () => {
    const url = 'https://site.example/feed';
    responses.set(url, { statusCode: 500 });
    await expect(fetchAndParseFeed(url)).rejects.toThrow('HTTP 500');
  });

  test('rejects a feed body over the size limit', async () => {
    const url = 'https://site.example/huge';
    responses.set(url, { body: 'x'.repeat(FEED_FETCH_LIMITS.feedBytes + 1) });
    await expect(fetchAndParseFeed(url)).rejects.toBeInstanceOf(ResponseTooLargeError);
  });
});
