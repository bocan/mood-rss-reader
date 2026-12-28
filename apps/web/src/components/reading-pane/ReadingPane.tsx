import {
  ARTICLE_VIEWS,
  type ArticleDetail,
  type ArticleEmbeddable,
  type ArticleView,
  type DefaultArticleView,
  type ReadingSize,
} from '@rss/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, ExternalLink, Landmark, Mail, MailOpen, Rss, Star } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ARTICLE_VIEW_LABELS, resolveAutoView } from '@/lib/article-view';
import { Button } from '@/components/ui/button';
import { api, ApiRequestError } from '@/lib/api';
import { useToggleArticleState } from '@/lib/articles';
import { useSubscriptions } from '@/lib/folders';
import { useOnlineStatus } from '@/lib/pwa';
import { proseSizeClass, readingColumnClass } from '@/lib/reading-format';
import { useSettings } from '@/lib/settings';
import { cn } from '@/lib/utils';
import { waybackUrl } from '@/lib/wayback';
import { ArticleHtml } from './ArticleHtml';
import { SharePopover } from './SharePopover';

const VIEW_TITLES: Record<ArticleView, string> = {
  readable: 'Feed view: the content the feed itself provides',
  simplified: 'Extracted view: a clean copy pulled from the original page',
  web: 'Web view: the original page',
};

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function formatDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : dateFmt.format(d);
}

