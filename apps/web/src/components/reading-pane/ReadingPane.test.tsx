import { DEFAULT_SETTINGS, type ArticleDetail, type Settings } from '@rss/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { api, ApiRequestError } from '@/lib/api';
import { ReadingPane } from './ReadingPane';

// Everything the pane needs is seeded into the cache; no request ever settles.
vi.mock('@/lib/api', () => ({
  api: vi.fn(() => new Promise(() => {})),
  ApiRequestError: class ApiRequestError extends Error {},
}));

const changelogItem = {
  id: 'a1',
  title: '2.1.281',
  author: null,
  url: 'https://code.claude.com/docs/en/changelog#2-1-281',
  contentHtml: '<ul><li>Fixed a bug</li></ul>',
  summary: null,
  publishedAt: null,
  readableHtml: null,
  readableFetchedAt: null,
  enclosureUrl: null,
  enclosureType: null,
  feed: { id: 'f1', title: 'Claude Code', siteUrl: null, faviconUrl: null },
  read: true,
  starred: false,
  shared: false,
  shareNote: null,
} as ArticleDetail;

function renderPane(
  settings: Partial<Settings> = {},
  articleView: string | null = null,
  article: Partial<ArticleDetail> = {},
) {
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false } },
  });
  qc.setQueryData(['article', 'a1'], { ...changelogItem, ...article });
  qc.setQueryData(['feeds'], { items: [{ feedId: 'f1', articleView }] });
  qc.setQueryData(['settings'], { ...DEFAULT_SETTINGS, ...settings });
  render(
    <QueryClientProvider client={qc}>
      <ReadingPane articleId="a1" />
    </QueryClientProvider>,
  );
}

const pressed = () => screen.getAllByRole('button', { pressed: true }).map((b) => b.textContent);

test('encodes the article id in API paths', async () => {
  vi.mocked(api).mockClear();
  resetApi();
  const qc = new QueryClient({
    defaultOptions: { queries: { staleTime: 0, retry: false } },
  });
  qc.setQueryData(['feeds'], { items: [] });
  qc.setQueryData(['settings'], DEFAULT_SETTINGS);
  render(
    <QueryClientProvider client={qc}>
      <ReadingPane articleId="..%2Fsettings?x=1#top" />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect(vi.mocked(api)).toHaveBeenCalledWith('/articles/..%252Fsettings%3Fx%3D1%23top'),
  );
  resetApi();
});

test('orders the switcher Feed, Extracted, Web', () => {
  renderPane();
  const names = screen
    .getAllByRole('button')
    .map((b) => b.textContent)
    .filter((t) => ['Feed', 'Extracted', 'Web'].includes(t ?? ''));
  expect(names).toEqual(['Feed', 'Extracted', 'Web']);
  // #48: the same name as in Settings and the feed dialog.
  expect(screen.getByRole('group', { name: 'Article view' })).toBeInTheDocument();
});

// On a phone the view switch and the actions do not fit in one row, and a row
// that does not wrap makes the whole article wider than the screen.
test('the view switch and the actions wrap on a narrow screen', () => {
  renderPane();
  const row = screen.getByRole('group', { name: 'Article view' }).parentElement!.parentElement!;
  expect(row).toHaveClass('flex', 'flex-wrap');
  expect(screen.getByRole('button', { name: 'Star' }).parentElement).toHaveClass('ml-auto');
});

// On a phone a fixed header takes half the screen: there the header scrolls
// away with the article. From md up it stays and only the body scrolls.
test('on a phone the header scrolls with the article; from md up only the body scrolls', () => {
  renderPane({ defaultArticleView: 'readable' });
  const body = screen.getByTestId('reading-column').parentElement!;
  const pane = body.parentElement!;
  expect(pane).toHaveClass('max-md:overflow-y-auto');
  expect(body).toHaveClass('max-md:flex-none', 'md:overflow-y-auto');
});

// Many sites forbid a frame with a response header, and the browser then shows
// an empty frame with no reason. The server checks; the pane says so.
function mockEmbeddable(answer: () => Promise<unknown>) {
  vi.mocked(api).mockImplementation(((path: string) =>
    path.endsWith('/embeddable') ? answer() : new Promise(() => {})) as typeof api);
}
const resetApi = () => vi.mocked(api).mockImplementation(() => new Promise(() => {}));
const WEB = { defaultArticleView: 'web' } as const;
const WITH_URL = { url: 'https://status.example.org/incidents/1' };

