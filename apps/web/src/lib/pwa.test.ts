import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { installPlatform, useInstallPrompt, useOnlineStatus } from './pwa';

function setOnline(value: boolean) {
  Object.defineProperty(navigator, 'onLine', { value, configurable: true });
  window.dispatchEvent(new Event(value ? 'online' : 'offline'));
}

afterEach(() => {
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('useOnlineStatus', () => {
  test('reflects the initial navigator.onLine value', () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });
    const { result } = renderHook(() => useOnlineStatus());
    expect(result.current).toBe(false);
  });

  test('updates on offline and online events', () => {
    const { result } = renderHook(() => useOnlineStatus());
    expect(result.current).toBe(true);
    act(() => setOnline(false));
    expect(result.current).toBe(false);
    act(() => setOnline(true));
    expect(result.current).toBe(true);
  });
});

describe('installPlatform', () => {
  test('detects iPhone and iPad user agents', () => {
    expect(installPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('ios');
    expect(installPlatform('Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)')).toBe('ios');
  });

  test('detects iPadOS Safari with a desktop Mac user agent', () => {
    expect(installPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5)).toBe(
      'ios',
    );
    expect(installPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 0)).toBe(
      'desktop',
    );
  });

  test('detects Android and desktop browsers', () => {
    expect(installPlatform('Mozilla/5.0 (Linux; Android 15) Mobile')).toBe('android');
    expect(installPlatform('Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0')).toBe('desktop');
  });
});

describe('useInstallPrompt', () => {
  test('reports standalone when the app is installed', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true })),
    );
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.standalone).toBe(true);
    expect(result.current.canInstall).toBe(false);
  });

  test('captures beforeinstallprompt and clears after the prompt runs', async () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false })),
    );
    const { result } = renderHook(() => useInstallPrompt());
    expect(result.current.standalone).toBe(false);
    expect(result.current.canInstall).toBe(false);

    const prompt = vi.fn(async () => {});
    let outcome: (value: { outcome: 'accepted' | 'dismissed' }) => void = () => {};
    const userChoice = new Promise<{ outcome: 'accepted' | 'dismissed' }>((resolve) => {
      outcome = resolve;
    });
    const event = new Event('beforeinstallprompt', { cancelable: true });
    Object.assign(event, { prompt, userChoice });
    act(() => {
      window.dispatchEvent(event);
    });
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.canInstall).toBe(true);

    act(() => result.current.promptInstall());
    expect(prompt).toHaveBeenCalledOnce();
    await act(async () => {
      outcome({ outcome: 'accepted' });
      await userChoice;
    });
    expect(result.current.canInstall).toBe(false);
  });
});
