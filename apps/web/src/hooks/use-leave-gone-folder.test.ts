import { renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { useLeaveGoneFolder } from './use-leave-gone-folder';

type Props = { folderId: string | undefined; ids: Set<string> | undefined };

test('leaves once when the folder in view is deleted', () => {
  const leave = vi.fn();
  const { rerender } = renderHook(
    ({ folderId, ids }: Props) => useLeaveGoneFolder(folderId, ids, leave),
    { initialProps: { folderId: 'd1', ids: new Set(['d1', 'd2']) } },
  );
  expect(leave).not.toHaveBeenCalled();

  rerender({ folderId: 'd1', ids: new Set(['d2']) });
  expect(leave).toHaveBeenCalledOnce();

  rerender({ folderId: 'd1', ids: new Set(['d2']) });
  expect(leave).toHaveBeenCalledOnce();
});

test('does not bounce while the folder list is still loading', () => {
  const leave = vi.fn();
  renderHook(({ folderId, ids }: Props) => useLeaveGoneFolder(folderId, ids, leave), {
    initialProps: { folderId: 'd1', ids: undefined },
  });
  expect(leave).not.toHaveBeenCalled();
});

test('scopes with no folder never leave', () => {
  const leave = vi.fn();
  renderHook(({ folderId, ids }: Props) => useLeaveGoneFolder(folderId, ids, leave), {
    initialProps: { folderId: undefined, ids: new Set<string>() },
  });
  expect(leave).not.toHaveBeenCalled();
});