test('the Web view says when the site forbids a frame, with ways on', async () => {
  mockEmbeddable(() => Promise.resolve({ embeddable: false, reason: 'x-frame-options' }));
  renderPane(WEB, null, WITH_URL);
  expect(
    await screen.findByText('This site does not let other sites show its pages.'),
  ).toBeInTheDocument();
  expect(document.querySelector('iframe')).toBeNull();
  // The header has an "Open original" too; this is the one in the message.
  const blocked = screen.getByTestId('web-view-blocked');
  const original = blocked.querySelector('a')!;
  expect(original).toHaveAttribute('href', WITH_URL.url);
  expect(original).toHaveAttribute('target', '_blank');

  fireEvent.click(screen.getByRole('button', { name: 'Feed view' }));
  expect(pressed()).toEqual(['Feed']);
  resetApi();
});

test('the Web view shows the frame when the site allows it', async () => {
  mockEmbeddable(() => Promise.resolve({ embeddable: true, reason: null }));
  renderPane(WEB, null, WITH_URL);
  await act(async () => {});
  const frame = document.querySelector('iframe');
  expect(frame).toHaveAttribute('src', WITH_URL.url);
  expect(frame).toHaveAttribute('sandbox', 'allow-scripts allow-popups');
  expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  expect(screen.queryByTestId('web-view-blocked')).toBeNull();
  resetApi();
});

test('the Web view keeps the frame while the check runs, and when it fails', async () => {
  mockEmbeddable(() => Promise.reject(new Error('network')));
  renderPane(WEB, null, WITH_URL);
  expect(document.querySelector('iframe')).not.toBeNull(); // before any answer
  await act(async () => {});
  expect(document.querySelector('iframe')).not.toBeNull();
  resetApi();
});

test('the Web view keeps the header in place at every size', () => {
  renderPane({ defaultArticleView: 'web' });
  const header = screen.getByRole('heading', { level: 1 }).closest('.border-b')!;
  expect(header.parentElement).not.toHaveClass('max-md:overflow-y-auto');
});

