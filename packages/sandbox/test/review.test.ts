import { describe, expect, it } from 'vitest';
import type { CanonicalPath } from '@aas/core';
import type { EntryMeta, MetaReader } from '../src/index.js';
import { MAX_ENTRIES, laterRunReason, laterRunSnapshot, nodeMeta, reviewChanges } from '../src/index.js';

const file = (mode = 0o644, size = 1): EntryMeta => ({ kind: 'file', mode, size, mtimeMs: 1, ctimeMs: 1, ino: 1 });
const p = (s: string) => s as CanonicalPath;

describe('what a human might later run', () => {
  it.each([
    [['.zshrc'], 'shell-startup'],
    [['sub', '.Bash_Profile'], 'shell-startup'],
    [['Makefile'], 'build'],
    [['rules.mk'], 'build'],
    [['setup.py'], 'build'],
    [['.pre-commit-config.yaml'], 'build'],
    [['package.json'], 'package-hooks'],
    [['.npmrc'], 'package-hooks'],
    [['.vscode', 'tasks.json'], 'editor-tasks'],
    [['.husky', 'pre-push'], 'editor-tasks'],
    [['.github', 'workflows', 'ci.yml'], 'ci'],
    [['run.sh'], 'script'],
    [['open.command'], 'script'],
    [['opencode.json'], 'agent-config'],
    [['CLAUDE.md'], 'agent-config'],
    [['.claude', 'settings.json'], 'agent-config'],
    [['vite.config.ts'], 'build'],
  ])('flags %j as %s', (segments, reason) => {
    expect(laterRunReason(segments, file())).toBe(reason);
  });

  it('flags any executable file and any symlink, and ignores plain files, directories and devices', () => {
    expect(laterRunReason(['bin'], file(0o755))).toBe('executable');
    expect(laterRunReason(['x'], { ...file(), kind: 'symlink' })).toBe('symlink');
    expect(laterRunReason(['notes.txt'], file())).toBeUndefined();
    expect(laterRunReason(['.vscode'], { ...file(), kind: 'dir' })).toBeUndefined();
    expect(laterRunReason(['fifo'], { ...file(0o777), kind: 'other' })).toBeUndefined();
    expect(laterRunReason(['.github', 'ci.yml'], file())).toBeUndefined();
    expect(laterRunReason([], file())).toBeUndefined();
  });
});

describe('snapshots and the review', () => {
  const tree = (entries: Record<string, EntryMeta>): MetaReader => ({
    list: (dir) => Object.keys(entries).filter((k) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes('/')).map((k) => k.slice(dir.length + 1)),
    meta: (path) => entries[path],
  });
  const dir: EntryMeta = { ...file(), kind: 'dir' };

  it('fingerprints later-run files beneath directory grants, never entering protected entries', () => {
    const t = tree({ '/g': dir, '/g/Makefile': file(), '/g/a.txt': file(), '/g/.git': dir, '/g/.git/hooks': dir, '/g/sub': dir, '/g/sub/go.sh': file(), '/f': file() });
    const snap = laterRunSnapshot([p('/g'), p('/f'), p('/missing')], { ...t, list: (d) => [...t.list(d), ...(d === '/g' ? ['vanished'] : [])] });
    expect([...snap.keys()].sort()).toEqual(['/g/Makefile', '/g/sub/go.sh']);
  });

  it('reports created and changed entries in path order, and nothing unchanged or removed', () => {
    const before = laterRunSnapshot([p('/g')], tree({ '/g': dir, '/g/b.sh': file(), '/g/c.sh': file(), '/g/gone.sh': file() }));
    const after = laterRunSnapshot([p('/g')], tree({ '/g': dir, '/g/b.sh': file(0o644, 2), '/g/c.sh': file(), '/g/a.sh': file() }));
    expect(reviewChanges(before, after)).toEqual([
      { path: '/g/a.sh', reason: 'script', change: 'created' },
      { path: '/g/b.sh', reason: 'script', change: 'changed' },
    ]);
  });

  it('flags a folder it cannot read instead of giving up', () => {
    const t = tree({ '/g': dir, '/g/locked': dir, '/g/run.sh': file() });
    const snap = laterRunSnapshot([p('/g')], { ...t, list: (d) => (d === '/g/locked' ? (() => { throw new Error('EACCES'); })() : t.list(d)) });
    expect([...snap].map(([k, v]) => [k, v.reason])).toEqual([['/g/locked', 'unreadable'], ['/g/run.sh', 'script']]);
  });

  it('refuses a tree too large to review', () => {
    const huge: MetaReader = { list: () => Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => `f${String(i)}`), meta: (path) => (path === '/g' ? dir : file()) };
    expect(() => laterRunSnapshot([p('/g')], huge)).toThrow('too large to review');
  });

  it('reads the real filesystem without following links', () => {
    expect(nodeMeta.meta(p('/definitely/not/here'))).toBeUndefined();
    expect(nodeMeta.meta(p('/'))?.kind).toBe('dir');
    expect(nodeMeta.list(p('/'))).toContain('usr');
    expect(nodeMeta.meta(p('/dev/null'))?.kind).toBe('other');
  });
});
