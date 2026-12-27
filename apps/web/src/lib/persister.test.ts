import type { Mutation, Query } from '@tanstack/react-query';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, test } from 'vitest';
import {
  pruneNonReplayablePausedMutations,
  shouldDehydrateMutation,
  shouldDehydrateQuery,
} from './persister';

const q = (key: readonly unknown[]) => ({ queryKey: key }) as unknown as Query;
const paused = (key?: readonly unknown[]) =>
  ({
    state: { isPaused: true },
    options: { mutationKey: key },
  }) as unknown as Mutation;

describe('shouldDehydrateQuery', () => {
  test('persists the whitelisted content queries', () => {
    expect(shouldDehydrateQuery(q(['articles', { feedId: 'x' }]))).toBe(true);
    expect(shouldDehydrateQuery(q(['article', 'id-1']))).toBe(true);
    expect(shouldDehydrateQuery(q(['article', 'id-1', 'readable']))).toBe(true);
    expect(shouldDehydrateQuery(q(['feeds']))).toBe(true);
    expect(shouldDehydrateQuery(q(['counts']))).toBe(true);
  });

  test('never persists the session or search results', () => {
    expect(shouldDehydrateQuery(q(['auth', 'me']))).toBe(false);
    expect(shouldDehydrateQuery(q(['search', 'query']))).toBe(false);
    expect(shouldDehydrateQuery(q(['settings']))).toBe(false);
    expect(shouldDehydrateQuery(q(['admin', 'users']))).toBe(false);
  });

  test('never persists article lists with a search query', () => {
    expect(shouldDehydrateQuery(q(['articles', { q: 'secret', sort: 'newest' }]))).toBe(false);
    expect(shouldDehydrateQuery(q(['articles', { q: '  ', sort: 'newest' }]))).toBe(true);
    expect(shouldDehydrateQuery(q(['articles', { feedId: 'x', sort: 'newest' }]))).toBe(true);
  });
});

describe('shouldDehydrateMutation', () => {
  test('persists only paused replayable read-state mutations', () => {
    expect(shouldDehydrateMutation(paused(['toggle-state']))).toBe(true);
    expect(shouldDehydrateMutation(paused(['mark-read']))).toBe(true);
    expect(shouldDehydrateMutation(paused(['mark-unread']))).toBe(true);
    expect(shouldDehydrateMutation(paused(['settings']))).toBe(false);
    expect(shouldDehydrateMutation(paused(['feeds']))).toBe(false);
    expect(shouldDehydrateMutation(paused([]))).toBe(false);
    expect(shouldDehydrateMutation(paused())).toBe(false);
  });

  test('does not persist a settled replayable mutation', () => {
    const mutation = {
      state: { isPaused: false },
      options: { mutationKey: ['toggle-state'] },
    } as unknown as Mutation;
    expect(shouldDehydrateMutation(mutation)).toBe(false);
  });
});

describe('pruneNonReplayablePausedMutations', () => {
  test('drops old persisted paused mutations without a replayable key', () => {
    const qc = new QueryClient();
    const pausedState = { status: 'pending', isPaused: true } as never;
    qc.getMutationCache().build(qc, { mutationKey: ['settings'] }, pausedState);
    qc.getMutationCache().build(qc, { mutationKey: ['toggle-state'] }, pausedState);
    qc.getMutationCache().build(qc, { mutationFn: async () => {} }, pausedState);

    pruneNonReplayablePausedMutations(qc);

    expect(
      qc
        .getMutationCache()
        .getAll()
        .map((m) => m.options.mutationKey),
    ).toEqual([['toggle-state']]);
  });
});
