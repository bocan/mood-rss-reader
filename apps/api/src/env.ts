import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { normalizeHttpOrigin } from './lib/http-origin.js';

/**
 * Best-effort load of a local .env file (dev only). In containers the
 * environment is injected directly, so a missing file is not an error.
 * Checks the current working dir and the repo root.
 */
for (const candidate of ['.env', resolve(process.cwd(), '../../.env')]) {
  if (existsSync(candidate)) {
    process.loadEnvFile(candidate);
    break;
  }
}

const httpOriginSchema = z
  .url()
  .refine((value) => normalizeHttpOrigin(value) !== null, 'Must be an http(s) origin')
  .transform((value) => normalizeHttpOrigin(value)!);

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  API_PORT: z.coerce.number().int().positive().default(3000),
  API_HOST: z.string().default('0.0.0.0'),
  // Public web origin for CORS and CSRF checks. Normalized to scheme + host
  // (+ port) so a trailing slash or path cannot make CORS and CSRF disagree.
  APP_ORIGIN: httpOriginSchema.default('http://localhost:5173'),

  DATABASE_URL: z.string().min(1),

  SESSION_SECRET: z.string().min(16),
  SESSION_TTL_DAYS: z.coerce.number().int().positive().default(30),

  // How often the worker WAKES to check for due feeds. This gates the shortest
  // effective poll interval, so keep it small (per-feed intervals decide the
  // rest). Not the per-feed default - that is app_settings.defaultPollIntervalSec.
  FEED_POLL_INTERVAL_SEC: z.coerce.number().int().positive().default(60),
  FEED_POLL_CONCURRENCY: z.coerce.number().int().positive().default(8),

  // Largest OPML document accepted by POST /opml/import (SPEC-009).
  OPML_MAX_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),

  // Largest feed document accepted, when a feed is added and when it is polled.
  // Long-running podcasts with full show notes can be many megabytes. The worker
  // can hold FEED_POLL_CONCURRENCY documents of this size at the same time.
  MAX_FEED_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(16 * 1024 * 1024),

  // Per-user quotas. Feeds are global and deduplicated, so the feed quota
  // limits how many followed feeds may be ones this user was first to add.
  MAX_FEEDS_PER_USER: z.coerce.number().int().positive().default(1000),
  MAX_SUBSCRIPTIONS_PER_USER: z.coerce.number().int().positive().default(1000),
  MAX_FOLDERS_PER_USER: z.coerce.number().int().positive().default(1000),
  // Cap all feed rows created by one user, including unsubscribed orphans
  // during their restore window, so cycles cannot grow storage without bound.
  MAX_CREATED_FEEDS_PER_USER: z.coerce.number().int().positive().default(5000),

  // Public origin of this instance (scheme + host, normalized).
  // Used for absolute links on the public share pages/feeds (SPEC-019).
  // When unset, public routes use APP_ORIGIN. Request Host headers are never
  // used to build links.
  PUBLIC_URL: httpOriginSchema.optional(),

  // Comma-separated IP addresses or CIDRs of reverse proxies whose
  // X-Forwarded-* headers are trusted. Empty or unset trusts no proxy.
  TRUSTED_PROXIES: z.string().optional(),

  // Optional one-time token required for the first admin registration. Set a
  // long random value before exposing a fresh instance.
  SETUP_TOKEN: z.string().min(16).optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;

export const isProd = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
