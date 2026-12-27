import { describe, expect, test } from 'vitest';
import { redactWebSubCallbackToken } from './request-log.js';

describe('redactWebSubCallbackToken', () => {
  test('replaces the callback token path segment', () => {
    expect(redactWebSubCallbackToken('/api/websub/callback/0123456789abcdef0123456789abcdef')).toBe(
      '/api/websub/callback/[redacted]',
    );
  });

  test('keeps query parameters for debugging', () => {
    expect(
      redactWebSubCallbackToken(
        '/api/websub/callback/0123456789abcdef0123456789abcdef?hub.mode=subscribe&hub.challenge=x',
      ),
    ).toBe('/api/websub/callback/[redacted]?hub.mode=subscribe&hub.challenge=x');
  });

  test('does not change other paths or a callback path without a token', () => {
    for (const url of [
      '/api/articles?q=secret',
      '/u/chris',
      '/api/websub/callback/',
      '/api/websub/callback',
      '/websub/callback/token',
    ]) {
      expect(redactWebSubCallbackToken(url)).toBe(url);
    }
  });
});
