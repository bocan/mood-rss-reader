import { describe, expect, test } from 'vitest';
import { envSchema } from './env.js';

const base = {
  DATABASE_URL: 'postgres://rss:rss@localhost:5432/rss_test',
  SESSION_SECRET: 'test-secret-please-change-000000',
};

describe('env URL validation', () => {
  test('normalizes APP_ORIGIN and PUBLIC_URL to HTTP(S) origins', () => {
    const parsed = envSchema.parse({
      ...base,
      APP_ORIGIN: 'https://reader.example.com/app/',
      PUBLIC_URL: 'https://public.example.com/path/',
    });
    expect(parsed.APP_ORIGIN).toBe('https://reader.example.com');
    expect(parsed.PUBLIC_URL).toBe('https://public.example.com');
  });

  test('rejects non-HTTP schemes for APP_ORIGIN and PUBLIC_URL', () => {
    for (const field of ['APP_ORIGIN', 'PUBLIC_URL'] as const) {
      for (const value of ['javascript:alert(1)', 'data:text/html,x', 'mailto:a@example.com']) {
        expect(envSchema.safeParse({ ...base, [field]: value }).success, `${field}=${value}`).toBe(
          false,
        );
      }
    }
  });
});
