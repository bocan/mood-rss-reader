import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { articles } from '../db/schema.js';
import { extractReadableHtml } from './readability.js';

export interface ReadableSnapshot {
  readableHtml: string | null;
  readableFetchedAt: Date | null;
}

interface InflightCapture {
  normal?: Promise<ReadableSnapshot | null>;
  forced?: Promise<ReadableSnapshot | null>;
}

// One normal extraction and one forced extraction per article at a time, in
// this process. A star and a first open of the Extracted view often come
// together; they share the normal fetch. A forced refresh queues after a
// running normal capture instead of returning its stale result.
const inflight = new Map<string, InflightCapture>();

function cleanup(articleId: string, state: InflightCapture, key: keyof InflightCapture) {
  if (key === 'normal') delete state.normal;
  else delete state.forced;
  if (!state.normal && !state.forced) inflight.delete(articleId);
}

/**
 * Make sure the article has a readable snapshot (SPEC-024), the one path for
 * both the Extracted view (`POST /articles/:id/readable`) and the capture on
 * star or share, so the two cannot drift.
 *
 * - An attempt already made (`readableFetchedAt` set, whether it worked or
 *   not) is returned as it is, unless `force` (the view's "try again").
 * - No source URL: the attempt is stamped, so the view shows its fallback.
 * - A forced retry that fails keeps the snapshot already stored. A page that
 *   has died must never erase the copy taken while it was alive: that copy
 *   is the archive.
 * - A forced call never joins a running non-forced capture. It waits for that
 *   capture, then runs a fresh extraction.
 *
 * Returns null when the article does not exist. Access checks are the
 * caller's job. Never throws for extraction failures (extractReadableHtml
 * returns null); a database error does throw.
 */
export function ensureReadableSnapshot(
  articleId: string,
  { force = false }: { force?: boolean } = {},
): Promise<ReadableSnapshot | null> {
  const state = inflight.get(articleId) ?? {};
  if (force) {
    if (state.forced) return state.forced;
    const prior = state.normal;
    const run = prior
      ? prior.catch(() => undefined).then(() => capture(articleId, true))
      : capture(articleId, true);
    const job = run.finally(() => cleanup(articleId, state, 'forced'));
    state.forced = job;
    inflight.set(articleId, state);
    return job;
  }

  if (state.normal) return state.normal;
  if (state.forced) return state.forced;
  const job = capture(articleId, false).finally(() => cleanup(articleId, state, 'normal'));
  state.normal = job;
  inflight.set(articleId, state);
  return job;
}

async function capture(articleId: string, force: boolean): Promise<ReadableSnapshot | null> {
  const [row] = await db
    .select({
      url: articles.url,
      readableHtml: articles.readableHtml,
      readableFetchedAt: articles.readableFetchedAt,
    })
    .from(articles)
    .where(eq(articles.id, articleId))
    .limit(1);
  if (!row) return null;
  if (!force && row.readableFetchedAt !== null) {
    return { readableHtml: row.readableHtml, readableFetchedAt: row.readableFetchedAt };
  }

  const clean = row.url ? await extractReadableHtml(row.url) : null;
  const readableHtml = clean ?? row.readableHtml;
  const readableFetchedAt = new Date();
  await db
    .update(articles)
    .set({ readableHtml, readableFetchedAt })
    .where(eq(articles.id, articleId));
  return { readableHtml, readableFetchedAt };
}
