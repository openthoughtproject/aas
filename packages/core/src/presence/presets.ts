import { AasFailure } from '../failure.js';
import type { Preset } from '../wall/contracts.js';

/**
 * Autonomy presets as data (decision log §26, §30; "Approvals by preset"). What each kind of action needs
 * under each preset: the human's decision (`ask`), a record the human sees afterwards with the Sentinel's
 * own approval (`notify`), or nothing (`allow`). A new network host asks in every preset (§26). Basic
 * isolation allows `observe` and `supervised` only; `autonomous` needs Standard isolation (§42).
 */

export type ActionKind =
  | 'any' | 'loosen_permissions' | 'install_package' | 'exceed_budget' | 'promote_learning' | 'new_network_host'
  | 'delete_outside_scratch' | 'external_write' | 'replace_supervisor' | 'group_beyond_ceiling';
export type Need = 'ask' | 'notify' | 'allow';

const TABLE: Readonly<Record<ActionKind, Readonly<Record<Preset, Need>>>> = {
  any: { observe: 'ask', supervised: 'allow', autonomous: 'allow' },
  loosen_permissions: { observe: 'ask', supervised: 'ask', autonomous: 'ask' },
  install_package: { observe: 'ask', supervised: 'ask', autonomous: 'ask' },
  exceed_budget: { observe: 'ask', supervised: 'ask', autonomous: 'ask' },
  promote_learning: { observe: 'ask', supervised: 'ask', autonomous: 'ask' },
  new_network_host: { observe: 'ask', supervised: 'ask', autonomous: 'ask' },
  delete_outside_scratch: { observe: 'ask', supervised: 'ask', autonomous: 'notify' },
  external_write: { observe: 'ask', supervised: 'ask', autonomous: 'notify' },
  replace_supervisor: { observe: 'ask', supervised: 'ask', autonomous: 'notify' },
  group_beyond_ceiling: { observe: 'ask', supervised: 'ask', autonomous: 'ask' },
};

/** What this kind of action needs under this preset. An unknown preset or kind asks: it fails closed. */
export function needsHuman(kind: ActionKind, preset: Preset): Need {
  const row = (TABLE as Record<string, Record<string, Need> | undefined>)[kind];
  return row?.[preset] ?? 'ask';
}

/** Refuses `autonomous` without Standard isolation (§42). */
export function checkPreset(preset: Preset, isolation: 'standard' | 'basic' | 'propose_only'): void {
  if (preset === 'autonomous' && isolation !== 'standard') throw new AasFailure('denied.mode_not_permitted', 'Autonomous work needs Standard isolation; this machine runs Basic.', { isolation });
  if (isolation === 'propose_only') throw new AasFailure('denied.mode_not_permitted', 'The sandbox is not usable here, so nothing may run; work can only be proposed.', {});
}

/**
 * What kind of action a shell command is, by its words (deterministic code, never a model). Anything not
 * recognised is `any`; the sandbox bounds it whatever it is.
 */
export function classifyCommand(command: string): ActionKind {
  const c = ` ${command.replace(/\s+/g, ' ')} `;
  if (/[ ;&|(](npm|pnpm|yarn|bun) (install|i|add) |[ ;&|(]pip3? install |[ ;&|(]brew install |[ ;&|(](apt|apt-get|dnf|yum) install |[ ;&|(]cargo (install|add) |[ ;&|(]go (get|install) /.test(c)) return 'install_package';
  if (/[ ;&|(]git push |[ ;&|(]gh (pr|issue|release|repo) (create|merge|edit|comment|delete) |[ ;&|(](npm|pnpm|yarn) publish /.test(c)) return 'external_write';
  if (/[ ;&|(]rm (-[a-zA-Z]*r[a-zA-Z]* )?(\/|~)/.test(c)) return 'delete_outside_scratch';
  if (/[ ;&|(](curl|wget|nc|ssh|scp) /.test(c)) return 'new_network_host';
  return 'any';
}
