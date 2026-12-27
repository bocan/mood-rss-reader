import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { db } from '../db/index.js';
import { articles, feeds, filterRules, savedSearches } from '../db/schema.js';
import { dropNewFeedIfUnused } from './quotas.js';
import { resetDb, seedArticle, seedArticleState, seedFeed, seedUser } from '../../test/helpers.js';

const feedExists = async (id: string) =>
  (await db.select({ id: feeds.id }).from(feeds).where(eq(feeds.id, id))).length > 0;

beforeEach(async () => {
  await resetDb();
});

test('dropNewFeedIfUnused deletes a feed with no subscribers or retained data', async () => {
  const feed = await seedFeed();
  await seedArticle(feed.id);

  await dropNewFeedIfUnused(feed.id);

  expect(await feedExists(feed.id)).toBe(false);
  expect(await db.select().from(articles).where(eq(articles.feedId, feed.id))).toHaveLength(0);
});

test('dropNewFeedIfUnused keeps a feed with a retained star or share', async () => {
  for (const flag of ['starred', 'shared'] as const) {
    await resetDb();
    const user = await seedUser();
    const feed = await seedFeed();
    const article = await seedArticle(feed.id);
    await seedArticleState(user.id, article.id, { [flag]: true });

    await dropNewFeedIfUnused(feed.id);

    expect(await feedExists(feed.id), flag).toBe(true);
    expect(await db.select().from(articles).where(eq(articles.feedId, feed.id))).toHaveLength(1);
  }
});

test('dropNewFeedIfUnused keeps a feed with a filter rule', async () => {
  const user = await seedUser();
  const feed = await seedFeed();
  await db.insert(filterRules).values({
    userId: user.id,
    feedId: feed.id,
    field: 'title',
    phrase: 'sponsored',
    action: 'markRead',
  });

  await dropNewFeedIfUnused(feed.id);

  expect(await feedExists(feed.id)).toBe(true);
});

test('dropNewFeedIfUnused keeps a feed with a saved search', async () => {
  const user = await seedUser();
  const feed = await seedFeed();
  await db.insert(savedSearches).values({
    userId: user.id,
    name: 'Feed search',
    q: 'rust',
    feedId: feed.id,
  });

  await dropNewFeedIfUnused(feed.id);

  expect(await feedExists(feed.id)).toBe(true);
});
