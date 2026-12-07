import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { AasFailure } from '@aas/core';
import { initProject, readProject, writeProject } from '@aas/library';

/**
 * Setting the machine up from the console (POST /setup; docs/console-design.md): finding the coding agents AAS can
 * box, browsing the person's folders to choose a project, and making the project. It runs where the person's files
 * are: in the Sentinel in Basic mode, in the agent host (the person's own account) in Standard mode. Keys are not
 * handled here: they go straight to the Sentinel's owner-only agent setup (work.ts writeAgentSetup).
 */
export type AgentKind = {
  readonly name: 'claude-code' | 'codex';
  readonly label: string;
  readonly command: string;
  readonly provider: string;
  readonly url: string;
  readonly keyHint: string;
  readonly install: string;
  readonly model: string;
};

export const AGENT_KINDS: readonly AgentKind[] = [
  { name: 'claude-code', label: 'Claude Code', command: 'claude', provider: 'Anthropic', url: 'https://api.anthropic.com/v1', keyHint: 'sk-ant-', install: 'https://docs.anthropic.com/en/docs/claude-code/setup', model: 'claude-sonnet-5-5' },
  { name: 'codex', label: 'Codex', command: 'codex', provider: 'OpenAI', url: 'https://api.openai.com/v1', keyHint: 'sk-', install: 'https://developers.openai.com/codex/cli', model: 'gpt-5.6-sol' },
];

