import { FEED_ARTICLES_EVENT, type FeedArticlesEvent } from '@rss/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  FeedEventHub,
  MAX_FEED_EVENT_CONNECTIONS_PER_USER,
  sseEventBlock,
  type FeedEventConnection,
} from './feed-events.js';

const event: FeedArticlesEvent = {
  feedId: '00000000-0000-4000-8000-000000000001',
  count: 2,
  at: '2026-01-01T12:00:00.000Z',
};

function connection(userId: string, overrides: Partial<FeedEventConnection> = {}) {
  const sent: FeedArticlesEvent[] = [];
  const close = vi.fn();
  const conn: FeedEventConnection = {
    userId,
    send: (e) => sent.push(e),
    close,
    ...overrides,
  };
  return { conn, sent, close };
}

describe('FeedEventHub', () => {
  test('sends only to the given users and all of their connections', () => {
    const hub = new FeedEventHub();
    const a1 = connection('a');
    const a2 = connection('a');
    const b = connection('b');
    hub.add(a1.conn);
    hub.add(a2.conn);
    hub.add(b.conn);

    hub.send(['a'], event);
    expect(a1.sent).toEqual([event]);
    expect(a2.sent).toEqual([event]);
    expect(b.sent).toEqual([]);
  });

  test('a throwing connection is removed and does not stop another', () => {
    const hub = new FeedEventHub();
    const bad = connection('a', {
      send: () => {
        throw new Error('socket closed');
      },
    });
    const good = connection('a');
    hub.add(bad.conn);
    hub.add(good.conn);

    hub.send(['a'], event);
    expect(good.sent).toEqual([event]);
    expect(hub.countForUser('a')).toBe(1);
  });

  test('enforces the per-user connection limit and frees a slot on remove', () => {
    const hub = new FeedEventHub();
    const connections = Array.from({ length: MAX_FEED_EVENT_CONNECTIONS_PER_USER }, () =>
      connection('a'),
    );
    for (const c of connections) expect(hub.add(c.conn)).toBe(true);
    expect(hub.canAdd('a')).toBe(false);
    expect(hub.add(connection('a').conn)).toBe(false);
    expect(hub.canAdd('b')).toBe(true);

    hub.remove(connections[0]!.conn);
    expect(hub.canAdd('a')).toBe(true);
    expect(hub.countForUser('a')).toBe(MAX_FEED_EVENT_CONNECTIONS_PER_USER - 1);
  });

  test('closeAll closes every connection and clears the hub', () => {
    const hub = new FeedEventHub();
    const a = connection('a');
    const b = connection('b');
    hub.add(a.conn);
    hub.add(b.conn);

    hub.closeAll();
    expect(a.close).toHaveBeenCalledOnce();
    expect(b.close).toHaveBeenCalledOnce();
    expect(hub.userIds()).toEqual([]);
    expect(hub.countForUser('a')).toBe(0);
  });
});

test('sseEventBlock formats an event frame', () => {
  expect(sseEventBlock(event)).toBe(
    `event: ${FEED_ARTICLES_EVENT}\ndata: ${JSON.stringify(event)}\n\n`,
  );
});
