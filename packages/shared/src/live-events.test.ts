import { describe, expect, test } from 'vitest';
import { parseFeedArticlesEvent } from './live-events';

const feedId = '00000000-0000-4000-8000-000000000001';
const at = '2026-01-01T12:00:00.000Z';

describe('parseFeedArticlesEvent', () => {
  test('parses a valid event', () => {
    expect(parseFeedArticlesEvent(JSON.stringify({ feedId, count: 2, at }))).toEqual({
      feedId,
      count: 2,
      at,
    });
  });

  test.each([
    'not json',
    JSON.stringify({ feedId: 'not-a-uuid', count: 1, at }),
    JSON.stringify({ feedId, count: 0, at }),
    JSON.stringify({ feedId, count: 1.5, at }),
    JSON.stringify({ feedId, count: 1, at: 'not a date' }),
    JSON.stringify({ feedId, count: 1 }),
  ])('ignores invalid payload %s', (payload) => {
    expect(parseFeedArticlesEvent(payload)).toBeNull();
  });
});
