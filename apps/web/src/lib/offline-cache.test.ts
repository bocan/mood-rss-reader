import { describe, expect, test } from 'vitest';
import { shouldCacheOfflineApiRequest } from './offline-cache';

const ARTICLE_ID = '123e4567-e89b-12d3-a456-426614174000';
const sameOrigin = (path: string) => new URL(path, self.location.origin);
const call = (url: URL, method = 'GET') =>
  shouldCacheOfflineApiRequest({ url, request: { method } });

describe('shouldCacheOfflineApiRequest', () => {
  test('caches offline reading endpoints', () => {
    for (const path of [
      '/api/articles',
      '/api/articles?feedId=f1&sort=newest',
      `/api/articles/${ARTICLE_ID}`,
      '/api/feeds',
      '/api/counts',
    ]) {
      expect(call(sameOrigin(path)), path).toBe(true);
    }
  });

  test('never caches search results', () => {
    for (const path of ['/api/articles?q=rust', '/api/articles?feedId=f1&q=rust']) {
      expect(call(sameOrigin(path)), path).toBe(false);
    }
  });

  test('never caches private or management endpoints', () => {
    for (const path of [
      '/api/auth/me',
      '/api/auth/registration-mode',
      '/api/config',
      '/api/admin/users',
      '/api/admin/invites',
      '/api/profile',
      '/api/settings',
      '/api/shares/community',
      '/api/opml/export',
      '/api/articles/new-count',
      `/api/articles/${ARTICLE_ID}/readable`,
      '/api/folders',
      '/api/searches',
      '/api/rules',
    ]) {
      expect(call(sameOrigin(path)), path).toBe(false);
    }
  });

  test('never caches other methods or cross-origin requests', () => {
    expect(call(sameOrigin('/api/articles'), 'POST')).toBe(false);
    expect(call(new URL('https://evil.example/api/articles'))).toBe(false);
  });
});
