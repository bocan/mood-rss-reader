import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { mf2 } from 'microformats-parser';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { buildApp } from '../app.js';
import { db } from '../db/index.js';
import { feeds } from '../db/schema.js';
import { env } from '../env.js';
import {
  loginAs,
  resetDb,
  seedFeed,
  seedFolder,
  seedProfile,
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
beforeEach(async () => {
  await resetDb();
});

/** A user with a folderful of feeds and the blogroll switched on. */
async function seedBlogroller() {
  const user = await seedUser({ displayName: 'Roller' });
  await seedProfile(user.id, { slug: 'roller', blogrollEnabled: true });
  const tech = await seedFolder(user.id, { name: 'Tech & Friends' });
  const emptyFolder = await seedFolder(user.id, { name: 'Secret Empty Folder' });

  const inFolder = await seedFeed({
    title: '<script>Evil</script> Blog',
    siteUrl: 'https://evil.example',
  });
  const atRoot = await seedFeed({ title: 'Root Feed', siteUrl: 'https://root.example' });
  const excluded = await seedFeed({ title: 'Private Guilty Pleasure' });

  await seedSubscription(user.id, inFolder.id, { folderId: tech.id });
  await seedSubscription(user.id, atRoot.id);
  await seedSubscription(user.id, excluded.id, { inBlogroll: false });
  return { user, tech, emptyFolder, inFolder, atRoot, excluded };
}

describe('public blogroll', () => {
  test('404 for unknown slugs and disabled blogrolls', async () => {
    const user = await seedUser();
    await seedProfile(user.id, { slug: 'quiet', visibility: 'public' }); // shares on, blogroll off
    for (const url of ['/u/quiet/blogroll', '/u/quiet/blogroll.opml', '/u/nobody/blogroll']) {
      expect((await app.inject({ method: 'GET', url })).statusCode).toBe(404);
    }
  });

  test('renders grouped, escaped HTML without excluded feeds or empty folders', async () => {
    await seedBlogroller();
    const res = await app.inject({ method: 'GET', url: '/u/roller/blogroll' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toBe('public, max-age=300');

    const html = res.body;
    expect(html).toContain('Roller&#39;s blogroll');
    expect(html).toContain('Tech &amp; Friends');
    expect(html).not.toContain('<script>Evil</script>');
    expect(html).toContain('&lt;script&gt;Evil&lt;/script&gt; Blog');
    expect(html).toContain('Root Feed');
    expect(html).not.toContain('Private Guilty Pleasure'); // inBlogroll = false
    expect(html).toContain('powered by Mood Reader');
    expect(html).not.toContain('Secret Empty Folder'); // pruned
    expect(html).toContain('rel="blogroll" type="text/x-opml"');
    expect(html).toContain('/u/roller/blogroll.opml');
    // Shares are off, so no cross-link to the share page.
    expect(html).not.toContain('Shared items</a>');
  });

  // SPEC-026: the owner card and h-card entries.
  test('the blogroll carries the owner h-card, also with shares off, and each feed is an h-card', async () => {
    const { user } = await seedBlogroller();
    await app.inject({
      method: 'PUT',
      url: '/api/profile',
      headers: { cookie: await loginAs(user) },
      payload: {
        websiteUrl: 'https://roller.example',
        meLinks: ['https://mastodon.example/@roller'],
      },
    });

    const res = await app.inject({ method: 'GET', url: '/u/roller/blogroll' });
    expect(res.statusCode).toBe(200); // shares are off; the blogroll is on
    const { items, rels } = mf2(res.body, { baseUrl: 'http://localhost/' });
    const cards = items.filter((i) => i.type?.includes('h-card'));
    const owner = cards.find((c) =>
      String(c.properties.uid?.[0] ?? '').endsWith('/u/roller/blogroll'),
    );
    expect(owner?.properties).toMatchObject({ name: ['Roller'] });
    expect(owner?.properties.url).toContain('https://roller.example');
    expect(rels.me).toEqual(['https://roller.example', 'https://mastodon.example/@roller']);

    const feedNames = cards.filter((c) => c !== owner).map((c) => c.properties.name?.[0]);
    expect(feedNames).toEqual(expect.arrayContaining(['<script>Evil</script> Blog', 'Root Feed']));
    const root = cards.find((c) => c.properties.name?.[0] === 'Root Feed');
    expect(root?.properties.url).toEqual(['https://root.example']);
  });

  test('blogroll links ignore forged Host headers and use the configured origin', async () => {
    await seedBlogroller();
    const oldPublicUrl = env.PUBLIC_URL;
    const oldAppOrigin = env.APP_ORIGIN;
    try {
      env.PUBLIC_URL = undefined;
      env.APP_ORIGIN = 'https://app.example';
      const res = await app.inject({
        method: 'GET',
        url: '/u/roller/blogroll',
        headers: {
          host: 'forged.example',
          'x-forwarded-host': 'forged.example',
          'x-forwarded-proto': 'https',
        },
      });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('https://app.example/u/roller');
      expect(res.body).not.toContain('forged.example');
    } finally {
      env.PUBLIC_URL = oldPublicUrl;
      env.APP_ORIGIN = oldAppOrigin;
    }
  });

  test('omits unsafe feed URLs and favicons from the public page', async () => {
    const { inFolder } = await seedBlogroller();
    await db
      .update(feeds)
      .set({ siteUrl: 'javascript:alert(1)', faviconUrl: 'data:text/html,<h1>x</h1>' })
      .where(eq(feeds.id, inFolder.id));

    const res = await app.inject({ method: 'GET', url: '/u/roller/blogroll' });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain('javascript:');
    expect(res.body).not.toContain('data:text/html');
    expect(res.body).toContain('&lt;script&gt;Evil&lt;/script&gt; Blog');
    expect(res.body).toContain('href="https://root.example"');
  });

  test('cross-links appear when both surfaces are on', async () => {
    const { user } = await seedBlogroller();
    await app.inject({
      method: 'PUT',
      url: '/api/profile',
      headers: { cookie: await loginAs(user) },
      payload: { visibility: 'public' },
    });

    const roll = await app.inject({ method: 'GET', url: '/u/roller/blogroll' });
    expect(roll.body).toContain('Shared items</a>');
    const shares = await app.inject({ method: 'GET', url: '/u/roller' });
    expect(shares.body).toContain('Blogroll</a>');
  });

  test('the OPML twin filters identically, serves inline, and round-trips', async () => {
    const { excluded } = await seedBlogroller();
    const res = await app.inject({ method: 'GET', url: '/u/roller/blogroll.opml' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/x-opml');
    expect(res.headers['content-disposition']).toBe('inline');
    expect(res.body).toContain('Tech &amp; Friends');
    expect(res.body).not.toContain(excluded.feedUrl);

    // Round-trip: a second account imports the public OPML. The feeds already
    // exist in this instance, so no network fetch is involved.
    const importer = await seedUser();
    const imported = await app
      .inject({
        method: 'POST',
        url: '/api/opml/import',
        headers: { cookie: await loginAs(importer) },
        payload: { opml: res.body },
      })
      .then((r) => r.json());
    expect(imported.feedsAdded).toBe(2);
    expect(imported.foldersCreated).toBe(1);
    expect(imported.failed).toEqual([]);
  });

  test('the authenticated export still includes everything', async () => {
    const { user, excluded } = await seedBlogroller();
    const res = await app.inject({
      method: 'GET',
      url: '/api/opml/export',
      headers: { cookie: await loginAs(user) },
    });
    expect(res.body).toContain(excluded.feedUrl); // export ignores inBlogroll
    expect(res.body).toContain('Secret Empty Folder'); // and keeps empty folders
  });

  test('inBlogroll round-trips through PATCH /api/feeds/:id', async () => {
    const user = await seedUser();
    const feed = await seedFeed();
    const sub = await seedSubscription(user.id, feed.id);
    const cookie = await loginAs(user);

    const updated = await app
      .inject({
        method: 'PATCH',
        url: `/api/feeds/${sub.id}`,
        headers: { cookie },
        payload: { inBlogroll: false },
      })
      .then((r) => r.json());
    expect(updated.inBlogroll).toBe(false);

    const list = await app
      .inject({ method: 'GET', url: '/api/feeds', headers: { cookie } })
      .then((r) => r.json());
    expect(list.items[0].inBlogroll).toBe(false);
  });

  test('blogrollEnabled rides the profile API with its URL', async () => {
    const user = await seedUser();
    const cookie = await loginAs(user);
    const profile = await app
      .inject({
        method: 'PUT',
        url: '/api/profile',
        headers: { cookie },
        payload: { slug: 'me-roll', blogrollEnabled: true },
      })
      .then((r) => r.json());
    expect(profile.blogrollEnabled).toBe(true);
    expect(profile.blogrollUrl).toMatch(/\/u\/me-roll\/blogroll$/);
    expect(profile.shareUrl).toBeNull(); // shares still off
  });
});
