import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { liveQueryOptions } from '@/lib/live-refresh';
import { useLiveEvents } from './live-events';

class FakeEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(public readonly url: string) {
    super();
    FakeEventSource.instances.push(this);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  open() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.(new Event('open'));
  }

  emit(data: unknown) {
    this.open();
    this.dispatchEvent(new MessageEvent('articles', { data: JSON.stringify(data) }));
  }

  drop() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.(new Event('error'));
  }
}

const event = {
  feedId: '00000000-0000-4000-8000-000000000001',
  count: 3,
  at: '2026-01-01T12:00:00.000Z',
};

beforeEach(() => {
  FakeEventSource.instances = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function run() {
  const qc = new QueryClient();
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const view = renderHook(() => useLiveEvents(), { wrapper });
  return { invalidate, view };
}

test('connects to /api/events and invalidates only the live query roots', () => {
  const { invalidate } = run();
  expect(FakeEventSource.instances).toHaveLength(1);
  expect(FakeEventSource.instances[0]!.url).toBe('/api/events');

  FakeEventSource.instances[0]!.emit(event);
  const keys = invalidate.mock.calls.map(([filters]) => filters?.queryKey);
  expect(keys).toEqual([['counts'], ['feeds'], ['new-articles']]);
  expect(keys).not.toContainEqual(['articles']);
});

test('ignores malformed events', () => {
  const { invalidate } = run();
  FakeEventSource.instances[0]!.open();
  FakeEventSource.instances[0]!.dispatchEvent(
    new MessageEvent('articles', { data: JSON.stringify({ feedId: 'bad' }) }),
  );
  expect(invalidate).not.toHaveBeenCalled();
});

test('reconnects with backoff after the stream closes', () => {
  vi.useFakeTimers();
  const { view } = run();
  expect(FakeEventSource.instances).toHaveLength(1);

  FakeEventSource.instances[0]!.drop();
  expect(FakeEventSource.instances).toHaveLength(1);
  act(() => vi.advanceTimersByTime(1000));
  expect(FakeEventSource.instances).toHaveLength(2);
  expect(FakeEventSource.instances[1]!.url).toBe('/api/events');
  expect(FakeEventSource.instances[0]!.readyState).toBe(FakeEventSource.CLOSED);

  view.unmount();
  expect(FakeEventSource.instances[1]!.readyState).toBe(FakeEventSource.CLOSED);
});

test('the 3-minute polling fallback remains configured', () => {
  expect(liveQueryOptions.refetchInterval).toBe(3 * 60 * 1000);
});
