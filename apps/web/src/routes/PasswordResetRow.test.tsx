import type { AdminUser } from '@rss/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { UserRow } from './AdminPage';

const user: AdminUser = {
  id: 'u1',
  email: 'alice@example.com',
  username: 'alice',
  displayName: 'Alice',
  role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
  disabledAt: null,
};

let fetchMock: ReturnType<typeof vi.fn>;
afterEach(() => vi.unstubAllGlobals());

test('Reset password creates a one-time link and shows it in a read-only field', async () => {
  fetchMock = vi.fn(
    async () =>
      ({
        ok: true,
        status: 201,
        json: async () => ({
          link: '/reset-password?token=tok',
          expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      }) as Response,
  );
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <UserRow user={user} isSelf={false} />
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
  const field = await screen.findByRole('textbox', { name: 'Password reset link' });
  expect(field).toHaveValue(`${window.location.origin}/reset-password?token=tok`);
  expect(field).toHaveAttribute('readonly');
  expect(screen.getByText(/One-time link for Alice/)).toBeInTheDocument();
  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/admin/users/u1/password-reset',
      expect.objectContaining({ method: 'POST' }),
    ),
  );
});
