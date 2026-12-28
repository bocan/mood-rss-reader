import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db } from '../db/index.js';
import { feeds } from '../db/schema.js';
import { env } from '../env.js';
import {
  feedArticleRows,
  parseFeedString,
  storeNewArticles,
  type FeedRow,
} from '../lib/feed-fetch.js';
import { LEASE_SECONDS_REQUESTED, verifySignature } from '../lib/websub.js';

/**
 * WebSub callback endpoints (SPEC-021). Unauthenticated by necessity (hubs
 * cannot log in); the unguessable token in the path is the capability, and
 * pushed content is additionally authenticated by HMAC signature.
 */

// Hub verification / denial request (W3C WebSub 5.2, 5.3).
const verifyQuerySchema = z.object({
  'hub.mode': z.enum(['subscribe', 'unsubscribe', 'denied']),
  'hub.topic': z.string().optional(),
  'hub.challenge': z.string().optional(),
  'hub.lease_seconds': z.coerce.number().int().positive().max(LEASE_SECONDS_REQUESTED).optional(),
});

// Match normal feed polling so a large feed can be pushed as well as polled.
export const WEBSUB_BODY_LIMIT_BYTES = env.MAX_FEED_BYTES;
// Explicit per-IP limit: big hubs can burst, but callbacks still stay capped
// without sharing the global route budget.
export const WEBSUB_CALLBACK_RATE_LIMIT = { max: 300, timeWindow: '1 minute' } as const;
// Tokens are randomBytes(16).toString('hex'). Reject anything else before a
// database lookup or body read.
const CALLBACK_TOKEN_RE = /^[0-9a-f]{32}$/;
const callbackFeeds = new WeakMap<FastifyRequest, FeedRow>();

async function feedByToken(token: string) {
  const [row] = await db.select().from(feeds).where(eq(feeds.websubCallbackToken, token)).limit(1);
  return row ?? null;
}

async function resolveCallbackFeed(
  request: FastifyRequest,
  reply: FastifyReply,
  missingStatus: 404 | 410,
) {
  const token = (request.params as { token?: string }).token;
  if (!token || !CALLBACK_TOKEN_RE.test(token)) {
    return reply.code(missingStatus).send();
  }
  const feed = await feedByToken(token);
  if (!feed) return reply.code(missingStatus).send();
  callbackFeeds.set(request, feed);
}

export async function websubRoutes(app: FastifyInstance): Promise<void> {
  // Raw bodies for signature verification, scoped to this plugin only.
  app.addContentTypeParser(
    [
      'application/rss+xml',
      'application/atom+xml',
      'application/xml',
      'text/xml',
      'application/rdf+xml',
    ],
    { parseAs: 'buffer', bodyLimit: WEBSUB_BODY_LIMIT_BYTES },
    (_req, body, done) => done(null, body),
  );

  // Subscription verification (GET with hub.* query params).
  app.get<{ Params: { token: string } }>(
    '/websub/callback/:token',
    {
      config: { rateLimit: WEBSUB_CALLBACK_RATE_LIMIT },
      preHandler: (request, reply) => resolveCallbackFeed(request, reply, 404),
    },
    async (request, reply) => {
      const feed = callbackFeeds.get(request);
      if (!feed) return reply.code(404).send();
      const query = verifyQuerySchema.parse(request.query);

      const mode = query['hub.mode'];
      if (mode === 'denied') {
        // Terminal until the advertised hub/topic changes (fetch resets it).
        await db
          .update(feeds)
          .set({ websubState: 'denied', websubLeaseExpiresAt: null })
          .where(eq(feeds.id, feed.id));
        return reply.code(200).send();
      }

      const challenge = query['hub.challenge'];
      if (!challenge) return reply.code(400).send();
      // The topic echo-check stops a hub binding our callback to a topic we
      // never asked for.
      if (query['hub.topic'] !== feed.websubTopicUrl) return reply.code(404).send();

      if (mode === 'subscribe') {
        if (feed.websubState !== 'pending' && feed.websubState !== 'active') {
          return reply.code(404).send();
        }
        const leaseSeconds = query['hub.lease_seconds'] ?? 0;
        await db
          .update(feeds)
          .set({
            websubState: 'active',
            websubLeaseExpiresAt: leaseSeconds ? new Date(Date.now() + leaseSeconds * 1000) : null,
          })
          .where(eq(feeds.id, feed.id));
        return reply.code(200).type('text/plain').send(challenge);
      }

      // mode === 'unsubscribe': agree only when we actually want out.
      if (feed.websubState !== 'inactive') return reply.code(404).send();
      return reply.code(200).type('text/plain').send(challenge);
    },
  );

  // Content distribution (W3C WebSub 7): the hub POSTs the feed document.
  app.post<{ Params: { token: string } }>(
    '/websub/callback/:token',
    {
      config: { rateLimit: WEBSUB_CALLBACK_RATE_LIMIT },
      // Runs after the rate limit and before the content-type parser, so an
      // unknown token never reads or buffers the request body.
      preParsing: (request, reply) => resolveCallbackFeed(request, reply, 410),
    },
    async (request, reply) => {
      const feed = callbackFeeds.get(request);
      // 410 tells the hub the subscription is gone for good (deleted feed).
      if (!feed) return reply.code(410).send();
      if (
        feed.websubState !== 'active' ||
        !feed.websubHubUrl ||
        !feed.websubTopicUrl ||
        feed.websubSecret === null
      ) {
        return reply.code(410).send();
      }

      const body = request.body;
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''), 'utf8');
      const signature = request.headers['x-hub-signature'];
      const valid =
        feed.websubSecret !== null &&
        verifySignature(
          feed.websubSecret,
          Array.isArray(signature) ? signature[0] : signature,
          raw,
        );
      if (!valid) {
        // Per spec 7.1: still 2xx (so the hub does not retry) but ignore.
        request.log.warn({ feedId: feed.id }, 'websub push with missing/invalid signature ignored');
        return reply.code(200).send();
      }

      try {
        const parsed = await parseFeedString(raw.toString('utf8'));
        await storeNewArticles(feed.id, feedArticleRows(feed.id, parsed));
        await db
          .update(feeds)
          .set({ lastFetchedAt: new Date(), lastError: null, failureCount: 0 })
          .where(eq(feeds.id, feed.id));
      } catch {
        // Thin or mangled ping: schedule an immediate poll instead (null
        // lastFetchedAt makes findDueFeeds pick the feed up next tick).
        await db.update(feeds).set({ lastFetchedAt: null }).where(eq(feeds.id, feed.id));
      }
      return reply.code(200).send();
    },
  );
}