export function ReadingPane({
  articleId,
  stepper,
  deferMarkRead = false,
}: {
  articleId: string;
  /** Previous / Next controls, shown with the article actions (#23). */
  stepper?: ReactNode;
  /**
   * The app opened this article, not the reader (list view opens the top
   * one): hold back the mark read on open. When it turns false (the reader
   * picks this article), the mark goes through as for any opening.
   */
  deferMarkRead?: boolean;
}) {
  const queryClient = useQueryClient();
  const { settings } = useSettings();
  const { data: feedsData } = useSubscriptions();
  const online = useOnlineStatus();

  const articlePath = `/articles/${encodeURIComponent(articleId)}`;
  const articleQuery = useQuery({
    queryKey: ['article', articleId],
    queryFn: () => api<ArticleDetail>(articlePath),
  });
  const article = articleQuery.data;

  // The view, in priority order: a manual pick on this article, the feed's
  // override (SPEC-018), the user default. When that resolves to 'auto', Auto
  // is a real switch option that chooses Feed or Extracted from what the feed
  // carries. The manual pick is keyed by article id, so it lapses when another
  // article opens.
  const [picked, setPicked] = useState<{ articleId: string; view: ArticleView } | null>(null);
  const manual = picked?.articleId === articleId ? picked.view : null;
  const override = feedsData?.items.find((s) => s.feedId === article?.feed.id)?.articleView ?? null;
  const fallback = settings.defaultArticleView;
  const base: DefaultArticleView = override ?? fallback;
  const autoAvailable = base === 'auto';
  const resolvedAuto: ArticleView = article ? resolveAutoView(article) : 'readable';
  const view: ArticleView = manual ?? (base === 'auto' ? resolvedAuto : base);
  const chosen: DefaultArticleView = manual ?? (base === 'auto' ? 'auto' : base);
  const viewOptions: readonly DefaultArticleView[] = autoAvailable
    ? ['auto', ...ARTICLE_VIEWS]
    : ARTICLE_VIEWS;
  const chooseView = (v: DefaultArticleView) => {
    // Picking Auto clears this article's manual override, returning to the
    // resolved Automatic choice.
    if (v === 'auto') {
      setPicked(null);
      return;
    }
    setPicked({ articleId, view: v });
  };

  // Extracted view: lazily extract once, only when never attempted before.
  const needsReadable = view === 'simplified' && !!article && article.readableFetchedAt === null;
  const readableQuery = useQuery({
    queryKey: ['article', articleId, 'readable'],
    queryFn: () => api<ArticleDetail>(`${articlePath}/readable`, { method: 'POST', body: {} }),
    enabled: needsReadable,
    staleTime: Infinity,
    // A request the browser dropped (wake from sleep, network change) is tried
    // again: the server completes the extraction anyway, so the retry is a
    // cache hit. An answer from the server (4xx/5xx) is final.
    retry: (failures, error) => !(error instanceof ApiRequestError) && failures < 3,
    retryDelay: (attempt) => Math.min(500 * 2 ** attempt, 4000),
  });
  useEffect(() => {
    if (readableQuery.data) queryClient.setQueryData(['article', articleId], readableQuery.data);
  }, [readableQuery.data, articleId, queryClient]);

  const refresh = useMutation({
    // The Extracted view shows its own "could not extract" state.
    meta: { inlineError: true },
    mutationFn: () =>
      api<ArticleDetail>(`${articlePath}/readable`, {
        method: 'POST',
        body: { refresh: true },
      }),
    onSuccess: (data) => queryClient.setQueryData(['article', articleId], data),
  });

  // Mark read on open, exactly once per opening, unless the user marks by hand
  // (settings.markReadOnOpen, #24). The ref guards against re-render re-fires,
  // so an article marked unread here stays unread while it stays open; the
  // pane is keyed by article, so opening it again starts fresh.
  const toggle = useToggleArticleState(articleId);
  const markedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (deferMarkRead) return;
    if (!settings.markReadOnOpen || !article || markedRef.current.has(article.id)) return;
    // Recorded on first sight even when already read, so a later Mark unread
    // (button, u, m) is never undone by this effect.
    markedRef.current.add(article.id);
    if (!article.read) toggle.mutate({ read: true });
  }, [article, toggle, settings.markReadOnOpen, deferMarkRead]);
  const toggleRead = () => {
    if (!article) return;
    markedRef.current.add(article.id);
    toggle.mutate({ read: !article.read });
  };

  // #49: move focus into the article once it shows, so the scroll keys act on
  // it. The pane is keyed by article, so this runs once per article. Never
  // take focus from a field the user is typing in.
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const loaded = article !== undefined;
  useEffect(() => {
    if (!loaded) return;
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      active.matches('input, textarea, select, [contenteditable="true"]')
    ) {
      return;
    }
    bodyRef.current?.focus({ preventScroll: true });
  }, [loaded]);

  if (articleQuery.isLoading) {
    return <div className="p-6 text-sm text-muted-foreground">Loading…</div>;
  }
  if (articleQuery.isError) {
    const notFound =
      articleQuery.error instanceof ApiRequestError && articleQuery.error.status === 404;
    // A network failure with no cached copy means this article was never opened
    // while online; say so plainly rather than implying it is broken.
    const offlineMiss = !online && !(articleQuery.error instanceof ApiRequestError);
    return (
      <div className="p-6 text-sm text-muted-foreground">
        {offlineMiss
          ? 'Not available offline. Open this article while online to read it later.'
          : notFound
            ? 'Article not found or you are not subscribed to its feed.'
            : 'Failed to load article.'}
      </div>
    );
  }
  if (!article) return null;

  // #41: the header and body share one centered column, so lines stay a
  // readable length at any window width.
  const column = readingColumnClass(settings.readingSize, settings.readingWidth);

  // On a phone the header scrolls away with the article, so the whole screen
  // is for reading: a fixed header there takes half of it. From md up the
  // header stays and only the body scrolls. The Web view keeps the header in
  // place at every size: its frame fills the space below and scrolls itself.
  const phoneScrollsAll = view !== 'web';

  return (
    <div className={cn('flex h-full flex-col', phoneScrollsAll && 'max-md:overflow-y-auto')}>
      <div className="border-b p-4 md:p-6">
        <div className={column}>
          <h1 className="font-serif text-[1.7rem] font-semibold leading-tight tracking-tight break-words">
            {article.title ?? '(untitled)'}
          </h1>
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <span className="flex items-center gap-1.5">
              {article.feed.faviconUrl ? (
                <img src={article.feed.faviconUrl} alt="" className="size-4 rounded-sm" />
              ) : (
                <Rss className="size-4" />
              )}
              {article.feed.title ?? article.feed.siteUrl ?? ''}
            </span>
            {article.author && <span>{article.author}</span>}
            {article.publishedAt && <span>{formatDate(article.publishedAt)}</span>}
            {article.url && (
              <a
                href={article.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                <ExternalLink className="size-3.5" /> Open original
              </a>
            )}
            {article.url && (
              <a
                href={waybackUrl(article.url)}
                target="_blank"
                rel="noopener noreferrer"
                title="Find on the Wayback Machine"
                className="inline-flex items-center gap-1 text-primary hover:underline"
              >
                <Landmark className="size-3.5" /> Wayback
              </a>
            )}
          </div>

          {/* Wraps on a phone: the view switch and the actions do not fit in
              one row there, and a row that does not wrap widens the page. */}
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div
                className="inline-flex rounded-md border p-0.5"
                role="group"
                aria-label="Article view"
              >
                {viewOptions.map((v) => {
                  const selected = chosen === v;
                  return (
                    <button
                      key={v}
                      onClick={() => chooseView(v)}
                      aria-pressed={selected}
                      title={
                        v === 'auto'
                          ? `Automatic: the reader picks Feed or Extracted from what the feed carries. Currently ${ARTICLE_VIEW_LABELS[view]}.`
                          : VIEW_TITLES[v]
                      }
                      className={cn(
                        'inline-flex items-center justify-center rounded px-3 py-1 text-sm pointer-coarse:min-h-[44px]',
                        selected
                          ? 'bg-primary text-primary-foreground'
                          : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {v === 'auto' ? 'Auto' : ARTICLE_VIEW_LABELS[v]}
                      {v === 'auto' && selected && (
                        <>
                          {' '}
                          <span className="text-[11px] font-normal opacity-80">
                            ({ARTICLE_VIEW_LABELS[view]})
                          </span>
                        </>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
            {/* ml-auto: still on the right when it wraps to its own row. */}
            <div className="ml-auto flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                className="pointer-coarse:size-11"
                aria-label={article.read ? 'Mark unread' : 'Mark read'}
                title={article.read ? 'Read. Mark unread (u)' : 'Unread. Mark read (m)'}
                onClick={toggleRead}
              >
                {article.read ? (
                  <MailOpen className="size-4" />
                ) : (
                  <Mail className="size-4 text-primary" />
                )}
              </Button>
              <SharePopover key={article.id} article={article} />
              <Button
                variant="ghost"
                size="icon"
                className="pointer-coarse:size-11"
                aria-label={article.starred ? 'Unstar' : 'Star'}
                // SPEC-024: say what a star does, so the contract is found.
                title={
                  article.starred
                    ? 'Starred: a readable copy is kept. Unstar (s)'
                    : 'Star (keeps a readable copy) (s)'
                }
                onClick={() => toggle.mutate({ starred: !article.starred })}
              >
                <Star className={cn('size-4', article.starred && 'fill-primary text-primary')} />
              </Button>
              {stepper}
            </div>
          </div>
        </div>
      </div>

      {article.enclosureUrl && <EnclosurePlayer article={article} />}

      <div
        ref={bodyRef}
        // Focus lands here when the article opens (#49), so Space, Page Down
        // and the arrows scroll it at once. j/k are page-wide keys and still
        // work. No ring: the focus is not from the keyboard.
        tabIndex={-1}
        className={cn(
          'outline-none',
          phoneScrollsAll
            ? 'p-4 max-md:flex-none md:min-h-0 md:flex-1 md:overflow-y-auto md:p-6'
            : 'min-h-0 flex-1',
        )}
      >
        {view === 'web' ? (
          <WebView
            article={article}
            online={online}
            onSwitchFeed={() => chooseView('readable')}
            onSwitchExtracted={() => chooseView('simplified')}
          />
        ) : (
          <div className={column} data-testid="reading-column">
            {view === 'readable' && (
              <FeedView
                article={article}
                size={settings.readingSize}
                onSwitchExtracted={() => chooseView('simplified')}
              />
            )}
            {view === 'simplified' && (
              <ExtractedView
                article={article}
                size={settings.readingSize}
                online={online}
                loading={readableQuery.isFetching}
                failed={readableQuery.isError}
                retrying={refresh.isPending}
                onRetry={() => refresh.mutate()}
                onSwitchReadable={() => chooseView('readable')}
              />
            )}
            <KeyHint />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Native player for the item's podcast/video enclosure. Sits between the
 * header and the article body so the episode stays playable in every view,
 * including while reading show notes or the original page.
 */
function EnclosurePlayer({ article }: { article: ArticleDetail }) {
  const url = article.enclosureUrl!;
  const isVideo = (article.enclosureType ?? '').startsWith('video/');
  const mediaLabel = `${isVideo ? 'Video' : 'Audio'} for ${article.title ?? 'this item'}`;
  return (
    <div className="border-b p-4 md:px-6">
      {isVideo ? (
        <video
          controls
          preload="metadata"
          src={url}
          aria-label={mediaLabel}
          className="max-h-96 w-full rounded-md bg-black"
        />
      ) : (
        <audio controls preload="metadata" src={url} aria-label={mediaLabel} className="w-full" />
      )}
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="mt-2 inline-flex items-center gap-1 text-xs text-primary hover:underline"
        title={`Download this ${isVideo ? 'video' : 'episode'}`}
      >
        <Download className="size-3.5" /> Download {isVideo ? 'video' : 'episode'}
      </a>
    </div>
  );
}

function FeedView({
  article,
  size,
  onSwitchExtracted,
}: {
  article: ArticleDetail;
  size: ReadingSize;
  onSwitchExtracted: () => void;
}) {
  if (article.contentHtml) return <ArticleHtml html={article.contentHtml} size={size} />;
  if (article.summary) {
    // A summary is the article as the feed sends it, so it reads as body
    // text, not as a grey notice (#47). Then say where the rest is.
    return (
      <div className="space-y-6">
        <div
          className={cn('prose prose-neutral max-w-none dark:prose-invert', proseSizeClass(size))}
          data-testid="feed-summary"
        >
          <p>{article.summary}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t pt-4 text-sm text-muted-foreground">
          <span className="mr-1">This feed sends only a summary.</span>
          <Button size="sm" variant="outline" onClick={onSwitchExtracted}>
            Extracted
          </Button>
          {article.url && (
            <Button size="sm" variant="outline" asChild>
              <a href={article.url} target="_blank" rel="noopener noreferrer">
                <ExternalLink className="size-3.5" /> Open original
              </a>
            </Button>
          )}
        </div>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <Note>No content in this item. Try the Web view.</Note>
      {article.url && <WaybackHint url={article.url} />}
    </div>
  );
}

/** Where to look when the page is gone (SPEC-024): the moment it is needed. */
function WaybackHint({ url }: { url: string }) {
  return (
    <p className="text-sm text-muted-foreground">
      The original may have moved or died.{' '}
      <a
        href={waybackUrl(url)}
        target="_blank"
        rel="noopener noreferrer"
        className="text-primary hover:underline"
      >
        Try the Wayback Machine.
      </a>
    </p>
  );
}

function ExtractedView({
  article,
  size,
  online,
  loading,
  failed,
  retrying,
  onRetry,
  onSwitchReadable,
}: {
  article: ArticleDetail;
  size: ReadingSize;
  online: boolean;
  loading: boolean;
  failed: boolean;
  retrying: boolean;
  onRetry: () => void;
  onSwitchReadable: () => void;
}) {
  if (article.readableHtml) return <ArticleHtml html={article.readableHtml} size={size} />;
  // Only wait ("Preparing"/"Extracting") while an attempt is genuinely pending.
  // A stamped readableFetchedAt or an errored /readable request (e.g. 422 for an
  // article with no source URL, or a transient network/proxy error) both fall
  // through to the recoverable "could not extract" state instead of hanging.
  if (article.readableFetchedAt === null && !failed) {
    // Extraction needs the network; offline it would spin forever.
    if (!online) {
      return (
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">A clean version was not fetched while online.</p>
          {article.contentHtml && (
            <Button size="sm" variant="outline" onClick={onSwitchReadable}>
              Read feed version
            </Button>
          )}
        </div>
      );
    }
    return <Note>{loading ? 'Extracting a clean version…' : 'Preparing…'}</Note>;
  }
  return (
    <div className="space-y-3 text-sm">
      <p className="text-muted-foreground">Could not extract a clean version of this article.</p>
      {article.url && <WaybackHint url={article.url} />}
      <div className="flex gap-2">
        <Button size="sm" onClick={onRetry} disabled={retrying}>
          {retrying ? 'Trying…' : 'Try again'}
        </Button>
        <Button size="sm" variant="outline" onClick={onSwitchReadable}>
          Read feed version
        </Button>
      </div>
    </div>
  );
}

function WebView({
  article,
  online,
  onSwitchFeed,
  onSwitchExtracted,
}: {
  article: ArticleDetail;
  online: boolean;
  onSwitchFeed: () => void;
  onSwitchExtracted: () => void;
}) {
  // Ask the server if the page may show in a frame. The frame loads at once
  // and is replaced only when the answer is no, so a page that allows it is
  // not held up. No answer (an error, offline): the frame stays, as before.
  const embed = useQuery({
    queryKey: ['embeddable', article.id],
    queryFn: () =>
      api<ArticleEmbeddable>(`/articles/${encodeURIComponent(article.id)}/embeddable`, {
        method: 'POST',
        body: {},
      }),
    enabled: online && !!article.url,
    staleTime: 10 * 60 * 1000,
    retry: false,
  });
  if (!article.url) {
    return <div className="p-4 text-sm text-muted-foreground">No original URL for this item.</div>;
  }
  // The live page cannot be cached; the iframe would just show a browser error.
  if (!online) {
    return (
      <div className="p-4 text-sm text-muted-foreground">
        The web page is not available offline. Try the Feed or Extracted view.
      </div>
    );
  }
  // The site said that it must not show in a frame: say so, with ways on.
  // An empty frame gives no reason.
  if (embed.data && !embed.data.embeddable) {
    return (
      <div className="space-y-3 p-6 text-sm" data-testid="web-view-blocked">
        <p className="font-medium">This site does not let other sites show its pages.</p>
        <p className="text-muted-foreground">
          That is the site&apos;s own rule, so the Web view cannot show this page. Open it in a new
          tab, or read it in another view.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button asChild size="sm">
            <a href={article.url} target="_blank" rel="noopener noreferrer">
              <ExternalLink className="size-4" /> Open original
            </a>
          </Button>
          <Button size="sm" variant="outline" onClick={onSwitchFeed}>
            Feed view
          </Button>
          <Button size="sm" variant="outline" onClick={onSwitchExtracted}>
            Extracted view
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b p-2 text-sm">
        <a
          href={article.url}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-primary"
        >
          <ExternalLink className="size-4" /> Open original in new tab
        </a>
        <span className="text-muted-foreground">
          If the page below is blank, the site blocks embedding. Use the link above.
        </span>
      </div>
      <iframe
        src={article.url}
        title={article.title ?? 'Original page'}
        // Untrusted article HTML must keep an opaque origin, even if the URL
        // redirects to this app, so it cannot reach the parent document.
        sandbox="allow-scripts allow-popups"
        referrerPolicy="no-referrer"
        className="h-full w-full border-0"
      />
    </div>
  );
}

const kbd = 'rounded border bg-muted px-1 font-mono';

/** Says that keys exist (#49). Hidden on touch screens, which have no keys. */
function KeyHint() {
  return (
    <p className="mt-10 text-xs text-muted-foreground pointer-coarse:hidden" data-testid="key-hint">
      <kbd className={kbd}>j</kbd> <kbd className={kbd}>k</kbd> next and previous,{' '}
      <kbd className={kbd}>v</kbd> open original, <kbd className={kbd}>?</kbd> all shortcuts
    </p>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}
