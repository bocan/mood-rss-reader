import { createHash } from 'node:crypto';

/** Attempts allowed per identifier or account in the window. */
export const LOGIN_FAILURE_LIMIT = 5;
/** Window for the per-identifier and per-account login counters. */
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_ENTRIES = 10_000;

interface FailureEntry {
  count: number;
  resetAt: number;
}

const failures = new Map<string, FailureEntry>();

/**
 * Hash normalized values into fixed-size keys. A caller cannot grow memory by
 * sending long identifiers, and the account scope is separate from the raw
 * identifier scope.
 */
function throttleKey(scope: 'identifier' | 'account', value: string): string {
  const normalized = scope === 'identifier' ? value.trim().toLowerCase() : value;
  return createHash('sha256').update(`${scope}:${normalized}`).digest('base64url');
}

function identifierKey(identifier: string): string {
  return throttleKey('identifier', identifier);
}

function accountKey(userId: string): string {
  return throttleKey('account', userId);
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

function isThrottled(key: string, now: number): boolean {
  pruneExpired(now);
  const entry = failures.get(key);
  if (!entry) return false;
  if (entry.resetAt <= now) {
    failures.delete(key);
    return false;
  }
  return entry.count >= LOGIN_FAILURE_LIMIT;
}

/**
 * Reserve one attempt synchronously, before any await. Returns false when the
 * window is already at its limit. A successful login clears the reservation;
 * a failed login leaves it counted.
 */
function reserve(key: string, now: number): boolean {
  pruneExpired(now);
  const existing = failures.get(key);
  if (existing && existing.resetAt > now) {
    if (existing.count >= LOGIN_FAILURE_LIMIT) return false;
    existing.count++;
    return true;
  }
  if (existing) failures.delete(key);
  pruneExpired(now);
  while (failures.size >= MAX_ENTRIES) {
    const oldest = failures.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    failures.delete(oldest);
  }
  failures.set(key, { count: 1, resetAt: now + LOGIN_FAILURE_WINDOW_MS });
  return true;
}

/** Reserve one attempt for a supplied username or email. */
export function reserveLoginAttempt(identifier: string): boolean {
  return reserve(identifierKey(identifier), Date.now());
}

/** Reserve one attempt against the resolved account, shared by username and email. */
export function reserveAccountAttempt(userId: string): boolean {
  return reserve(accountKey(userId), Date.now());
}

/** True when this identifier has used its attempt budget. */
export function isLoginThrottled(identifier: string): boolean {
  return isThrottled(identifierKey(identifier), Date.now());
}

export function recordLoginFailure(identifier: string): void {
  reserve(identifierKey(identifier), Date.now());
}

export function clearLoginFailures(identifier: string): void {
  failures.delete(identifierKey(identifier));
}

export function clearAccountFailures(userId: string): void {
  failures.delete(accountKey(userId));
}

/** Test hook: clear all per-identifier and per-account counters. */
export function resetLoginThrottle(): void {
  failures.clear();
}
