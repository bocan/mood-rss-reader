import { describe, expect, test } from 'vitest';
import { normalizeHttpOrigin } from './http-origin.js';

describe('normalizeHttpOrigin', () => {
  test('keeps one scheme + host + port origin', () => {
    expect(normalizeHttpOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    expect(normalizeHttpOrigin('https://reader.example.com:8443')).toBe(
      'https://reader.example.com:8443',
    );
  });

  test('drops trailing slashes, paths, queries and hashes', () => {
    expect(normalizeHttpOrigin('https://reader.example.com/')).toBe('https://reader.example.com');
    expect(normalizeHttpOrigin('https://reader.example.com/app?x=1#top')).toBe(
      'https://reader.example.com',
    );
  });

  test('rejects non-http origins, credentials and invalid URLs', () => {
    expect(normalizeHttpOrigin('ftp://reader.example.com')).toBeNull();
    expect(normalizeHttpOrigin('https://user:pass@reader.example.com')).toBeNull();
    expect(normalizeHttpOrigin('not a url')).toBeNull();
  });
});
