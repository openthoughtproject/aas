import { describe, expect, it } from 'vitest';
import type { ToolManifest, ToolSource } from '../src/index.js';
import { NO_AUTHORITY, callScope, checkToolSource, parseToolRef, toolHash } from '../src/index.js';

const source: ToolSource = { language: 'node', entrypoint: 'main.js', files: { 'main.js': 'x', 'lib/util.js': 'y' } };
const m: ToolManifest = { lineage: 'fmt', version: 2, spec: { description: 'formats', declared: NO_AUTHORITY, source } };

describe('tool manifests', () => {
  it('accepts plain file names with an entrypoint among them', () => {
    expect(() => checkToolSource(source)).not.toThrow();
  });

  it.each([
    ['no files', { ...source, files: {} }, 'no files'],
    ['too many files', { ...source, files: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${String(i)}.js`, ''])) }, 'too many'],
    ['a parent step', { ...source, files: { 'main.js': '', 'a/../../x': '' } }, 'not plain'],
    ['a dot segment', { ...source, files: { 'main.js': '', 'a/./x': '' } }, 'not plain'],
    ['an absolute name', { ...source, files: { 'main.js': '', '/etc/x': '' } }, 'not plain'],
    ['a missing entrypoint', { ...source, entrypoint: 'other.js' }, 'entrypoint'],
  ])('refuses %s', (_n, s, why) => {
    expect(() => checkToolSource(s as ToolSource)).toThrow(why);
  });

  it('hashes code and declared authority together, and binds a call to the version, hash and arguments', () => {
    const changed = { ...m.spec, source: { ...source, files: { ...source.files, 'main.js': 'z' } } };
    expect(toolHash(m.spec)).toMatch(/^[0-9a-f]{64}$/);
    expect(toolHash(changed)).not.toBe(toolHash(m.spec));
    expect(callScope(m, { a: 1 })).toEqual({ tool: 'fmt@2', contentHash: toolHash(m.spec), args: { a: 1 } });
  });
});

describe('tool references', () => {
  it('reads lineage@version, with lib:<library>: in front for an installed tool, and nothing else', () => {
    expect(parseToolRef('fmt@1')).toEqual({ lineage: 'fmt', version: 1 });
    expect(parseToolRef('lib:novelist:fmt@12')).toEqual({ lineage: 'lib:novelist:fmt', version: 12 });
    for (const bad of ['fmt', 'fmt@0', '../x@1', 'Fmt@1', 'lib:fmt@1', 'lib::fmt@1', 'other:novelist:fmt@1', 'fmt@1@2']) expect(parseToolRef(bad), bad).toBeUndefined();
  });
});
