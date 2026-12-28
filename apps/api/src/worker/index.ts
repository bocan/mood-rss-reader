import { client } from '../db/index.js';
import { env } from '../env.js';
import { deleteExpiredPasswordResetTokens } from '../lib/password-reset.js';
import { deleteExpiredSessions } from '../lib/session.js';
import { reapOrphanFeeds } from './orphans.js';
import { pollDueFeeds, renewDueWebSubLeases } from './poll.js';
import { pruneOldArticles, pruneScheduler } from './prune.js';

const maybePrune = pruneScheduler(pruneOldArticles);

/**
 * The feed poller runs as its own process (`start:worker`) so feed refresh is
 * independent of any browser being open. It ticks on a fixed interval and, on
 * each tick, fetches every feed whose refresh window has elapsed.
 */
let running = true;
let ticking = false;

async function tick(): Promise<void> {
  if (ticking) return; // never overlap ticks
  ticking = true;
  const startedAt = Date.now();
  try {
    const count = await pollDueFeeds();
    if (count > 0) {
      console.log(`[worker] polled ${count} feed(s) in ${Date.now() - startedAt}ms`);
    }
    const renewed = await renewDueWebSubLeases();
    if (renewed > 0) {
      console.log(`[worker] renewed ${renewed} WebSub lease(s)`);
    }
    // Article retention (SPEC-024): at most once a day, in the worker only,
    // so the API never pays for the delete.
    await maybePrune();
    const reaped = await reapOrphanFeeds();
    if (reaped > 0) {
      console.log(`[worker] reaped ${reaped} orphan feed(s)`);
    }
    const expired = await deleteExpiredSessions();
    if (expired > 0) {
      console.log(`[worker] deleted ${expired} expired session(s)`);
    }
    const expiredResets = await deleteExpiredPasswordResetTokens();
    if (expiredResets > 0) {
      console.log(`[worker] deleted ${expiredResets} expired password reset link(s)`);
    }
  } catch (err) {
    console.error('[worker] tick failed', err);
  } finally {
    ticking = false;
  }
}

async function main(): Promise<void> {
  console.log(`[worker] started, tick interval ${env.FEED_POLL_INTERVAL_SEC}s`);
  await tick();
  const timer = setInterval(() => void tick(), env.FEED_POLL_INTERVAL_SEC * 1000);

  const shutdown = async (signal: string): Promise<void> => {
    console.log(`[worker] received ${signal}, stopping`);
    running = false;
    clearInterval(timer);
    await client.end({ timeout: 5 });
    process.exit(0);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => void shutdown(signal));
  }

  // Keep the event loop alive until a signal arrives.
  while (running) {
    await new Promise((r) => setTimeout(r, 1000));
  }
}

void main();
