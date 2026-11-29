import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { main, privateMarkers, scanRepository } from '../../scripts/check-no-private.mjs';

const dirs: string[] = [];
function dir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'aas-private-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function store(): string {
  const root = dir();
  mkdirSync(path.join(root, 'evaluation'));
  const rows = [
    { id: 'synthetic-case-0001', source: 'synthetic-source-xyz', state: 'Task purpose: a long synthetic line used only in this test fixture\nshort' },
    { id: 'short', state: 'short\nlines' },
  ];
  writeFileSync(path.join(root, 'evaluation', 'cases.jsonl'), `${rows.map((r) => JSON.stringify(r)).join('\n')}\n\nnot json\n`);
  writeFileSync(path.join(root, 'README.md'), 'ignored');
  return root;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } }, out, err };
}

describe('privateMarkers', () => {
  it('collects long ids, sources and the first long line of each state', () => {
    expect(privateMarkers(store()).sort()).toEqual(
      ['synthetic-case-0001', 'synthetic-source-xyz', 'Task purpose: a long synthetic line used only in this test fixture'].sort(),
    );
  });
});

describe('scanRepository and main', () => {
  it('passes a clean repository and fails one that contains a marker', () => {
    const priv = store();
    const repo = dir();
    mkdirSync(path.join(repo, 'docs'));
    mkdirSync(path.join(repo, 'node_modules'));
    writeFileSync(path.join(repo, 'docs', 'a.md'), 'nothing private here');
    writeFileSync(path.join(repo, 'node_modules', 'x.js'), 'synthetic-case-0001 is ignored here');
    const ok = capture();
    expect(main(repo, { AAS_PRIVATE_FIXTURES: priv }, ok.io)).toBe(0);
    expect(ok.out.join('')).toContain('No private fixture content');
    writeFileSync(path.join(repo, 'docs', 'leak.md'), 'oops synthetic-case-0001');
    expect(scanRepository(repo, ['synthetic-case-0001'])).toEqual([`${path.join('docs', 'leak.md')}: synthetic-case-0001…`]);
    const bad = capture();
    expect(main(repo, { AAS_PRIVATE_FIXTURES: priv }, bad.io)).toBe(1);
    expect(bad.err.join('')).toContain('leak.md');
  });

  it('skips the private store itself when it is checked out inside the repository', () => {
    const repo = dir();
    const inside = path.join(repo, 'aas-private');
    mkdirSync(path.join(inside, 'evaluation'), { recursive: true });
    writeFileSync(path.join(inside, 'evaluation', 'cases.jsonl'), `${JSON.stringify({ id: 'synthetic-case-0001' })}\n`);
    const io = capture();
    expect(main(repo, { AAS_PRIVATE_FIXTURES: inside }, io.io)).toBe(0);
  });

  it('never skips: a missing or empty store fails', () => {
    const repo = dir();
    const missing = capture();
    expect(main(repo, { AAS_PRIVATE_FIXTURES: path.join(repo, 'nope') }, missing.io)).toBe(1);
    expect(missing.err.join('')).toContain('never skips');
    const empty = capture();
    expect(main(repo, { AAS_PRIVATE_FIXTURES: dir() }, empty.io)).toBe(1);
    expect(empty.err.join('')).toContain('no markers');
  });

  it('defaults to a sibling aas-private directory', () => {
    const parent = dir();
    const repo = path.join(parent, 'aas');
    mkdirSync(repo);
    const io = capture();
    expect(main(repo, {}, io.io)).toBe(1);
    expect(io.err.join('')).toContain(path.join(parent, 'aas-private'));
  });
});
