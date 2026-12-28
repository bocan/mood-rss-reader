import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, expect, test, vi } from 'vitest';
import { ApiRequestError } from '@/lib/api';
import type * as AuthModule from '@/lib/auth';
import { ResetPasswordPage } from './ResetPasswordPage';

const reset = vi.hoisted(() => ({
  mutate: vi.fn(),
  isPending: false,
}));

vi.mock('@/lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof AuthModule>();
  return { ...actual, useResetPassword: () => reset };
});

beforeEach(() => {
  reset.isPending = false;
  reset.mutate.mockReset();
});

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/" element={<p>reader home</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

test('a link with no token says so and offers sign in', () => {
  renderAt('/reset-password');
  expect(screen.getByText('This reset link has no token.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Go to sign in' })).toHaveAttribute('href', '/login');
  expect(screen.queryByRole('button', { name: 'Reset password' })).not.toBeInTheDocument();
});

test('the form validates length and match before it can submit', () => {
  renderAt('/reset-password?token=tok');
  const password = screen.getByLabelText('New password');
  const confirm = screen.getByLabelText('Confirm new password');
  const submit = screen.getByRole('button', { name: 'Reset password' });
  expect(submit).toBeDisabled();

  fireEvent.change(password, { target: { value: 'short' } });
  expect(screen.getByText('Use at least 8 characters.')).toBeInTheDocument();
  expect(submit).toBeDisabled();

  fireEvent.change(password, { target: { value: 'newpassword9' } });
  fireEvent.change(confirm, { target: { value: 'otherpassword9' } });
  expect(screen.getByText('Passwords do not match.')).toBeInTheDocument();
  expect(submit).toBeDisabled();

  fireEvent.change(confirm, { target: { value: 'newpassword9' } });
  expect(submit).toBeEnabled();
});

test('a valid submit redeems the token and opens the reader', async () => {
  reset.mutate.mockImplementation((_input: unknown, opts?: { onSuccess?: () => void }) =>
    opts?.onSuccess?.(),
  );
  renderAt('/reset-password?token=tok');
  fireEvent.change(screen.getByLabelText('New password'), {
    target: { value: 'newpassword9' },
  });
  fireEvent.change(screen.getByLabelText('Confirm new password'), {
    target: { value: 'newpassword9' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
  expect(reset.mutate).toHaveBeenCalledWith(
    { token: 'tok', newPassword: 'newpassword9' },
    expect.objectContaining({ onSuccess: expect.any(Function), onError: expect.any(Function) }),
  );
  expect(await screen.findByText('reader home')).toBeInTheDocument();
});

test('a server error is shown on the form', () => {
  reset.mutate.mockImplementation((_input: unknown, opts?: { onError?: (err: unknown) => void }) =>
    opts?.onError?.(
      new ApiRequestError(
        400,
        {
          error: 'invalid_reset_token',
          message: 'This password reset link is invalid or has expired.',
          statusCode: 400,
        },
        '/auth/reset-password',
      ),
    ),
  );
  renderAt('/reset-password?token=expired');
  fireEvent.change(screen.getByLabelText('New password'), {
    target: { value: 'newpassword9' },
  });
  fireEvent.change(screen.getByLabelText('Confirm new password'), {
    target: { value: 'newpassword9' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Reset password' }));
  expect(screen.getByRole('alert')).toHaveTextContent(
    'This password reset link is invalid or has expired.',
  );
});
