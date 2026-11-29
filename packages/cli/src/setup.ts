import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '@aas/core';

/**
 * `aas setup` (decision log §84): once per machine, it finds the coding agents AAS can box, and sets each one up with
 * its provider's key, asked for in the terminal with nothing shown. A key is never an argument, never in a file, and
 * never printed. The passkey is registered with the first project (`aas init` gives the link), once for the machine.
 */
export type KnownAgent = { readonly name: string; readonly label: string; readonly command: string; readonly provider: string; readonly url: string; readonly model: () => string };

/** The model a Codex install is configured to use, from its own config.toml, if it names one. */
export function codexModel(home = homedir()): string | undefined {
  try {
    const m = /^\s*model\s*=\s*"([A-Za-z0-9][A-Za-z0-9._:/-]{0,127})"\s*$/m.exec(readFileSync(join(home, '.codex', 'config.toml'), 'utf8'));
    return m?.[1];
  } catch {
    return undefined;
  }
}

export const KNOWN_AGENTS: readonly KnownAgent[] = [
  { name: 'claude-code', label: 'Claude Code', command: 'claude', provider: 'Anthropic', url: 'https://api.anthropic.com/v1', model: () => 'claude-sonnet-5-5' },
  { name: 'codex', label: 'Codex', command: 'codex', provider: 'OpenAI', url: 'https://api.openai.com/v1', model: () => codexModel() ?? 'gpt-5.6-sol' },
];

/** The real executable a command on the PATH runs, if there is one. */
export function findOnPath(command: string, path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(':')) {
    // Only absolute folders: a relative entry such as . would pick up whatever the current folder holds.
    if (!dir.startsWith('/')) continue;
    try {
      accessSync(join(dir, command), constants.X_OK);
      return realpathSync(join(dir, command));
    } catch {
      // Not here.
    }
  }
  return undefined;
}

export type SetupIo = {
  readonly write: (text: string) => void;
  /** Asks a question and reads the answer with nothing shown as it is typed. */
  readonly secret: (question: string) => Promise<string>;
  /** The host's operations: what is set up, and setting an agent up. */
  readonly host: (op: string, args?: Record<string, Json>) => Promise<Json>;
  readonly find?: (command: string) => string | undefined;
  readonly agents?: readonly KnownAgent[];
};

export async function setup(io: SetupIo): Promise<{ readonly set: string[]; readonly skipped: string[]; readonly missing: string[] }> {
  const find = io.find ?? ((c: string) => findOnPath(c));
  const known = io.agents ?? KNOWN_AGENTS;
  const state = (await io.host('setup')) as { agents: { name: string }[]; passkeys: number };
  const already = new Set(state.agents.map((a) => a.name));
  const set: string[] = [];
  const skipped: string[] = [];
  const missing: string[] = [];
  for (const a of known) {
    if (already.has(a.name)) {
      io.write(`${a.label} is set up.\n`);
      continue;
    }
    const binary = find(a.command);
    if (binary === undefined) {
      missing.push(a.label);
      continue;
    }
    io.write(`Found ${a.label} at ${binary}.\n`);
    const key = (await io.secret(`Paste your ${a.provider} API key for it (it is not shown), or press Enter to skip: `)).trim();
    if (key === '') {
      skipped.push(a.name);
      io.write(`Skipped ${a.label}.\n`);
      continue;
    }
    const model = a.model();
    await io.host('agent', { name: a.name, binary, url: a.url, key, model });
    set.push(a.name);
    io.write(`${a.label} is set up, using ${model} by default.\n`);
  }
  if (missing.length > 0) io.write(`Not found on your PATH: ${missing.join(', ')}. If one is installed elsewhere: aas agent <name> --binary <path> --url <provider>, with the key on standard input.\n`);
  io.write(state.passkeys > 0 ? 'Your passkey is registered for this machine.\n' : 'Next: run aas init in a project\'s folder. It gives you the link to register your passkey, once for this machine.\n');
  return { set, skipped, missing };
}

/** Reads a line from the terminal with nothing echoed; refuses when standard input is not a terminal. */
export function hiddenLine(question: string, input: NodeJS.ReadStream = process.stdin, output: NodeJS.WriteStream = process.stderr): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!input.isTTY) {
      reject(new Error('aas setup asks for keys in a terminal. Without one, use aas agent <name> --binary <path> --url <provider>, with the key on standard input.'));
      return;
    }
    output.write(question);
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let line = '';
    const done = (value: string | Error): void => {
      input.setRawMode(false);
      input.pause();
      input.removeListener('data', onData);
      output.write('\n');
      if (value instanceof Error) reject(value);
      else resolve(value);
    };
    function onData(chunk: string): void {
      // A pasted key may arrive inside the terminal's bracketed-paste markers (ESC [200~ ... ESC [201~): not part of it.
      for (const c of chunk.split('\u001b[200~').join('').split('\u001b[201~').join('')) {
        if (c === '\r' || c === '\n') {
          done(line);
          return;
        }
        if (c === '\u0003') {
          done(new Error('Stopped.'));
          return;
        }
        if (c === '\u007f' || c === '\b') line = line.slice(0, -1);
        else if (c >= ' ') line += c;
      }
    }
    input.on('data', onData);
  });
}
