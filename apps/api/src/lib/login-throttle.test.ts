import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  LOGIN_FAILURE_LIMIT,
  LOGIN_FAILURE_WINDOW_MS,
  clearAccountFailures,
  clearLoginFailures,
  isLoginThrottled,
  recordLoginFailure,
  reserveAccountAttempt,
  reserveLoginAttempt,
  resetLoginThrottle,
} from './login-throttle.js';

describe('login throttle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetLoginThrottle();
  });

  afterEach(() => {
    resetLoginThrottle();
    vi.useRealTimers();
  });

  test('shares one budget across case and whitespace variants', () => {
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) recordLoginFailure(' Alice ');
    expect(isLoginThrottled('alice')).toBe(true);
    clearLoginFailures('ALICE');
    expect(isLoginThrottled('alice')).toBe(false);
  });

  test('forgets failures after the window', () => {
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) recordLoginFailure('alice');
    expect(isLoginThrottled('alice')).toBe(true);
    vi.advanceTimersByTime(LOGIN_FAILURE_WINDOW_MS);
    expect(isLoginThrottled('alice')).toBe(false);
  });

  test('starts a new count when an expired identifier fails again', () => {
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) recordLoginFailure('alice');
    vi.advanceTimersByTime(LOGIN_FAILURE_WINDOW_MS);
    recordLoginFailure('alice');
    expect(isLoginThrottled('alice')).toBe(false);
  });

  test('handles a very large identifier with a fixed-size key', () => {
    const huge = 'x'.repeat(1_000_000);
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) recordLoginFailure(huge);
    expect(isLoginThrottled(huge)).toBe(true);
  });

  test('reservations stop at the limit and clear separately for account scope', () => {
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i++) {
      expect(reserveLoginAttempt('alice')).toBe(true);
    }
    expect(reserveLoginAttempt('alice')).toBe(false);
    expect(reserveAccountAttempt('u1')).toBe(true);
    clearAccountFailures('u1');
    expect(reserveAccountAttempt('u1')).toBe(true);
    clearLoginFailures('alice');
    expect(reserveLoginAttempt('alice')).toBe(true);
  });
});
