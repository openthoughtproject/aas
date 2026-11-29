import { AasFailure } from '../failure.js';
import type { ManifestKind } from '../canonical/domain.js';
import type { Authority } from './authority.js';
import { authorityWithin, excess } from './authority.js';
import type { ToolManifest } from './tools.js';
import { checkToolSource } from './tools.js';

/**
 * The factory's deterministic validation (catalogue "Factory request"; decision log §25, §26; invariants 4
 * and 10). A model drafts; code decides. A draft is checked for its shape, for what its code reaches against
 * what it declares, and for what it declares against the ceiling of the request; the requester, the drafter
 * and the approver are three different lineages; and protected kinds can never be drafted at all.
 */

/** What the factory may draft: never a protected kind (invariant 10, by type). */
export type DraftableKind = Exclude<ManifestKind, 'sentinel' | 'project' | 'factory'>;
export const PROTECTED_KINDS: readonly ManifestKind[] = ['sentinel', 'project', 'factory'];

export function isDraftable(kind: string): kind is DraftableKind {
  return kind.length > 0 && !(PROTECTED_KINDS as readonly string[]).includes(kind);
}

/** What a tool's code reaches, read from what it loads: Node's own network, process and file modules. */
export function reachOf(m: ToolManifest): { network: boolean; commands: boolean; files: boolean } {
  const code = Object.values(m.spec.source.files).join('\n');
  const loads = (mods: string): boolean => new RegExp(`(require\\(\\s*|from\\s+|import\\(\\s*)['"](node:)?(${mods})['"]`).test(code);
  return { network: loads('net|http|https|http2|dgram|tls|dns'), commands: loads('child_process|worker_threads|cluster|vm'), files: loads('fs|fs/promises') };
}

const refuse = (why: string, details: unknown = {}): never => {
  throw new AasFailure('denied.outside_authority', `The draft is refused: ${why}.`, details);
};

/**
 * Validates a drafted tool against its request's ceiling. Anything it cannot read statically (dynamic
 * `require`, `eval`, `Function`) is refused rather than guessed about.
 */
export function validateDraft(m: ToolManifest, ceiling: Authority): void {
  checkToolSource(m.spec.source);
  const code = Object.values(m.spec.source.files).join('\n');
  if (/\brequire\s*\(\s*[^'"\s]|\bimport\s*\(\s*[^'"\s]|\beval\s*\(|\bnew\s+Function\b|\bFunction\s*\(|process\.binding|process\.dlopen/.test(code)) refuse('its code loads or runs something it does not name');
  const reach = reachOf(m);
  const d = m.spec.declared;
  if (reach.network && d.network.mode === 'off') refuse('its code reaches the network, which it does not declare');
  if (reach.commands && d.commands.length === 0) refuse('its code starts processes, which it does not declare');
  if (reach.files && d.files.read.length === 0 && d.files.write.length === 0) refuse('its code reads or writes files, which it does not declare');
  if (!authorityWithin(d, ceiling)) refuse('it declares more than the request\'s ceiling', { excess: excess(d, ceiling) });
}

/** Invariant 4: the requester, the drafter and the approver of anything new are three different lineages. */
export function checkParties(requester: string, drafter: string, approver?: string): void {
  if (requester === drafter) refuse('the requester drafted it');
  if (approver !== undefined && (approver === requester || approver === drafter)) refuse('its approver also requested or drafted it');
}