/** The model a Codex install is set to use, from its own config.toml, if it names one. */
export function codexModel(home: string): string | undefined {
  try {
    return /^\s*model\s*=\s*"([A-Za-z0-9][A-Za-z0-9._:/-]{0,127})"\s*$/m.exec(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

/**
 * The PATH the person's login shell sets: a service started at login gets a bare PATH, while agents are installed
 * where shells find them (Homebrew, npm, the agents' own installers). Empty if the shell does not answer in time.
 */
export function loginPath(shell: string | undefined, run: typeof spawnSync = spawnSync): string {
  const sh = shell !== undefined && shell.startsWith('/') && existsSync(shell) ? shell : existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
  const r = run(sh, ['-lc', 'printf %s "$PATH"'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : '';
}

/** Where agents are installed: the PATHs given, then the places their installers and package managers use. */
export function agentDirs(home: string, ...paths: readonly string[]): string[] {
  const nvm = join(home, '.nvm', 'versions', 'node');
  const nodes = existsSync(nvm) ? readdirSync(nvm).sort().reverse().map((v) => join(nvm, v, 'bin')) : [];
  const dirs = [
    ...paths.flatMap((p) => p.split(':')),
    join(home, '.local', 'bin'), join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin',
    join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin'), join(home, '.bun', 'bin'), join(home, 'Library', 'pnpm'), join(home, '.local', 'share', 'pnpm'),
    ...nodes,
  ];
  // Absolute folders only, once each: a relative entry would find whatever the current folder holds.
  return [...new Set(dirs.filter((d) => d.startsWith('/')))];
}

/** The real executable a command names in the first folder that holds one. */
export function findIn(command: string, dirs: readonly string[]): string | undefined {
  for (const d of dirs) {
    try {
      accessSync(join(d, command), constants.X_OK);
      return realpathSync(join(d, command));
    } catch {
      // Not here.
    }
  }
  return undefined;
}

export type Found = AgentKind & { readonly found: string | null };

/** Each agent AAS can box, and where it is installed on this machine, if anywhere. */
export function detectAgents(home: string, dirs: readonly string[]): Found[] {
  return AGENT_KINDS.map((a) => ({ ...a, model: a.name === 'codex' ? codexModel(home) ?? a.model : a.model, found: findIn(a.command, dirs) ?? null }));
}

const inside = (path: string, home: string): boolean => path === home || path.startsWith(home.endsWith(sep) ? home : `${home}${sep}`);

/** A folder the person chose, as the real path it names, inside their home folder; anything else is refused. */
export function chosen(path: string, home: string): string {
  if (!path.startsWith('/')) throw new AasFailure('usage.invalid_argument', 'A folder is a full path.', {});
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new AasFailure('usage.invalid_argument', 'There is no such folder.', {});
  }
  const realHome = realpathSync(home);
  if (!inside(real, realHome)) throw new AasFailure('denied.outside_authority', 'Choose a folder inside your home folder.', {});
  if (!statSync(real).isDirectory()) throw new AasFailure('usage.invalid_argument', 'That is a file, not a folder.', {});
  return real;
}

export type Folders = { readonly path: string; readonly parent: string | null; readonly home: string; readonly folders: readonly { readonly name: string; readonly path: string; readonly git: boolean; readonly project: boolean }[] };

const MAX_FOLDERS = 500;

/** The folders in one folder of the person's home, hidden ones left out, each marked if it is a git repository or a project. */
export function listFolders(path: string | undefined, home: string): Folders {
  const realHome = realpathSync(home);
  const here = chosen(path ?? realHome, home);
  const folders = readdirSync(here, { withFileTypes: true })
    .filter((e) => !e.name.startsWith('.') && (e.isDirectory() || (e.isSymbolicLink() && (() => { try { return statSync(join(here, e.name)).isDirectory(); } catch { return false; } })())))
    .map((e) => ({ name: e.name, path: join(here, e.name), git: existsSync(join(here, e.name, '.git')), project: existsSync(join(here, e.name, 'aas.yaml')) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
    .slice(0, MAX_FOLDERS);
  return { path: here, parent: here === realHome ? null : join(here, '..'), home: realHome, folders };
}

/**
 * Makes a folder a project, as aas init does: aas.yaml with starter permissions (read the project, write src, no
 * network), and the agent the person set up first. A folder that is already a project keeps its aas.yaml. The home
 * folder itself is refused: a project is one piece of work, not everything the person has.
 */
export function makeProject(o: { readonly path: string; readonly name: string; readonly commitLibrary: boolean; readonly home: string; readonly agent?: { readonly name: string; readonly model: string } }): { readonly root: string; readonly created: boolean } {
  const root = chosen(o.path, o.home);
  if (root === realpathSync(o.home)) throw new AasFailure('usage.invalid_argument', 'Choose a project’s own folder, not your whole home folder.', {});
  if (existsSync(join(root, 'aas.yaml'))) return { root, created: false };
  const made = initProject(root, { name: o.name, commitLibrary: o.commitLibrary });
  if (o.agent !== undefined && made.agent === undefined) {
    writeFileSync(join(root, 'aas.yaml'), writeProject({ ...readProject(readFileSync(join(root, 'aas.yaml'), 'utf8')), agent: { name: o.agent.name as 'codex', model: o.agent.model } }));
  }
  return { root, created: true };
}

/**
 * An agent's executable as the person's account sees it: its real path and whether it is a file that can be run. The
 * Sentinel's own account (Standard mode) cannot look inside the person's home, where agents are usually installed, so
 * this is checked here and the Sentinel takes the answer (work.ts writeAgentSetup).
 */
export function checkBinary(path: string): { readonly real: string; readonly runnable: boolean } {
  if (!path.startsWith('/')) throw new AasFailure('usage.invalid_argument', 'Give the agent’s executable as a full path.', {});
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    throw new AasFailure('usage.invalid_argument', 'Give the agent\'s executable as an absolute path that exists.', {});
  }
  const st = statSync(real);
  return { real, runnable: st.isFile() && (st.mode & 0o111) !== 0 };
}

/** What setup asks of a step, read plainly: a string, or nothing. */
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/**
 * The setup steps the agent host does in the person's account (Standard mode), as it serves them to the Sentinel
 * (hands-remote serveHands): each a `setup.<step>` operation. In Basic mode the Sentinel calls the same functions.
 */
export function setupSteps(home: string, env: NodeJS.ProcessEnv, shellPath: () => string = () => loginPath(env.SHELL)): Readonly<Record<string, (a: { readonly [k: string]: unknown }) => unknown>> {
  return {
    'setup.detect': () => ({ agents: detectAgents(home, agentDirs(home, env.PATH ?? '', shellPath())) }),
    'setup.binary': (a) => checkBinary(text(a.path) ?? ''),
    'setup.folders': (a) => listFolders(text(a.path), home),
    'setup.project': (a) => {
      const agent = typeof a.agent === 'object' && a.agent !== null ? a.agent as { name?: unknown; model?: unknown } : undefined;
      return makeProject({
        path: text(a.path) ?? '', name: text(a.name) ?? '', commitLibrary: a.commitLibrary === true, home,
        ...(agent !== undefined && typeof agent.name === 'string' && typeof agent.model === 'string' ? { agent: { name: agent.name, model: agent.model } } : {}),
      });
    },
  };
}
