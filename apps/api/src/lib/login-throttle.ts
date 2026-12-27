import { createHash } from 'node:crypto';

/** Failed logins allowed per normalized identifier in the window. */
export const LOGIN_FAILURE_LIMIT = 5;
/** Window for the per-identifier login failure counter. */
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 10_000;

interface FailureEntry {
  count: number;
  resetAt: number;
}

const failures = new Map<string, FailureEntry>();

/**
 * Normalize the identifier and hash it. The map key has a fixed size, so a
 * caller cannot grow memory by sending long identifiers.
 */
function throttleKey(identifier: string): string {
  const normalized = identifier.trim().toLowerCase();
  return createHash('sha256').update(normalized).digest('base64url');
}

/**
 * Drop entries whose window has ended. Entries are inserted in non-decreasing
 * resetAt order, so the expired ones are at the front of the Map.
 */
function pruneExpired(now: number): void {
  for (const [key, entry] of failures) {
    if (entry.resetAt > now) break;
    failures.delete(key);
  }
}

/**
 * True when this identifier has too many recent failed logins. The counter is
 * keyed by the hashed normalized identifier, so attempts from many IPs share
 * one budget.
 */
export function isLoginThrottled(identifier: string): boolean {
  const key = throttleKey(identifier);
  const now = Date.now();
  pruneExpired(now);
  const entry = failures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= now) {
    failures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_FAILURE_LIMIT;
}

export function recordLoginFailure(identifier: string): void {
  const key = throttleKey(identifier);
  const now = Date.now();
  const existing = failures.get(key);
  if (existing && existing.resetAt > now) {
    existing.count++;
    return;
  }
  if (existing) failures.delete(key);
  pruneExpired(now);
  while (failures.size >= MAX_ENTRIES) {
    const oldest = failures.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
  failures.set(key, { count: 1, resetAt: now + LOGIN_FAILURE_WINDOW_MS });
}

export function clearLoginFailures(identifier: string): void {
  failures.delete(throttleKey(identifier));
}

/** Test hook: clear all per-identifier failure counters. */
export function resetLoginThrottle(): void {
  failures.clear();
}
