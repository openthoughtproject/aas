import { lstatSync, readdirSync } from 'node:fs';
import type { CanonicalPath } from '@aas/core';
import { AasFailure, isProtectedSegment, normalisePaths } from '@aas/core';
import type { EntryKind } from './linux.js';
import { MAX_ENTRIES } from './linux.js';

/**
 * The end-of-attempt review (implementation plan, Phase 4). The sandbox protects AAS's own files, not the
 * human's later shell: an agent may legitimately write a Makefile, a `package.json` or a script inside its
 * grant, and the human may run it afterwards outside any sandbox. So the Sentinel fingerprints every file
 * the human might later execute before the attempt, and afterwards flags each one that is new or changed.
 * Flags are for a human to look at; they do not fail the attempt.
 */

export type LaterRunReason = 'shell-startup' | 'build' | 'package-hooks' | 'agent-config' | 'editor-tasks' | 'ci' | 'script' | 'executable' | 'symlink' | 'unreadable';
export type Flagged = { readonly path: CanonicalPath; readonly reason: LaterRunReason; readonly change: 'created' | 'changed' };

export type EntryMeta = { readonly kind: EntryKind; readonly mode: number; readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number; readonly ino: number };
export type MetaReader = {
  readonly list: (dir: CanonicalPath) => readonly string[];
  readonly meta: (path: CanonicalPath) => EntryMeta | undefined;
};

/** Every entry a human might later run, with its reason and a fingerprint of its metadata. */
export type LaterRun = ReadonlyMap<CanonicalPath, { readonly reason: LaterRunReason; readonly print: string }>;

const SHELL = new Set(['.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.profile', '.zshrc', '.zshenv', '.zprofile', '.zlogin', '.zlogout', '.cshrc', '.tcshrc', '.kshrc', '.inputrc']);
const BUILD = new Set(['makefile', 'gnumakefile', 'justfile', 'taskfile.yml', 'taskfile.yaml', 'rakefile', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradlew', 'mvnw', 'build.rs', 'setup.py', 'setup.cfg', 'pyproject.toml', 'conftest.py', 'noxfile.py', 'tox.ini', 'cmakelists.txt', 'meson.build', 'build.zig', 'dockerfile', 'compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml', 'vagrantfile', '.pre-commit-config.yaml']);
const PACKAGE = new Set(['package.json', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmfile.cjs', 'bunfig.toml', 'deno.json', 'deno.jsonc', 'gemfile', 'cargo.toml', 'go.mod']);
// Files another agent reads as its own settings or instructions when the human next starts it in this
// project, outside any sandbox: permissions, plugins, MCP servers, hooks.
const AGENT = new Set(['opencode.json', 'opencode.jsonc', '.mcp.json', 'agents.md', 'claude.md', '.cursorrules', '.windsurfrules', 'gemini.md']);
const AGENT_DIRS = new Set(['.opencode', '.claude', '.cursor', '.codex', '.gemini', '.windsurf', '.continue']);
const CONFIG_SCRIPT = /\.config\.(js|cjs|mjs|ts|cts|mts)$/;
const EDITOR = new Set(['.vscode', '.idea', '.husky', '.devcontainer', '.cargo', '.mvn', '.githooks']);
const SCRIPT = /\.(sh|bash|zsh|fish|command|tool|ps1|bat|cmd)$/;

/** The reason a human might later run this entry, or none. `segments` is the path below its grant. */
export function laterRunReason(segments: readonly string[], meta: EntryMeta): LaterRunReason | undefined {
  if (meta.kind === 'symlink') return 'symlink';
  if (meta.kind !== 'file') return undefined;
  const lower = segments.map((s) => s.normalize('NFKC').toLowerCase());
  const name = lower.at(-1) ?? '';
  if (SHELL.has(name)) return 'shell-startup';
  if (BUILD.has(name) || name.endsWith('.mk')) return 'build';
  if (PACKAGE.has(name)) return 'package-hooks';
  if (AGENT.has(name) || lower.slice(0, -1).some((s) => AGENT_DIRS.has(s))) return 'agent-config';
  if (CONFIG_SCRIPT.test(name)) return 'build';
  if (lower.slice(0, -1).some((s) => EDITOR.has(s))) return 'editor-tasks';
  if (lower.some((s, i) => s === '.github' && lower[i + 1] === 'workflows')) return 'ci';
  if (SCRIPT.test(name)) return 'script';
  return (meta.mode & 0o111) !== 0 ? 'executable' : undefined;
}

/**
 * Fingerprints every entry beneath the grants that a human might later run. Protected entries are never
 * entered: the quarantine scan owns them. Symlinks are recorded, never followed.
 */
export function laterRunSnapshot(grants: readonly CanonicalPath[], reader: MetaReader): LaterRun {
  const found = new Map<CanonicalPath, { reason: LaterRunReason; print: string }>();
  let seen = 0;
  const walk = (dir: CanonicalPath, below: readonly string[]): void => {
    let names: readonly string[];
    try {
      names = reader.list(dir);
    } catch {
      // A folder the attempt made unreadable is itself worth a look, and must not end the review.
      found.set(dir, { reason: 'unreadable', print: 'unreadable' });
      return;
    }
    for (const name of names) {
      seen += 1;
      if (seen > MAX_ENTRIES) throw new AasFailure('unavailable.sandbox', 'The granted tree is too large to review.', { limit: MAX_ENTRIES });
      if (isProtectedSegment(name)) continue;
      const path = `${dir}/${name}` as CanonicalPath;
      const meta = reader.meta(path);
      if (meta === undefined) continue;
      const segments = [...below, name];
      if (meta.kind === 'dir') walk(path, segments);
      else {
        const reason = laterRunReason(segments, meta);
        if (reason !== undefined) found.set(path, { reason, print: `${meta.kind}:${String(meta.mode)}:${String(meta.size)}:${String(meta.mtimeMs)}:${String(meta.ctimeMs)}:${String(meta.ino)}` });
      }
    }
  };
  for (const g of normalisePaths(grants)) if (reader.meta(g)?.kind === 'dir') walk(g, []);
  return found;
}

/** What is new or changed since the first snapshot, in path order. */
export function reviewChanges(before: LaterRun, after: LaterRun): Flagged[] {
  const out: Flagged[] = [];
  for (const [path, now] of after) {
    const then = before.get(path);
    if (then === undefined) out.push({ path, reason: now.reason, change: 'created' });
    else if (then.print !== now.print) out.push({ path, reason: now.reason, change: 'changed' });
  }
  return out.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** The real filesystem, read without following symlinks. */
export const nodeMeta: MetaReader = {
  list: (dir) => readdirSync(dir),
  meta: (path) => {
    try {
      const s = lstatSync(path);
      const kind: EntryKind = s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other';
      return { kind, mode: s.mode & 0o7777, size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, ino: s.ino };
    } catch {
      return undefined;
    }
  },
};
