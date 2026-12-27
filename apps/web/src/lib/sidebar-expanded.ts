import { useSyncExternalStore } from 'react';
import { SIDEBAR_EXPANDED_STORAGE_KEY } from './storage-keys';

/**
 * Which sidebar folders are expanded. Shared across the tree (which toggles it)
 * and the keyboard layer (which walks only visible feeds), so both agree on what
 * is on screen. Backed by localStorage; a module-level store keeps every consumer
 * in sync on toggle without prop-drilling.
 */
const STORAGE_KEY = SIDEBAR_EXPANDED_STORAGE_KEY;

function load(): Set<string> {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

// Reassigned (not mutated) on every change so useSyncExternalStore sees a new
// identity and re-renders; a render with no toggle returns the same Set.
let snapshot = load();
const listeners = new Set<() => void>();

function persist() {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify([...snapshot]));
  } catch {
    // display preference only; ignore quota/private-mode failures
  }
}

function commit(next: Set<string>) {
  snapshot = next;
  persist();
  listeners.forEach((notify) => notify());
}

export function toggleFolderExpanded(id: string): void {
  const next = new Set(snapshot);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  commit(next);
}

/** Expand or collapse all of these folders at once (#46). */
export function setFoldersExpanded(ids: Iterable<string>, open: boolean): void {
  const next = new Set(snapshot);
  for (const id of ids) {
    if (open) next.add(id);
    else next.delete(id);
  }
  commit(next);
}

export function useExpandedFolders(): Set<string> {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => snapshot,
  );
}
