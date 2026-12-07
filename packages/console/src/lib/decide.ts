import { useMutation, useQueryClient } from '@tanstack/react-query';
import { passkey, post, type Challenge } from './api';
import { needsPasskey } from './status';
import type { Pending } from './types';

/**
 * Deciding a request. Authority (permissions, prices, libraries, budgets, passkeys) is decided with a passkey over a
 * challenge the project makes for exactly the text shown; the work itself (judging a goal, a plan, ending a run) is
 * the person's word in this session, recorded as made without a passkey.
 */
export function useDecide() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ project, requests, decision }: { project: string; requests: readonly Pending[]; decision: 'approve' | 'deny' }) => {
      const withKey = requests.filter((r) => needsPasskey(r));
      const plain = requests.filter((r) => !needsPasskey(r));
      for (const r of plain) await post('/answer', { project, request: r.id, decision });
      if (withKey.length > 0) {
        const c = await post<Challenge>('/challenge', { project, requestIds: withKey.map((r) => r.id), requestHashes: withKey.map((r) => r.requestHash), decision });
        const proof = await passkey(c);
        await post('/decide', { project, requestIds: withKey.map((r) => r.id), decision, ...proof });
      }
      return { decided: requests.length, passkey: withKey.length > 0 };
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['console'] }),
  });
}
