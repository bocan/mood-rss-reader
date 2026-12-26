import type {
  ChangePasswordInput,
  LoginInput,
  PublicUser,
  RegisterInput,
  RegistrationMode,
  UpdateAccountInput,
} from '@rss/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { del } from 'idb-keyval';
import { api, ApiRequestError } from './api';
import { CACHE_KEY } from './persister';

const SESSION_KEY = ['auth', 'me'] as const;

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
  return useQuery<PublicUser | null>({
    queryKey: SESSION_KEY,
    queryFn: async () => {
      try {
        return await api<PublicUser>('/auth/me');
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) return null;
        throw err;
      }
    },
    staleTime: 5 * 60_000,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: LoginInput) =>
      api<PublicUser>('/auth/login', { method: 'POST', body: input }),
    onSuccess: (user) => qc.setQueryData(SESSION_KEY, user),
  });
}

export function useRegister() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: RegisterInput) =>
      api<PublicUser>('/auth/register', { method: 'POST', body: input }),
    onSuccess: (user) => qc.setQueryData(SESSION_KEY, user),
  });
}

/** Update the signed-in user's display name and/or email (SPEC-017). */
export function useUpdateAccount() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: UpdateAccountInput) =>
      api<PublicUser>('/auth/me', { method: 'PATCH', body: input }),
    onSuccess: (user) => qc.setQueryData(SESSION_KEY, user),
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

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    meta: { errorMessage: 'Could not sign out.' },
    mutationFn: () => api<void>('/auth/logout', { method: 'POST' }),
    onSuccess: async () => {
      // Purge every trace of the signed-out user so nothing leaks to the next
      // account on a shared device: in-memory cache, the persisted IndexedDB
      // copy, and the service worker's API response cache (SPEC-013).
      qc.clear();
      await del(CACHE_KEY).catch(() => {});
      if ('caches' in window) await caches.delete('api-cache').catch(() => {});
      qc.setQueryData(SESSION_KEY, null);
    },
  });
}
