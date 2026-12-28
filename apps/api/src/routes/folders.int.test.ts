import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { db } from '../db/index.js';
import { folders, subscriptions } from '../db/schema.js';
import { env } from '../env.js';
import {
  loginAs,
  resetDb,
  seedFeed,
  seedFolder,
  seedSubscription,
  seedUser,
} from '../../test/helpers.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp();
  await app.ready();
});
afterAll(async () => {
  await app.close();
});
const defaultMaxFolders = env.MAX_FOLDERS_PER_USER;

beforeEach(async () => {
  await resetDb();
});
afterEach(() => {
  env.MAX_FOLDERS_PER_USER = defaultMaxFolders;
});

const patchFolder = (cookie: string, id: string, body: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/api/folders/${id}`, headers: { cookie }, payload: body });
const patchFeed = (cookie: string, id: string, body: Record<string, unknown>) =>
  app.inject({ method: 'PATCH', url: `/api/feeds/${id}`, headers: { cookie }, payload: body });

/** Positions of a user's folders in one parent scope, in order. */
async function folderScope(userId: string, parentId: string | null) {
  const rows = await db
    .select({ id: folders.id, position: folders.position, parentId: folders.parentId })
    .from(folders)
    .where(eq(folders.userId, userId))
    .orderBy(asc(folders.position));
  return rows.filter((r) => r.parentId === parentId);
}

async function subsInFolder(userId: string, folderId: string | null) {
  const rows = await db
    .select({
      id: subscriptions.id,
      position: subscriptions.position,
      folderId: subscriptions.folderId,
    })
    .from(subscriptions)
    .where(eq(subscriptions.userId, userId))
    .orderBy(asc(subscriptions.position));
  return rows.filter((r) => r.folderId === folderId);
}

const createFolder = (cookie: string, body: Record<string, unknown>) =>
  app.inject({ method: 'POST', url: '/api/folders', headers: { cookie }, payload: body });

test('creates a subfolder under a root folder, last in its scope (#28)', async () => {
  const user = await seedUser();
  const parent = await seedFolder(user.id, { name: 'Tech' });
  const cookie = await loginAs(user);

  const first = await createFolder(cookie, { name: 'CSS', parentId: parent.id });
  expect(first.statusCode).toBe(201);
  expect(first.json()).toMatchObject({ name: 'CSS', parentId: parent.id, position: 0 });
  const second = await createFolder(cookie, { name: 'JS', parentId: parent.id });
  expect(second.json().position).toBe(1);

  // A new root folder goes after the existing one, not tied with it at 0.
  expect((await createFolder(cookie, { name: 'News' })).json().position).toBe(1);
});

test('blocks creating folders over the per-user folder quota', async () => {
  env.MAX_FOLDERS_PER_USER = 1;
  const user = await seedUser();
  const existing = await seedFolder(user.id, { name: 'One' });
  const cookie = await loginAs(user);

  const res = await createFolder(cookie, { name: 'Two' });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toEqual({
    error: 'too_many_folders',
    message: 'You can create up to 1 folders',
    statusCode: 400,
  });
  const rows = await db.select().from(folders).where(eq(folders.userId, user.id));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.id).toBe(existing.id);
});

test('parallel folder creates cannot exceed the quota', async () => {
  env.MAX_FOLDERS_PER_USER = 2;
  const user = await seedUser();
  const cookie = await loginAs(user);

  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((i) => createFolder(cookie, { name: `Folder ${i}` })),
  );
  expect(results.filter((r) => r.statusCode === 201)).toHaveLength(2);
  for (const refused of results.filter((r) => r.statusCode !== 201)) {
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: 'too_many_folders' });
  }
  expect(await db.select().from(folders).where(eq(folders.userId, user.id))).toHaveLength(2);
});

test('creating a folder rejects a nested or foreign parent', async () => {
  const user = await seedUser();
  const other = await seedUser();
  const root = await seedFolder(user.id, { name: 'Root' });
  const child = await seedFolder(user.id, { name: 'Child', parentId: root.id });
  const theirs = await seedFolder(other.id, { name: 'Theirs' });
  const cookie = await loginAs(user);

  const deep = await createFolder(cookie, { name: 'Deep', parentId: child.id });
  expect(deep.statusCode).toBe(400);
  expect(deep.json().message).toBe('Folders can only nest one level deep');
  expect((await createFolder(cookie, { name: 'X', parentId: theirs.id })).statusCode).toBe(400);
  expect(await folderScope(user.id, child.id)).toEqual([]);
});

test('renames a folder', async () => {
  const user = await seedUser();
  const folder = await seedFolder(user.id, { name: 'Old' });
  const cookie = await loginAs(user);

  const res = await patchFolder(cookie, folder.id, { name: 'New' });
  expect(res.statusCode).toBe(200);
  expect(res.json().name).toBe('New');
});

test('saves and clears a folder view, and rejects an unknown one', async () => {
  const user = await seedUser();
  const folder = await seedFolder(user.id);
  const cookie = await loginAs(user);

  const set = await patchFolder(cookie, folder.id, { viewMode: 'list' });
  expect(set.statusCode).toBe(200);
  expect(set.json().viewMode).toBe('list');

  const cleared = await patchFolder(cookie, folder.id, { viewMode: null });
  expect(cleared.json().viewMode).toBeNull();

  expect((await patchFolder(cookie, folder.id, { viewMode: 'grid' })).statusCode).toBe(400);
});

test('a rename or view change does not move the folder', async () => {
  const user = await seedUser();
  const a = await seedFolder(user.id, { name: 'A', position: 0 });
  const b = await seedFolder(user.id, { name: 'B', position: 1 });
  const c = await seedFolder(user.id, { name: 'C', position: 2 });
  const cookie = await loginAs(user);

  await patchFolder(cookie, a.id, { viewMode: 'magazine' });
  await patchFolder(cookie, b.id, { name: 'B2' });

  expect((await folderScope(user.id, null)).map((f) => f.id)).toEqual([a.id, b.id, c.id]);
});

test('reparents a folder under a root folder', async () => {
  const user = await seedUser();
  const parent = await seedFolder(user.id, { name: 'Parent' });
  const child = await seedFolder(user.id, { name: 'Child' });
  const cookie = await loginAs(user);

  const res = await patchFolder(cookie, child.id, { parentId: parent.id });
  expect(res.statusCode).toBe(200);
  expect(res.json().parentId).toBe(parent.id);
});

test('rejects self-parenting, deep nesting, and nesting a folder that has children', async () => {
  const user = await seedUser();
  const root = await seedFolder(user.id, { name: 'Root' });
  const nested = await seedFolder(user.id, { name: 'Nested', parentId: root.id });
  const hasChild = await seedFolder(user.id, { name: 'HasChild' });
  await seedFolder(user.id, { name: 'ItsChild', parentId: hasChild.id });
  const loose = await seedFolder(user.id, { name: 'Loose' });
  const cookie = await loginAs(user);

  // 1. own parent
  expect((await patchFolder(cookie, root.id, { parentId: root.id })).statusCode).toBe(400);
  // 2. parent is already nested -> would be depth 2
  expect((await patchFolder(cookie, loose.id, { parentId: nested.id })).statusCode).toBe(400);
  // 3. moving a folder that itself has children
  expect((await patchFolder(cookie, hasChild.id, { parentId: root.id })).statusCode).toBe(400);

  const bodies = await Promise.all([
    patchFolder(cookie, root.id, { parentId: root.id }).then((r) => r.json()),
  ]);
  expect(bodies[0].error).toBe('invalid_parent');
});

test('concurrent folder moves cannot make a cycle', async () => {
  const user = await seedUser();
  const a = await seedFolder(user.id, { name: 'A', position: 0 });
  const b = await seedFolder(user.id, { name: 'B', position: 1 });
  const cookie = await loginAs(user);

  const res = await Promise.all([
    patchFolder(cookie, a.id, { parentId: b.id }),
    patchFolder(cookie, b.id, { parentId: a.id }),
  ]);
  expect(res.map((r) => r.statusCode).sort()).toEqual([200, 400]);

  const rows = await db.select().from(folders).where(eq(folders.userId, user.id));
  expect(rows).toHaveLength(2);
  expect(rows.filter((f) => f.parentId === null)).toHaveLength(1);
  const parent = rows.find((f) => f.parentId !== null)!;
  expect(parent.parentId).toBe(rows.find((f) => f.id !== parent.id)!.id);
});

test('rejects a parent folder belonging to another user and leaves it untouched', async () => {
  const userA = await seedUser();
  const userB = await seedUser();
  const mine = await seedFolder(userA.id, { name: 'Mine' });
  const theirs = await seedFolder(userB.id, { name: 'Theirs' });
  const cookie = await loginAs(userA);

  const res = await patchFolder(cookie, mine.id, { parentId: theirs.id });
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toBe('invalid_parent');

  // B's folder is untouched.
  const [after] = await db.select().from(folders).where(eq(folders.id, theirs.id));
  expect(after!.parentId).toBeNull();
  expect(after!.userId).toBe(userB.id);
});

test("patching another user's folder is a 404", async () => {
  const userA = await seedUser();
  const userB = await seedUser();
  const theirs = await seedFolder(userB.id, { name: 'Theirs' });
  const cookie = await loginAs(userA);

  expect((await patchFolder(cookie, theirs.id, { name: 'Hacked' })).statusCode).toBe(404);
  const [after] = await db.select().from(folders).where(eq(folders.id, theirs.id));
  expect(after!.name).toBe('Theirs');
});

test('reordering folders yields gap-free 0..n-1 with the moved row at the index', async () => {
  const user = await seedUser();
  const a = await seedFolder(user.id, { name: 'A', position: 0 });
  const b = await seedFolder(user.id, { name: 'B', position: 1 });
  const c = await seedFolder(user.id, { name: 'C', position: 2 });
  const cookie = await loginAs(user);

  // Move C to the front.
  expect((await patchFolder(cookie, c.id, { position: 0 })).statusCode).toBe(200);

  const scope = await folderScope(user.id, null);
  expect(scope.map((f) => f.id)).toEqual([c.id, a.id, b.id]);
  expect(scope.map((f) => f.position)).toEqual([0, 1, 2]); // gap-free
});

test('deleting a folder promotes its subscriptions and child folders, without deleting them', async () => {
  const user = await seedUser();
  const parent = await seedFolder(user.id, { name: 'Parent' });
  const doomed = await seedFolder(user.id, { name: 'Doomed', parentId: parent.id });
  const child = await seedFolder(user.id, { name: 'Child', parentId: doomed.id });
  const feed = await seedFeed();
  const sub = await seedSubscription(user.id, feed.id, { folderId: doomed.id });
  const cookie = await loginAs(user);

  const res = await app.inject({
    method: 'DELETE',
    url: `/api/folders/${doomed.id}`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(204);

  // The folder is gone...
  const gone = await db.select().from(folders).where(eq(folders.id, doomed.id));
  expect(gone).toHaveLength(0);

  // ...but its child folder and subscription survive, promoted to its parent.
  const [survivingChild] = await db.select().from(folders).where(eq(folders.id, child.id));
  expect(survivingChild).toBeTruthy();
  expect(survivingChild!.parentId).toBe(parent.id);

  const [survivingSub] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(survivingSub).toBeTruthy();
  expect(survivingSub!.folderId).toBe(parent.id);

  // Promoted rows have no colliding positions in their new scope.
  const scope = await folderScope(user.id, parent.id);
  expect(new Set(scope.map((f) => f.position)).size).toBe(scope.length);
});

test('deleting a root folder moves its contents to root', async () => {
  const user = await seedUser();
  const folder = await seedFolder(user.id, { name: 'Top' });
  const feed = await seedFeed();
  const sub = await seedSubscription(user.id, feed.id, { folderId: folder.id });
  const cookie = await loginAs(user);

  await app.inject({ method: 'DELETE', url: `/api/folders/${folder.id}`, headers: { cookie } });

  const [after] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(after!.folderId).toBeNull();
});

test('moves a subscription into a folder, back to root, and renames it', async () => {
  const user = await seedUser();
  const folder = await seedFolder(user.id, { name: 'Tech' });
  const feed = await seedFeed({ title: 'Feed Title' });
  const sub = await seedSubscription(user.id, feed.id);
  const cookie = await loginAs(user);

  const moved = await patchFeed(cookie, sub.id, { folderId: folder.id });
  expect(moved.statusCode).toBe(200);
  expect(moved.json().folderId).toBe(folder.id);
  // Response is shaped like a GET /feeds item.
  expect(moved.json()).toMatchObject({
    subscriptionId: sub.id,
    feedId: feed.id,
    title: 'Feed Title',
  });
  expect(moved.json()).toHaveProperty('position');
  expect(moved.json()).toHaveProperty('faviconUrl');
  expect(moved.json()).toHaveProperty('unreadCount');

  const back = await patchFeed(cookie, sub.id, { folderId: null });
  expect(back.json().folderId).toBeNull();

  const renamed = await patchFeed(cookie, sub.id, { title: 'My Name' });
  expect(renamed.json().customTitle).toBe('My Name');

  const cleared = await patchFeed(cookie, sub.id, { title: null });
  expect(cleared.json().customTitle).toBeNull();
});

test('rejects moving a subscription into another user folder', async () => {
  const userA = await seedUser();
  const userB = await seedUser();
  const theirs = await seedFolder(userB.id, { name: 'Theirs' });
  const feed = await seedFeed();
  const sub = await seedSubscription(userA.id, feed.id);
  const cookie = await loginAs(userA);

  const res = await patchFeed(cookie, sub.id, { folderId: theirs.id });
  expect(res.statusCode).toBe(400);
  expect(res.json().error).toBe('invalid_folder');

  const [after] = await db.select().from(subscriptions).where(eq(subscriptions.id, sub.id));
  expect(after!.folderId).toBeNull(); // unchanged
});

test('reordering subscriptions renormalizes both the old and new scope', async () => {
  const user = await seedUser();
  const folder = await seedFolder(user.id, { name: 'Dest' });
  const f1 = await seedFeed();
  const f2 = await seedFeed();
  const f3 = await seedFeed();
  const s1 = await seedSubscription(user.id, f1.id, { position: 0 });
  const s2 = await seedSubscription(user.id, f2.id, { position: 1 });
  const s3 = await seedSubscription(user.id, f3.id, { position: 2 });
  const cookie = await loginAs(user);

  // Move the middle one into a folder at index 0.
  expect((await patchFeed(cookie, s2.id, { folderId: folder.id, position: 0 })).statusCode).toBe(
    200,
  );

  const root = await subsInFolder(user.id, null);
  expect(root.map((s) => s.id)).toEqual([s1.id, s3.id]);
  expect(root.map((s) => s.position)).toEqual([0, 1]); // old scope closed its gap

  const dest = await subsInFolder(user.id, folder.id);
  expect(dest.map((s) => s.id)).toEqual([s2.id]);
  expect(dest[0]!.position).toBe(0);
});

test('a rename or attention change does not move the subscription (#27)', async () => {
  const user = await seedUser();
  const subs = [];
  for (const position of [0, 1, 2]) {
    subs.push(await seedSubscription(user.id, (await seedFeed()).id, { position }));
  }
  const cookie = await loginAs(user);

  await patchFeed(cookie, subs[0]!.id, { title: 'Renamed' });
  await patchFeed(cookie, subs[1]!.id, { attention: 'precious' });

  expect((await subsInFolder(user.id, null)).map((s) => s.id)).toEqual(subs.map((s) => s.id));
});

test("patching another user's subscription is a 404", async () => {
  const userA = await seedUser();
  const userB = await seedUser();
  const feed = await seedFeed();
  const theirs = await seedSubscription(userB.id, feed.id);
  const cookie = await loginAs(userA);

  expect((await patchFeed(cookie, theirs.id, { title: 'Hacked' })).statusCode).toBe(404);
  const [after] = await db
    .select()
    .from(subscriptions)
    .where(and(eq(subscriptions.id, theirs.id), eq(subscriptions.userId, userB.id)));
  expect(after!.customTitle).toBeNull();
});

test('GET /feeds includes position and is ordered by it', async () => {
  const user = await seedUser();
  const f1 = await seedFeed();
  const f2 = await seedFeed();
  await seedSubscription(user.id, f1.id, { position: 1 });
  await seedSubscription(user.id, f2.id, { position: 0 });
  const cookie = await loginAs(user);

  const items = (await app.inject({ method: 'GET', url: '/api/feeds', headers: { cookie } })).json()
    .items;
  expect(items[0]).toHaveProperty('position');
  expect(items.map((i: { position: number }) => i.position)).toEqual([0, 1]);
});
