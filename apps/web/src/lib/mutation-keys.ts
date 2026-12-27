// Stable mutation keys for the only offline-queued mutations (SPEC-013):
// read/star toggles, mark-read, and its Undo. Everything else must not be
// persisted as paused.
export const TOGGLE_STATE_KEY = ['toggle-state'] as const;
export const MARK_READ_KEY = ['mark-read'] as const;
export const MARK_UNREAD_KEY = ['mark-unread'] as const;

const REPLAYABLE_KEYS: readonly (readonly unknown[])[] = [
  TOGGLE_STATE_KEY,
  MARK_READ_KEY,
  MARK_UNREAD_KEY,
];

export function isReplayableMutationKey(key: readonly unknown[] | undefined): boolean {
  if (!key) return false;
  return REPLAYABLE_KEYS.some(
    (candidate) =>
      candidate.length === key.length && candidate.every((part, index) => part === key[index]),
  );
}
