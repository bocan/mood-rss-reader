import { describe, expect, test } from 'vitest';
import { loginRedirectPath, postLoginPath, safeNextPath } from './login-redirect';

describe('safeNextPath', () => {
  test('keeps same-app paths with their query string', () => {
    expect(safeNextPath('/subscribe?url=https%3A%2F%2Fexample.com&title=Post')).toBe(
      '/subscribe?url=https%3A%2F%2Fexample.com&title=Post',
    );
    expect(safeNextPath('/')).toBe('/');
  });

  test.each([
    null,
    undefined,
    '',
    'https://evil.example/subscribe',
    '//evil.example/subscribe',
    '/\\evil.example/subscribe',
    '/login',
    '/register?invite=abc',
    '/subscribe\n',
  ])('rejects unsafe target %j', (value) => {
    expect(safeNextPath(value)).toBeNull();
  });
});

describe('login redirect round trip', () => {
  test('preserves the subscribe target across the login redirect', () => {
    const target = '/subscribe?url=https%3A%2F%2Fexample.com%2Fpost&title=Post';
    const login = loginRedirectPath('/subscribe', target.slice('/subscribe'.length));
    expect(login).toBe(`/login?next=${encodeURIComponent(target)}`);
    expect(postLoginPath(login.slice('/login'.length))).toBe(target);
  });

  test('drops an unsafe next value on the login page', () => {
    expect(postLoginPath('?next=https%3A%2F%2Fevil.example')).toBe('/');
  });
});
