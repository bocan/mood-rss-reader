import type {
  ChangePasswordInput,
  LoginInput,
  PublicUser,
  RegisterInput,
  RegistrationMode,
  ResetPasswordInput,
  UpdateAccountInput,
} from '@rss/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, ApiRequestError } from './api';
import { clearClientCaches, expireSession, SESSION_KEY } from './client-cache';
import { readRememberedUser, rememberUser } from './offline-session';

/** The instance's registration mode; drives what the register page offers. */
export function useRegistrationMode() {
  return useQuery({
    queryKey: ['auth', 'registration-mode'],
    queryFn: () =>
      api<{ mode: RegistrationMode; setupTokenRequired?: boolean }>('/auth/registration-mode'),
    staleTime: 5 * 60_000,
  });
}

/** Current signed-in user, or null when anonymous. */
export function useSession() {
  const qc = useQueryClient();
  const [remembered] = useState(readRememberedUser);
  return useQuery<PublicUser | null>({
    queryKey: SESSION_KEY,
    queryFn: async () => {
      try {
        const user = await api<PublicUser>('/auth/me');
        rememberUser(user);
        return user;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) {
          await expireSession(qc);
          return null;
        }
        throw err;
      }
    },
    ...(remembered ? { initialData: remembered, initialDataUpdatedAt: 0 } : {}),
    staleTime: 5 * 60_000,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: LoginInput) =>
      api<PublicUser>('/auth/login', { method: 'POST', body: input }),
    onSuccess: async (user) => {
      await clearClientCaches(qc);
      rememberUser(user);
      qc.setQueryData(SESSION_KEY, user);
    },
  });
}

export function useRegister() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: RegisterInput) =>
      api<PublicUser>('/auth/register', { method: 'POST', body: input }),
    onSuccess: async (user) => {
      await clearClientCaches(qc);
      rememberUser(user);
      qc.setQueryData(SESSION_KEY, user);
    },
  });
}

/** Redeem an admin-created reset link, then sign in as the reset user. */
export function useResetPassword() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: ResetPasswordInput) =>
      api<PublicUser>('/auth/reset-password', { method: 'POST', body: input }),
    onSuccess: async (user) => {
      await clearClientCaches(qc);
      rememberUser(user);
      qc.setQueryData(SESSION_KEY, user);
    },
  });
}

/** Update the signed-in user's display name and/or email (SPEC-017). */
export function useUpdateAccount() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: UpdateAccountInput) =>
      api<PublicUser>('/auth/me', { method: 'PATCH', body: input }),
    onSuccess: (user) => {
      rememberUser(user);
      qc.setQueryData(SESSION_KEY, user);
    },
  });
}

/** Change the signed-in user's password after confirming the current one. */
export function useChangePassword() {
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: ChangePasswordInput) =>
      api<void>('/auth/change-password', { method: 'POST', body: input }),
  });
}

export const LOGOUT_MUTATION_KEY = ['logout'] as const;

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: LOGOUT_MUTATION_KEY,
    meta: { errorMessage: 'Could not sign out.' },
    // Sign out locally even when the network is down; the server logout is
    // attempted regardless of online state and is best effort.
    networkMode: 'always',
    onMutate: async () => {
      // Purge every trace of the signed-out user so nothing leaks to the next
      // account on a shared device (SPEC-013). The running logout mutation is
      // kept until it settles, then garbage-collected normally.
      await expireSession(qc, { keepMutationKey: LOGOUT_MUTATION_KEY });
    },
    mutationFn: async () => {
      try {
        await api<void>('/auth/logout', { method: 'POST' });
      } catch {
        // Local sign-out already happened; the server session may remain until
        // it expires or the next successful sign-out.
      }
    },
  });
}
