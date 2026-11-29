import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MAX_FILES, MAX_HASH_FILE, MAX_TEXT, compare, snapshot } from '../src/changes.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-changes-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('what an attempt changed', () => {
  it('finds files added, modified and removed, keeping small text on both sides and skipping AAS\'s own folders', () => {
    const root = join(dir, 'p', 'src');
    mkdirSync(join(root, 'deep'), { recursive: true });
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(join(root, 'keep.txt'), 'same\n');
    writeFileSync(join(root, 'edit.txt'), 'one\n');
    writeFileSync(join(root, 'gone.txt'), 'bye\n');
    writeFileSync(join(root, '.git', 'HEAD'), 'ref\n');
    mkdirSync(join(root, '.git', 'hooks'));
    mkdirSync(join(root, 'node_modules'));
    writeFileSync(join(root, 'node_modules', 'x.js'), '1');
    const before = snapshot([root, join(dir, 'missing')], join(dir, 'p'));
    writeFileSync(join(root, 'edit.txt'), 'two\n');
    rmSync(join(root, 'gone.txt'));
    writeFileSync(join(root, 'deep', 'new.txt'), 'hello\n');
    writeFileSync(join(root, 'bin.dat'), Buffer.from([0, 1, 2]));
    writeFileSync(join(root, 'big.txt'), 'x'.repeat(MAX_TEXT + 1));
    writeFileSync(join(root, 'latin1.txt'), Buffer.from([0xe9]));
    // What could run later in version control shows; the rest of it, and installed packages, do not.
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), 'run\n');
    writeFileSync(join(root, '.git', 'HEAD'), 'other\n');
    writeFileSync(join(root, 'node_modules', 'x.js'), '2');
    expect(compare(before, snapshot([root], join(dir, 'p')))).toEqual([
      { path: 'src/.git/hooks/pre-commit', change: 'added', before: null, after: 'run\n' },
      { path: 'src/big.txt', change: 'added', before: null, after: null },
      { path: 'src/bin.dat', change: 'added', before: null, after: null },
      { path: 'src/deep/new.txt', change: 'added', before: null, after: 'hello\n' },
      { path: 'src/edit.txt', change: 'modified', before: 'one\n', after: 'two\n' },
      { path: 'src/gone.txt', change: 'removed', before: 'bye\n', after: null },
      { path: 'src/latin1.txt', change: 'added', before: null, after: null },
    ]);
  });

  it('looks at no more than its limit of files, and says how many it left out', () => {
    const root = join(dir, 'many');
    mkdirSync(root);
    for (let i = 0; i < MAX_FILES + 5; i += 1) writeFileSync(join(root, `f${String(i).padStart(5, '0')}`), '');
    const s = snapshot([root], dir);
    expect([s.files.size, s.unexamined]).toEqual([MAX_FILES, 5]);
    expect(compare(s, s)).toEqual([{ path: '', change: 'unexamined', before: null, after: '5' }]);
  });

  it('never follows a link, never waits on a FIFO, and knows a file too large to read by its size', () => {
    const root = join(dir, 'odd');
    mkdirSync(root);
    writeFileSync(join(dir, 'secret.txt'), 'outside\n');
    symlinkSync(join(dir, 'secret.txt'), join(root, 'link.txt'));
    symlinkSync(dir, join(root, 'linkdir'));
    execFileSync('mkfifo', [join(root, 'pipe')]);
    writeFileSync(join(root, 'huge.bin'), '');
    truncateSync(join(root, 'huge.bin'), MAX_HASH_FILE + 1);
    const s = snapshot([root, join(dir, 'secret.txt')], dir);
    expect([...s.files.keys()]).toEqual(['odd/huge.bin']);
    expect(s.files.get('odd/huge.bin')?.sha).toMatch(/^unread:33554433:/);
    expect(s.unexamined).toBe(0);
    // One it cannot open is counted as left out; a folder it cannot list is passed over.
    writeFileSync(join(root, 'locked.txt'), 'x');
    chmodSync(join(root, 'locked.txt'), 0);
    mkdirSync(join(root, 'shut'));
    chmodSync(join(root, 'shut'), 0);
    try {
      const t = snapshot([root], dir);
      expect([[...t.files.keys()], t.unexamined]).toEqual([['odd/huge.bin'], 1]);
    } finally {
      chmodSync(join(root, 'shut'), 0o700);
    }
  });
});
