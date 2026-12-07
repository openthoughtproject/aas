import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkWorkspace, main, sourceInventory, verifyCoverage } from '../../scripts/check-coverage.mjs';

type Metric = { total: number; covered: number; skipped: number; pct: number };
const full = (total = 10): Metric => ({ total, covered: total, skipped: 0, pct: 100 });
const entry = (pct = 100, total = 10): Record<string, Metric> => ({
  lines: { ...full(total), pct }, statements: full(total), functions: full(total), branches: full(total),
});

const roots: string[] = [];
function workspace(files: string[], summary?: unknown) {
  const root = mkdtempSync(path.join(tmpdir(), 'aas-cov-'));
  roots.push(root);
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  mkdirSync(path.join(root, 'packages', 'core', 'src', 'deep'), { recursive: true });
  for (const file of files) writeFileSync(path.join(root, file), '');
  if (summary !== undefined) {
    mkdirSync(path.join(root, 'coverage'));
    writeFileSync(path.join(root, 'coverage', 'coverage-summary.json'), JSON.stringify(summary));
  }
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('sourceInventory', () => {
  it('finds package sources, nested ones, and scripts, but not declarations or packages without src', () => {
    const root = workspace(['packages/core/src/a.ts', 'packages/core/src/deep/b.ts', 'packages/core/src/c.d.ts', 'scripts/s.mjs', 'scripts/readme.md']);
    mkdirSync(path.join(root, 'packages', 'empty'));
    const files = sourceInventory(root).map((f) => path.relative(root, f)).sort();
    expect(files).toEqual(['packages/core/src/a.ts', 'packages/core/src/deep/b.ts', 'scripts/s.mjs']);
  });

  it('leaves out the console modules a browser test proves, and counts the rest of the console', () => {
    const root = workspace(['scripts/s.mjs']);
    for (const f of ['packages/console/src/lib/api.ts', 'packages/console/src/lib/format.ts', 'packages/console/src/hooks/use-now.ts']) {
      mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      writeFileSync(path.join(root, f), '');
    }
    const files = sourceInventory(root).map((f) => path.relative(root, f)).sort();
    expect(files).toEqual(['packages/console/src/lib/format.ts', 'scripts/s.mjs']);
  });
});

describe('verifyCoverage', () => {
  const file = '/w/packages/core/src/a.ts';

  it('passes a complete, passing report', () => {
    expect(() => { verifyCoverage({ total: entry(), [file]: entry() }, [file]); }).not.toThrow();
  });

  it('allows a metric with nothing to count', () => {
    expect(() => { verifyCoverage({ total: entry(), [file]: entry(0, 0) }, [file]); }).not.toThrow();
  });

  it('fails on an empty inventory', () => {
    expect(() => { verifyCoverage({ total: entry() }, []); }).toThrow('inventory is empty');
  });

  it.each([
    ['missing total', {}],
    ['low total', { total: entry(80) }],
    ['skipped total', { total: { ...entry(), lines: { ...full(), skipped: 1 } } }],
    ['zero total', { total: entry(100, 0) }],
  ])('fails on a %s', (_name, report) => {
    expect(() => { verifyCoverage(report, [file]); }).toThrow('Aggregate');
  });

  it('fails when the report omits an owned file', () => {
    expect(() => { verifyCoverage({ total: entry() }, [file]); }).toThrow('omits owned source');
  });

  it('fails when one file is below the gate or a metric is missing', () => {
    expect(() => { verifyCoverage({ total: entry(), [file]: entry(89) }, [file]); }).toThrow('below 90%');
    const partial: Record<string, unknown> = entry();
    delete partial.branches;
    expect(() => { verifyCoverage({ total: entry(), [file]: partial }, [file]); }).toThrow('branches');
    expect(() => { verifyCoverage({ total: entry(), [file]: { ...entry(), lines: { ...full(), skipped: 2 } } }, [file]); }).toThrow('lines');
  });
});

describe('checkWorkspace and main', () => {
  it('fails without a coverage summary', () => {
    const root = workspace(['packages/core/src/a.ts']);
    expect(() => { checkWorkspace(root); }).toThrow('No coverage summary');
  });

  it('reports success and failure through the given streams', () => {
    const good = workspace(['packages/core/src/a.ts'], {});
    const summaryFile = path.join(good, 'packages', 'core', 'src', 'a.ts');
    writeFileSync(path.join(good, 'coverage', 'coverage-summary.json'), JSON.stringify({ total: entry(), [summaryFile]: entry() }));
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } };
    expect(main(good, io)).toBe(0);
    expect(out.join('')).toContain('meets the gates');
    const bad = workspace(['packages/core/src/a.ts']);
    expect(main(bad, io)).toBe(1);
    expect(err.join('')).toContain('No coverage summary');
  });
});
