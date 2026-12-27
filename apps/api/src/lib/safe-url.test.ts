import { describe, expect, test } from 'vitest';
import { toSafeHttpUrl } from './safe-url.js';

describe('toSafeHttpUrl', () => {
  test.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javaScript:alert(1)',
    'java\tscript:alert(1)',
    'java\nscript:alert(1)',
    'java\rscript:alert(1)',
    '\u0001javascript:alert(1)',
    'java\u0000script:alert(1)',
    'data:text/html,<h1>x</h1>',
    'vbscript:msgbox(1)',
    'ftp://example.com/feed',
    'mailto:user@example.com',
    '//evil.example/path',
    'not a url',
    '',
  ])('rejects %j', (value) => {
    expect(toSafeHttpUrl(value)).toBeNull();
  });

  test('rejects null and undefined', () => {
    expect(toSafeHttpUrl(null)).toBeNull();
    expect(toSafeHttpUrl(undefined)).toBeNull();
  });

  test('normalizes http and https links', () => {
    expect(toSafeHttpUrl('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(toSafeHttpUrl('http://example.com')).toBe('http://example.com/');
    expect(toSafeHttpUrl('HTTPS://Example.COM/Post')).toBe('https://example.com/Post');
  });

  test('trims whitespace around safe links', () => {
    expect(toSafeHttpUrl(' https://example.com/ ')).toBe('https://example.com/');
    expect(toSafeHttpUrl('\n https://example.com/feed \n')).toBe('https://example.com/feed');
    expect(toSafeHttpUrl('\thttp://example.com\n')).toBe('http://example.com/');
  });

  test('still rejects whitespace around an unsafe scheme', () => {
    expect(toSafeHttpUrl(' javascript:alert(1)')).toBeNull();
    expect(toSafeHttpUrl('\njavascript:alert(1)\n')).toBeNull();
  });

  test('resolves relative links against a base URL', () => {
    expect(toSafeHttpUrl('/post/1', 'https://site.example')).toBe('https://site.example/post/1');
    expect(toSafeHttpUrl(' /post/1 ', 'https://site.example')).toBe('https://site.example/post/1');
    expect(toSafeHttpUrl('post', 'https://site.example/feed/')).toBe(
      'https://site.example/feed/post',
    );
  });

  test('resolves protocol-relative links to http(s) only with a base', () => {
    expect(toSafeHttpUrl('//evil.example/path', 'https://site.example')).toBe(
      'https://evil.example/path',
    );
    expect(toSafeHttpUrl('//evil.example/path')).toBeNull();
  });

  test('rejects credentials embedded in http(s) URLs', () => {
    expect(toSafeHttpUrl('https://user:pass@example.com/')).toBeNull();
    expect(toSafeHttpUrl('https://user@example.com/')).toBeNull();
  });

  test.each([
    'http://127.0.0.1/',
    'http://127.0.0.1:8080/admin',
    'http://localhost/',
    'http://localhost./',
    'http://app.localhost/',
    'http://[::1]/',
    'http://10.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://0x7f000001/',
    'http://2130706433/',
    'http://printer.local/',
    'http://service.internal/',
    'http://router.home.arpa/',
    'http://intranet/',
  ])('rejects private or local host %s', (value) => {
    expect(toSafeHttpUrl(value)).toBeNull();
  });

  test('rejects relative links that resolve to a private host', () => {
    expect(toSafeHttpUrl('/admin', 'http://127.0.0.1:8080/')).toBeNull();
    expect(toSafeHttpUrl('next', 'http://localhost/feed/')).toBeNull();
  });

  test('keeps public IP literals', () => {
    expect(toSafeHttpUrl('https://8.8.8.8/a')).toBe('https://8.8.8.8/a');
    expect(toSafeHttpUrl('https://[2606:4700:4700::1111]/')).toBe(
      'https://[2606:4700:4700::1111]/',
    );
  });
});
