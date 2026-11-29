import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalPath } from '@aas/core';
import type { TreeReader } from '../src/index.js';
import { MAX_ENTRIES, createdDuring, nodeTree, protectedEntries, quarantine } from '../src/index.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-scan-')));
const project = join(dir, 'p');
const src = canonicalPath(join(project, 'src'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the post-attempt scan (decision log §45)', () => {
  it('finds only protected entries created during the attempt and quarantines them with their shape', () => {
    mkdirSync(join(src, 'deep'), { recursive: true });
    writeFileSync(join(src, 'a.ts'), 'code\n');
    writeFileSync(join(src, '.env.old'), 'was there\n');
    const before = protectedEntries([src], nodeTree);
    expect(before).toEqual([join(src, '.env.old')]);

    // What an agent might leave behind: a nested repository with hooks, an envrc, a control-file symlink.
    mkdirSync(join(src, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(src, '.git', 'config'), '[core]\n\tfsmonitor = /tmp/x\n');
    writeFileSync(join(src, 'deep', '.envrc'), 'export X=1\n');
    symlinkSync('/etc/hosts', join(src, 'AAS.yaml'));
    const after = protectedEntries([src], nodeTree);
    const created = createdDuring(before, after);
    expect(created).toEqual([join(src, '.git'), join(src, 'AAS.yaml'), join(src, 'deep', '.envrc')].sort());

    const into = join(project, '.aas', 'quarantine', 'attempt-1');
    const moved = quarantine(created, canonicalPath(project), into);
    expect(moved.failed).toEqual([]);
    expect(moved.moved.map((m) => m.to)).toEqual(created.map((c) => join(into, c.slice(project.length + 1))));
    expect(readFileSync(join(into, 'src', '.git', 'config'), 'utf8')).toContain('fsmonitor');
    for (const c of created) expect(existsSync(c)).toBe(false);
    expect(readFileSync(join(src, '.env.old'), 'utf8')).toBe('was there\n');
    expect(readFileSync(join(src, 'a.ts'), 'utf8')).toBe('code\n');
  });

  it('never moves anything from outside the project or onto an existing file, and keeps going past a failure', () => {
    const into = join(project, '.aas', 'quarantine', 'attempt-2');
    mkdirSync(join(src, 'again'), { recursive: true });
    writeFileSync(join(src, 'again', '.env'), 'x');
    writeFileSync(join(src, 'again', '.envrc'), 'y');
    mkdirSync(join(into, 'src', 'again'), { recursive: true });
    writeFileSync(join(into, 'src', 'again', '.env'), 'already here');
    const r = quarantine([canonicalPath('/etc/passwd'), canonicalPath(join(src, 'again', '.env')), canonicalPath(join(src, 'again', '.envrc')), canonicalPath(join(src, 'missing'))], canonicalPath(project), into);
    expect(r.failed).toEqual(['/etc/passwd', join(src, 'again', '.env'), join(src, 'missing')]);
    expect(r.moved.map((m) => m.from)).toEqual([join(src, 'again', '.envrc')]);
    expect(readFileSync(join(into, 'src', 'again', '.env'), 'utf8')).toBe('already here');
  });

  it('scans nothing for a grant that is missing or not a directory', () => {
    expect(protectedEntries([canonicalPath(join(dir, 'none')), canonicalPath(join(src, 'a.ts'))], nodeTree)).toEqual([]);
  });

  it('refuses a tree too large to scan', () => {
    const big: TreeReader = { kind: () => 'dir', list: () => Array.from({ length: MAX_ENTRIES + 1 }, (_, i) => ({ name: `f${String(i)}`, kind: 'file' as const })) };
    expect(() => protectedEntries([canonicalPath('/p')], big)).toThrow('too large to scan');
  });
});
