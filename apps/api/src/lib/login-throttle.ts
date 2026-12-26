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

function normalizeIdentifier(identifier: string): string {
  return identifier.trim().toLowerCase();
}

function prune(now: number): void {
  for (const [key, entry] of failures) {
    if (entry.resetAt <= now) failures.delete(key);
  }
  while (failures.size >= MAX_ENTRIES) {
    const oldest = failures.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
}

/**
 * True when this identifier has too many recent failed logins. The counter is
 * keyed by normalized identifier, so attempts from many IPs share one budget.
 */
export function isLoginThrottled(identifier: string): boolean {
  const key = normalizeIdentifier(identifier);
  const now = Date.now();
  const entry = failures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= now) {
    failures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_FAILURE_LIMIT;
}

export function recordLoginFailure(identifier: string): void {
  const key = normalizeIdentifier(identifier);
  const now = Date.now();
  const existing = failures.get(key);
  if (existing && existing.resetAt > now) {
    existing.count++;
    return;
  }
  if (failures.size >= MAX_ENTRIES) prune(now);
  failures.set(key, { count: 1, resetAt: now + LOGIN_FAILURE_WINDOW_MS });
}

export function clearLoginFailures(identifier: string): void {
  failures.delete(normalizeIdentifier(identifier));
}

/** Test hook: clear all per-identifier failure counters. */
export function resetLoginThrottle(): void {
  failures.clear();
}
