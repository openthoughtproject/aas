import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { post } from './api';

/**
 * Setting the machine up from the console (POST /setup), so the person does almost nothing in a terminal: find the
 * coding agents and connect each with its provider's key, add a project by choosing its folder, register the passkey.
 * Keys go straight to the Sentinel, which keeps them owner-only; nothing here ever shows one again.
 */
export type FoundAgent = {
  readonly name: string;
  readonly label: string;
  readonly provider: string;
  readonly keyHint: string;
  readonly install: string;
  readonly found: string | null;
  readonly setUp: boolean;
  readonly model: string;
};
export type Detected = { readonly agents: readonly FoundAgent[]; readonly isolation: string; readonly agentHost: boolean };
export type Folder = { readonly name: string; readonly path: string; readonly git: boolean; readonly project: boolean };
export type Folders = { readonly path: string; readonly parent: string | null; readonly home: string; readonly folders: readonly Folder[] };

export const useDetect = () => useQuery({ queryKey: ['setup', 'detect'], queryFn: () => post<Detected>('/setup', { op: 'detect' }), staleTime: 5000 });

export function useConnect() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: { name: string; key: string; model: string; binary?: string }) => post<{ agent: string }>('/setup', { op: 'connect', ...a }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['setup'] });
      await qc.invalidateQueries({ queryKey: ['console'] });
    },
  });
}

export const useFolders = (path: string | null) => useQuery({ queryKey: ['setup', 'folders', path], queryFn: () => post<Folders>('/setup', { op: 'folders', ...(path === null ? {} : { path }) }) });

export function useAddProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (a: { path: string; name: string; commitLibrary: boolean }) => post<{ project: string; id: string }>('/setup', { op: 'project', ...a }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['console'] }),
  });
}

export const useRegisterLink = () => useMutation({ mutationFn: (project: string) => post<{ url: string }>('/setup', { op: 'register', project }) });
