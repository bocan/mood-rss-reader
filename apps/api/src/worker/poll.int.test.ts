import { inArray } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { db } from '../db/index.js';
import { feeds } from '../db/schema.js';
import { resetDb } from '../../test/helpers.js';
import { findDueFeeds } from './poll.js';

beforeEach(async () => {
  await resetDb();
});

const feedId = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const old = (offsetMs: number) => new Date(Date.now() - 10 * 24 * 60 * 60 * 1000 + offsetMs);

test('findDueFeeds orders oldest attempts first with nulls first and limits to 200', async () => {
  const nullRows = Array.from({ length: 3 }, (_, i) => ({
    id: feedId(1000 + i),
    feedUrl: `https://null-${i}.example/rss`,
    lastFetchedAt: null,
  }));
  const oldRows = Array.from({ length: 202 }, (_, i) => ({
    id: feedId(i + 1),
    feedUrl: `https://old-${i}.example/rss`,
    lastFetchedAt: old(i * 1000),
  }));
  await db.insert(feeds).values([...nullRows, ...oldRows]);

  const due = await findDueFeeds();
  expect(due).toHaveLength(200);
  const dueIds = due.map((feed) => feed.id);

  expect(dueIds.slice(0, 3).sort()).toEqual(nullRows.map((row) => row.id).sort());
  expect(dueIds.slice(3)).toEqual(oldRows.slice(0, 197).map((row) => row.id));
  expect((await findDueFeeds()).map((feed) => feed.id)).toEqual(dueIds);
});

test('findDueFeeds orders equal lastFetchedAt values by retryAt and id', async () => {
  const lastFetchedAt = old(0);
  const a = { id: feedId(1), feedUrl: 'https://a.example/rss', lastFetchedAt, retryAt: null };
  const b = {
    id: feedId(2),
    feedUrl: 'https://b.example/rss',
    lastFetchedAt,
    retryAt: new Date(Date.now() - 2000),
  };
  const c = {
    id: feedId(3),
    feedUrl: 'https://c.example/rss',
    lastFetchedAt,
    retryAt: new Date(Date.now() - 1000),
  };
  const d = { id: feedId(4), feedUrl: 'https://d.example/rss', lastFetchedAt, retryAt: null };
  await db.insert(feeds).values([a, b, c, d]);

  const due = await findDueFeeds();
  expect(due.map((feed) => feed.id)).toEqual([b.id, c.id, a.id, d.id]);
});

test('feeds left out of one 200-feed tick are selected on the next tick', async () => {
  const rows = Array.from({ length: 205 }, (_, i) => ({
    id: feedId(i + 1),
    feedUrl: `https://due-${i}.example/rss`,
    lastFetchedAt: old(i * 1000),
  }));
  await db.insert(feeds).values(rows);

  const first = await findDueFeeds();
  expect(first.map((feed) => feed.id)).toEqual(rows.slice(0, 200).map((row) => row.id));

  await db
    .update(feeds)
    .set({ lastFetchedAt: new Date() })
    .where(
      inArray(
        feeds.id,
        first.map((feed) => feed.id),
      ),
    );

  const second = await findDueFeeds();
  expect(second.map((feed) => feed.id)).toEqual(rows.slice(200).map((row) => row.id));
});