test('Automatic is a real option and shows the resolved view as secondary text', () => {
  renderPane({ defaultArticleView: 'auto' });
  expect(pressed()).toEqual(['Auto (Feed)']);
  expect(screen.getByRole('button', { name: 'Auto (Feed)' })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  expect(screen.getByRole('button', { name: 'Feed' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByText('Fixed a bug')).toBeInTheDocument();
});

test('Automatic resolves to Extracted for a feed without a body', () => {
  renderPane({ defaultArticleView: 'auto' }, null, {
    url: 'https://example.com/post',
    contentHtml: null,
    readableHtml: '<p>Extracted body</p>',
    readableFetchedAt: '2026-09-26T00:00:00.000Z',
  });
  expect(pressed()).toEqual(['Auto (Extracted)']);
  expect(screen.getByRole('button', { name: 'Extracted' })).toHaveAttribute(
    'aria-pressed',
    'false',
  );
  expect(screen.getByText('Extracted body')).toBeInTheDocument();
});

test('a manual switch overrides Automatic and Auto restores it', () => {
  renderPane({ defaultArticleView: 'auto' });
  fireEvent.click(screen.getByRole('button', { name: 'Web' }));
  expect(pressed()).toEqual(['Web']);
  expect(screen.getByRole('button', { name: 'Auto' })).toHaveAttribute('aria-pressed', 'false');

  fireEvent.click(screen.getByRole('button', { name: 'Auto' }));
  expect(pressed()).toEqual(['Auto (Feed)']);
  expect(screen.getByRole('button', { name: 'Feed' })).toHaveAttribute('aria-pressed', 'false');
  expect(screen.getByText('Fixed a bug')).toBeInTheDocument();
});

test('a fixed default shows no Auto option', () => {
  renderPane({ defaultArticleView: 'simplified' });
  expect(pressed()).toEqual(['Extracted']);
  expect(screen.queryByRole('button', { name: /Auto/ })).not.toBeInTheDocument();
});

// #47: a summary is the article as the feed sends it, not a grey notice.
test('a summary-only item reads as body text, and offers Extracted and the original', () => {
  renderPane({ defaultArticleView: 'readable' }, null, {
    contentHtml: null,
    summary: 'The whole point of the post.',
    url: 'https://ex.com/post',
  });
  const body = screen.getByTestId('feed-summary');
  expect(body).toHaveClass('prose');
  expect(body).toHaveTextContent('The whole point of the post.');
  expect(screen.getByText('This feed sends only a summary.')).toBeInTheDocument();
  // One in the header, and one under the summary, where the reader ends up.
  const originals = screen.getAllByRole('link', { name: 'Open original' });
  expect(originals).toHaveLength(2);
  expect(originals[1]).toHaveAttribute('href', 'https://ex.com/post');
  expect(originals[1]).toHaveAttribute('target', '_blank');

  // Two "Extracted" buttons now: the switcher and the one under the summary.
  const extracted = screen.getAllByRole('button', { name: 'Extracted' });
  fireEvent.click(extracted[extracted.length - 1]!);
  expect(pressed()).toEqual(['Extracted']);
});

// #49: the article takes focus, so Space scrolls it at once.
test('the article body has focus once it opens, and shows the key hint', () => {
  renderPane({ defaultArticleView: 'readable' });
  const column = screen.getByTestId('reading-column');
  expect(document.activeElement).toBe(column.parentElement);
  expect(column.parentElement).toHaveAttribute('tabindex', '-1');
  expect(screen.getByTestId('key-hint')).toHaveTextContent('v open original');
});

test('the article does not take focus from a field the user is typing in', () => {
  const field = document.createElement('input');
  document.body.append(field);
  field.focus();
  renderPane();
  expect(document.activeElement).toBe(field);
  field.remove();
});

// SPEC-024: the Wayback Machine is one click away, and a star keeps a copy.
const WAYBACK = 'https://web.archive.org/web/https://code.claude.com/docs/en/changelog#2-1-281';

test('the header links to the Wayback Machine in a new tab', () => {
  renderPane({ defaultArticleView: 'readable' });
  const link = screen.getByRole('link', { name: 'Wayback' });
  expect(link).toHaveAttribute('href', WAYBACK);
  expect(link).toHaveAttribute('title', 'Find on the Wayback Machine');
  expect(link).toHaveAttribute('target', '_blank');
});

test('no Wayback link for an item with no URL', () => {
  renderPane({ defaultArticleView: 'readable' }, null, { url: null });
  expect(screen.queryByRole('link', { name: 'Wayback' })).toBeNull();
});

test('a failed extraction points at the Wayback Machine', () => {
  renderPane({ defaultArticleView: 'simplified' }, null, {
    readableHtml: null,
    readableFetchedAt: '2026-09-01T00:00:00Z',
  });
  expect(
    screen.getByText('Could not extract a clean version of this article.'),
  ).toBeInTheDocument();
  expect(screen.getByText(/The original may have moved or died/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Try the Wayback Machine.' })).toHaveAttribute(
    'href',
    WAYBACK,
  );
});

// A dropped /readable request is not a failed extraction.
function mockReadable(answer: () => Promise<unknown>) {
  vi.mocked(api).mockImplementation(((path: string) =>
    path.endsWith('/readable') ? answer() : new Promise(() => {})) as typeof api);
}

test('a dropped /readable request is tried again', async () => {
  let calls = 0;
  mockReadable(() =>
    ++calls === 1
      ? Promise.reject(new TypeError('Failed to fetch'))
      : Promise.resolve({
          ...changelogItem,
          readableHtml: '<p>Extracted on the second try.</p>',
          readableFetchedAt: '2026-10-01T00:00:00Z',
        }),
  );
  renderPane({ defaultArticleView: 'simplified' });
  expect(await screen.findByText('Extracted on the second try.')).toBeInTheDocument();
  expect(calls).toBe(2);
  vi.mocked(api).mockImplementation(() => new Promise(() => {}));
});

test('an error answer from the server for /readable is not tried again', async () => {
  let calls = 0;
  mockReadable(() => {
    calls++;
    return Promise.reject(new ApiRequestError(422, null));
  });
  renderPane({ defaultArticleView: 'simplified' });
  expect(
    await screen.findByText('Could not extract a clean version of this article.'),
  ).toBeInTheDocument();
  expect(calls).toBe(1);
  vi.mocked(api).mockImplementation(() => new Promise(() => {}));
});

test('an empty Feed view points at the Wayback Machine', () => {
  renderPane({ defaultArticleView: 'readable' }, null, { contentHtml: null, summary: null });
  expect(screen.getByText('No content in this item. Try the Web view.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Try the Wayback Machine.' })).toBeInTheDocument();
});

test('a stored copy shows in Extracted even offline, with no fetch', () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  renderPane({ defaultArticleView: 'simplified' }, null, {
    starred: true,
    readableHtml: '<p>Kept while the site was alive.</p>',
    readableFetchedAt: '2026-01-01T00:00:00Z',
  });
  expect(screen.getByText('Kept while the site was alive.')).toBeInTheDocument();
  vi.restoreAllMocks();
});

test('the star says it keeps a readable copy', () => {
  renderPane();
  expect(screen.getByRole('button', { name: 'Star' })).toHaveAttribute(
    'title',
    'Star (keeps a readable copy) (s)',
  );
});

test('a feed override beats an auto default and shows no Auto option', () => {
  renderPane({ defaultArticleView: 'auto' }, 'web');
  expect(pressed()).toEqual(['Web']);
  expect(screen.queryByRole('button', { name: /Auto/ })).not.toBeInTheDocument();
});
