import { describe, expect, test } from 'vitest';
import { bookmarkletHref, extractSharedUrl, resolveSharedUrl } from './share-target';

describe('extractSharedUrl', () => {
  test('finds a URL inside shared text and drops trailing punctuation', () => {
    expect(extractSharedUrl('Read this: https://example.com/post.')).toBe(
      'https://example.com/post',
    );
    expect(extractSharedUrl('(https://example.com/post)')).toBe('https://example.com/post');
    expect(extractSharedUrl('https://example.com/post, next')).toBe('https://example.com/post');
  });

  test('keeps a balanced closing parenthesis that belongs to the URL', () => {
    expect(extractSharedUrl('https://example.com/Foo_(bar)')).toBe('https://example.com/Foo_(bar)');
  });

  test('returns null when no http(s) URL is present', () => {
    expect(extractSharedUrl('No link here')).toBeNull();
    expect(extractSharedUrl('javascript:alert(1)')).toBeNull();
    expect(extractSharedUrl(null)).toBeNull();
  });
});

describe('resolveSharedUrl', () => {
  test('uses the url parameter from a share target', () => {
    const params = new URLSearchParams({
      title: 'A post',
      text: 'Shared text',
      url: 'https://example.com/post',
    });
    expect(resolveSharedUrl(params)).toBe('https://example.com/post');
  });

  test('normalizes a bare domain in the url parameter', () => {
    expect(resolveSharedUrl('url=example.com%2Fblog')).toBe('https://example.com/blog');
  });

  test('falls back to a URL inside text', () => {
    expect(resolveSharedUrl('text=Look%20at%20https%3A%2F%2Fexample.com%2Fpost')).toBe(
      'https://example.com/post',
    );
  });

  test('falls back to text when url is not a web URL', () => {
    const params = new URLSearchParams({
      url: 'javascript:alert(1)',
      text: 'From https://example.com/from-text',
    });
    expect(resolveSharedUrl(params)).toBe('https://example.com/from-text');
  });

  test('falls back to title and returns null for empty or invalid params', () => {
    expect(resolveSharedUrl('title=https%3A%2F%2Fexample.com%2Ffrom-title')).toBe(
      'https://example.com/from-title',
    );
    expect(resolveSharedUrl('')).toBeNull();
    expect(resolveSharedUrl('text=no%20url')).toBeNull();
  });
});

describe('bookmarkletHref', () => {
  test('opens this origin with the current page URL and title encoded', () => {
    const href = bookmarkletHref('https://reader.example/');
    expect(href.startsWith('javascript:')).toBe(true);
    expect(href).toContain('https://reader.example/subscribe');
    expect(href).toContain('encodeURIComponent(location.href)');
    expect(href).toContain('encodeURIComponent(document.title)');
    expect(href).toContain('/subscribe');
  });
});
