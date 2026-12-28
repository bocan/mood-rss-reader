import { useQuery, type QueryClient } from '@tanstack/react-query';
import { api } from './api';

/** Runtime limits the server exposes to the browser. */
export interface InstanceConfig {
  opmlMaxBytes: number;
}

const configQuery = {
  queryKey: ['instance-config'] as const,
  queryFn: () => api<InstanceConfig>('/config'),
  staleTime: 5 * 60_000,
};

/** Load the instance config once and keep it for the session. */
export function useInstanceConfig() {
  return useQuery(configQuery);
}

/** Fetch the config imperatively when a picker needs it before the query lands. */
export function fetchInstanceConfig(queryClient: QueryClient) {
  return queryClient.fetchQuery(configQuery);
}
