import type { FastifyInstance } from 'fastify';
import {
  ensureFeedEventListener,
  feedEventHub,
  FEED_EVENT_KEEPALIVE_MS,
  sseEventBlock,
  stopFeedEventListener,
  type FeedEventConnection,
} from '../lib/feed-events.js';

/**
 * Authenticated Server-Sent Events stream. The session cookie is checked by
 * the normal auth hook; only feed ids, counts, and event times are sent.
 */
export async function eventRoutes(app: FastifyInstance): Promise<void> {
  app.get('/events', { preHandler: app.requireAuth }, async (request, reply) => {
    const user = request.user!;
    if (!feedEventHub.canAdd(user.id)) {
      return reply.code(429).send({
        error: 'too_many_event_streams',
        message: 'Too many open live update connections.',
        statusCode: 429,
      });
    }

    // Finish LISTEN before announcing the stream as connected, so the first
    // event after connect is not missed. If it fails, polling is the fallback.
    try {
      await ensureFeedEventListener();
    } catch {
      request.log.warn({ userId: user.id }, 'live event listener unavailable');
    }
    if (request.raw.destroyed || reply.raw.destroyed) return;
    // Another tab may have connected while the listener was starting.
    if (!feedEventHub.canAdd(user.id)) {
      return reply.code(429).send({
        error: 'too_many_event_streams',
        message: 'Too many open live update connections.',
        statusCode: 429,
      });
    }

    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 5000\n\n: connected\n\n');

    const connection: FeedEventConnection = {
      userId: user.id,
      send(event) {
        if (res.writableEnded || res.destroyed) return;
        res.write(sseEventBlock(event));
      },
      close() {
        if (!res.writableEnded) res.end();
      },
    };
    feedEventHub.add(connection);

    const heartbeat = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
    }, FEED_EVENT_KEEPALIVE_MS);
    heartbeat.unref?.();

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      feedEventHub.remove(connection);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  app.addHook('onClose', async () => {
    feedEventHub.closeAll();
    await stopFeedEventListener();
  });
}
