import type { NotificationSettingsDto } from '@rss/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { NotificationsSection } from './SettingsPage';

const settings: NotificationSettingsDto = {
  mode: 'off',
  targetUrl: null,
  quietHoursStart: null,
  quietHoursEnd: null,
  timezone: 'UTC',
};

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(
    async (_url: string, init?: RequestInit) =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          ...settings,
          ...JSON.parse(String(init?.body ?? '{}')),
        }),
      }) as Response,
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function renderSection(initial: Partial<NotificationSettingsDto> = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['notifications'], { ...settings, ...initial });
  return render(
    <QueryClientProvider client={qc}>
      <NotificationsSection />
    </QueryClientProvider>,
  );
}

const calls = (method: string) =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method === method)
    .map(([url, init]) => ({
      url,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }));

test('saves mode, target URL, quiet hours, and the browser timezone', async () => {
  renderSection();
  fireEvent.click(screen.getByRole('button', { name: 'All feeds' }));
  fireEvent.change(screen.getByRole('textbox', { name: 'Notification URL' }), {
    target: { value: 'https://hooks.example/notifications' },
  });
  fireEvent.change(screen.getByLabelText('Quiet hours start'), { target: { value: '22:00' } });
  fireEvent.change(screen.getByLabelText('Quiet hours end'), { target: { value: '07:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save notifications' }));

  await waitFor(() => expect(calls('PUT')).toHaveLength(1));
  expect(calls('PUT')[0]!.url).toBe('/api/notifications');
  expect(calls('PUT')[0]!.body).toMatchObject({
    mode: 'all',
    targetUrl: 'https://hooks.example/notifications',
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
  });
  expect(typeof calls('PUT')[0]!.body.timezone).toBe('string');
});

test('requires a URL for an active mode and pairs the quiet fields', () => {
  renderSection();
  fireEvent.click(screen.getByRole('button', { name: 'Must read' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save notifications' }));
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Add a notification URL before turning notifications on.',
  );
  expect(calls('PUT')).toEqual([]);

  fireEvent.change(screen.getByRole('textbox', { name: 'Notification URL' }), {
    target: { value: 'https://hooks.example/notifications' },
  });
  fireEvent.change(screen.getByLabelText('Quiet hours start'), { target: { value: '22:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save notifications' }));
  expect(screen.getByRole('alert')).toHaveTextContent(
    'Set both quiet hour fields, or leave both blank.',
  );
  expect(calls('PUT')).toEqual([]);
});

test('Send test is disabled until a saved target exists', () => {
  renderSection();
  expect(screen.getByRole('button', { name: 'Send test' })).toBeDisabled();
  expect(screen.queryByRole('button', { name: 'Remove target' })).toBeNull();
});

test('Send test uses the saved target', async () => {
  renderSection({ targetUrl: 'https://hooks.example/saved' });
  const testButton = screen.getByRole('button', { name: 'Send test' });
  expect(testButton).toBeEnabled();
  fireEvent.click(testButton);
  await waitFor(() => expect(calls('POST')).toHaveLength(1));
  expect(calls('POST')[0]!.url).toBe('/api/notifications/test');
});

test('Remove target clears the saved URL and turns notifications off', async () => {
  renderSection({ mode: 'all', targetUrl: 'https://hooks.example/saved' });
  fireEvent.click(screen.getByRole('button', { name: 'Remove target' }));
  await waitFor(() => expect(calls('DELETE')).toHaveLength(1));
  expect(calls('DELETE')[0]!.url).toBe('/api/notifications/target');
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true'),
  );
  expect(screen.getByRole('textbox', { name: 'Notification URL' })).toHaveValue('');
  expect(screen.queryByRole('button', { name: 'Remove target' })).toBeNull();
});
