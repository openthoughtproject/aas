import { useMutation, useQueryClient } from '@tanstack/react-query';
import { post } from './api';

/**
 * What the console asks the Sentinel to do. Starting, stopping and judging need only this page's session; anything
 * that grants authority goes through a passkey instead (lib/passkey-decide.ts).
 */
export function useAct<T, A extends Record<string, unknown>>(path: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (args: A) => post<T>(path, args),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['console'] }),
  });
}

export type Started = { readonly request: string; readonly group: string; readonly requests: readonly string[] };
export const useStart = () => useAct<Started, { project: string; group: string; hours?: number; budget?: string }>('/start');
export const useStop = () => useAct<unknown, { project: string; group: string }>('/stop');
export const useAnswer = () => useAct<unknown, { project: string; request: string; decision: 'approve' | 'deny' }>('/answer');
export const useDiff = () => useMutation({ mutationFn: (a: { project: string; attempt: string; path: string }) => post<{ before: string | null; after: string | null }>('/diff', a) });
