import type { NotificationSettingsDto, UpdateNotificationSettingsInput } from '@rss/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';

const NOTIFICATIONS_KEY = ['notifications'] as const;

export function useNotificationSettings() {
  return useQuery({
    queryKey: NOTIFICATIONS_KEY,
    queryFn: () => api<NotificationSettingsDto>('/notifications'),
  });
}

export function useUpdateNotificationSettings() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: (input: UpdateNotificationSettingsInput) =>
      api<NotificationSettingsDto>('/notifications', { method: 'PUT', body: input }),
    onSuccess: (data) => qc.setQueryData(NOTIFICATIONS_KEY, data),
  });
}

export function useDeleteNotificationTarget() {
  const qc = useQueryClient();
  return useMutation({
    meta: { inlineError: true },
    mutationFn: () => api<NotificationSettingsDto>('/notifications/target', { method: 'DELETE' }),
    onSuccess: (data) => qc.setQueryData(NOTIFICATIONS_KEY, data),
  });
}

export function useTestNotification() {
  return useMutation({
    meta: { errorMessage: 'Could not send the test notification.' },
    mutationFn: () => api<{ ok: true }>('/notifications/test', { method: 'POST' }),
  });
}
