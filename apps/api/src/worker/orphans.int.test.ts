import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { db } from '../db/index.js';
import { feeds, filterRules, savedSearches } from '../db/schema.js';
import {
  resetDb,
  seedArticle,
  seedArticleState,
  seedFeed,
  seedSubscription,
  seedUser,
} from '../../test/helpers.js';
import { reapOrphanFeeds, ORPHAN_FEED_RESTORE_WINDOW_MS } from './orphans.js';
import { findDueFeeds } from './poll.js';

const feedExists = async (id: string) =>
  (await db.select({ id: feeds.id }).from(feeds).where(eq(feeds.id, id))).length > 0;
const oldOrphan = () => new Date(Date.now() - ORPHAN_FEED_RESTORE_WINDOW_MS - 60_000);

beforeEach(async () => {
  await resetDb();
});

test('findDueFeeds stops polling orphan feeds after the restore window', async () => {
  const expired = await seedFeed({ orphanedAt: oldOrphan(), lastFetchedAt: new Date(0) });
  const recent = await seedFeed({ orphanedAt: new Date(), lastFetchedAt: new Date(0) });
  const subscribed = await seedFeed({ orphanedAt: oldOrphan(), lastFetchedAt: new Date(0) });
  const user = await seedUser();
  await seedSubscription(user.id, subscribed.id);

  const due = (await findDueFeeds()).map((feed) => feed.id);

  expect(due).not.toContain(expired.id);
  expect(due).toContain(recent.id);
  expect(due).toContain(subscribed.id);
});

test('reapOrphanFeeds deletes expired unreferenced orphans only', async () => {
  const expired = await seedFeed({ orphanedAt: oldOrphan() });
  const recent = await seedFeed({ orphanedAt: new Date() });
  const starFeed = await seedFeed({ orphanedAt: oldOrphan() });
  const ruleFeed = await seedFeed({ orphanedAt: oldOrphan() });
  const searchFeed = await seedFeed({ orphanedAt: oldOrphan() });
  const user = await seedUser();
  const article = await seedArticle(starFeed.id);
  await seedArticleState(user.id, article.id, { starred: true });
  await db.insert(filterRules).values({
    userId: user.id,
    feedId: ruleFeed.id,
    field: 'title',
    phrase: 'x',
    action: 'markRead',
  });
  await db.insert(savedSearches).values({
    userId: user.id,
    name: 'kept',
    q: 'x',
    feedId: searchFeed.id,
  });

  const reaped = await reapOrphanFeeds();

  expect(reaped).toBe(1);
  expect(await feedExists(expired.id)).toBe(false);
  expect(await feedExists(recent.id)).toBe(true);
  expect(await feedExists(starFeed.id)).toBe(true);
  expect(await feedExists(ruleFeed.id)).toBe(true);
  expect(await feedExists(searchFeed.id)).toBe(true);
});
