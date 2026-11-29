import { describe, expect, it } from 'vitest';
import type { Json } from '@aas/core';
import { generateKeyPair, seedCustody } from '@aas/core';
import { checkLibrary, contentHash, endorsementText, integrityHolds, libraryJson, readYaml, signLibrary, writeYaml } from '../src/index.js';
import { sampleBody } from './fixtures.js';

const custody = seedCustody(generateKeyPair().privateKey);
const signed = () => signLibrary(sampleBody(), custody);
const json = () => libraryJson(signed());
const edit = (f: (j: Record<string, unknown>) => void): Json => {
  const j = structuredClone(json()) as Record<string, unknown>;
  f(j);
  return j as Json;
};

describe('a library file', () => {
  it('round-trips through strict YAML byte for byte, and its signature holds', () => {
    const text = writeYaml(json());
    const back = checkLibrary(readYaml(text));
    expect(integrityHolds(back)).toBe(true);
    expect(writeYaml(libraryJson(back))).toBe(text);
    expect(text).toContain('    "main.js": |2\n');
  });

  it('shows any change at all: one byte of source, a field, the order, or the key', () => {
    const text = writeYaml(json());
    const tampered = [text.replace("console.log('ok')", "console.log('ok!')"), text.replace('revision: 3', 'revision: 4'), text.replace('"chapters"', '"chapters2"'), text.replace('"optional"', '"required"')];
    for (const t of tampered) {
      expect(t).not.toBe(text);
      // Either a manifest no longer matches its content hash, or the signature no longer holds.
      const holds = (): boolean => {
        try {
          return integrityHolds(checkLibrary(readYaml(t)));
        } catch (e) {
          expect((e as Error).message).toContain('content hash does not match');
          return false;
        }
      };
      expect(holds()).toBe(false);
    }
    const otherKey = signLibrary(sampleBody(), seedCustody(generateKeyPair().privateKey));
    expect(integrityHolds({ ...signed(), integrity: { ...signed().integrity, publicKey: otherKey.integrity.publicKey } })).toBe(false);
    expect(integrityHolds({ ...signed(), integrity: { ...signed().integrity, publicKey: 'short' } })).toBe(false);
  });

  it('gives each manifest a content hash that does not depend on where it was made', () => {
    const [g, t] = sampleBody().manifests;
    expect(contentHash(t ?? (undefined as never))).toMatch(/^[0-9a-f]{64}$/);
    expect(contentHash(g ?? (undefined as never))).not.toBe(contentHash(t ?? (undefined as never)));
  });

  it.each([
    ['an unknown field (somewhere to put a secret)', (j: Record<string, unknown>) => { j.apiKey = 'x'; }, 'does not know'],
    ['raw memory', (j: Record<string, unknown>) => { j.memory = ['what the agent saw']; }, 'does not know'],
    ['a signed contract', (j: Record<string, unknown>) => { (j.manifests as Record<string, unknown>[])[1] = { ...(j.manifests as Record<string, unknown>[])[1], contract: {} }; }, 'does not know'],
    ['a protected kind', (j: Record<string, unknown>) => { (j.manifests as unknown[]).push({ kind: 'sentinel', name: 's' }); }, 'cannot carry (sentinel)'],
    ['a path out of the project', (j: Record<string, unknown>) => { ((j.manifests as { declared: { files: { write: string[] } } }[])[1] as { declared: { files: { write: string[] } } }).declared.files.write = ['../x']; }, 'plain path'],
    ['an absolute path', (j: Record<string, unknown>) => { ((j.manifests as { declared: { files: { read: string[] } } }[])[1] as { declared: { files: { read: string[] } } }).declared.files.read = ['/etc']; }, 'plain path'],
    ['an AAS control file', (j: Record<string, unknown>) => { ((j.manifests as { declared: { files: { write: string[] } } }[])[1] as { declared: { files: { write: string[] } } }).declared.files.write = ['.aas']; }, 'control file'],
    ['a relative command', (j: Record<string, unknown>) => { ((j.manifests as { declared: { commands: string[] } }[])[1] as { declared: { commands: string[] } }).declared.commands = ['sh']; }, 'full path'],
    ['an allowlist of nothing', (j: Record<string, unknown>) => { ((j.manifests as { declared: { network: unknown } }[])[1] as { declared: { network: unknown } }).declared.network = { mode: 'allowlist', hosts: [] }; }, 'allows no hosts'],
    ['a credential value instead of a name', (j: Record<string, unknown>) => { (j.credentials as { name: string }[])[0] = { name: 'sk proj 123', purpose: 'p', need: 'optional' } as never; }, 'never holds one'],
    ['dependencies', (j: Record<string, unknown>) => { j.dependencies = [{ name: 'other' }]; }, 'depends on other libraries'],
    ['a licence that is not SPDX', (j: Record<string, unknown>) => { j.licence = 'do what you like'; }, 'SPDX'],
    ['manifests out of order', (j: Record<string, unknown>) => { (j.manifests as unknown[]).reverse(); }, 'not in order'],
    ['the same manifest twice', (j: Record<string, unknown>) => { (j.manifests as unknown[]).push((j.manifests as unknown[])[1]); }, 'twice'],
    ['another format', (j: Record<string, unknown>) => { j.format = 'aas-library/2'; }, 'format'],
    ['an endorsement for no release', (j: Record<string, unknown>) => { j.endorsement = { releaseVersion: '1.0.0', key: 'k', signature: 's' }; }, 'release version'],
    ['a tool in another language', (j: Record<string, unknown>) => { ((j.manifests as { source: { language: string } }[])[1] as { source: { language: string } }).source.language = 'python'; }, 'language'],
    ['a source file over the limit', (j: Record<string, unknown>) => { ((j.manifests as { source: { files: Record<string, string> } }[])[1] as { source: { files: Record<string, string> } }).source.files['main.js'] = 'x'.repeat(1024 * 1024 + 1); }, 'within'],
    ['a budget that is not an amount', (j: Record<string, unknown>) => { ((j.manifests as { budget: unknown }[])[0] as { budget: unknown }).budget = { microUnits: 5, currency: 'USD' }; }, 'micro-units'],
    ['a name with capitals', (j: Record<string, unknown>) => { j.name = 'Novelist'; }, 'plain lowercase'],
    ['a missing field', (j: Record<string, unknown>) => { delete j.licence; }, 'missing licence'],
    ['a write to the whole project', (j: Record<string, unknown>) => { ((j.manifests as { declared: { files: { write: string[] } } }[])[1] as { declared: { files: { write: string[] } } }).declared.files.write = ['.']; }, 'whole project'],
    ['a field that is not a map', (j: Record<string, unknown>) => { j.integrity = 'x'; }, 'is not a map'],
    ['empty text', (j: Record<string, unknown>) => { j.requiresAas = ''; }, 'is not text'],
    ['a list that is not a list', (j: Record<string, unknown>) => { j.credentials = 'npm'; }, 'is not a list'],
    ['a revision of zero', (j: Record<string, unknown>) => { j.revision = 0; }, 'whole number'],
    ['a need that is neither', (j: Record<string, unknown>) => { (j.credentials as { need: string }[])[0] = { name: 'npm', purpose: 'p', need: 'maybe' } as never; }, 'neither required nor optional'],
    ['a network that is none of the three', (j: Record<string, unknown>) => { ((j.manifests as { declared: { network: unknown } }[])[1] as { declared: { network: unknown } }).declared.network = { mode: 'off', hosts: ['a.com'] }; }, 'not off, open'],
    ['a command that climbs', (j: Record<string, unknown>) => { ((j.manifests as { declared: { commands: string[] } }[])[1] as { declared: { commands: string[] } }).declared.commands = ['/usr/../bin/sh']; }, 'full path'],
    ['a credential grant that is a value', (j: Record<string, unknown>) => { ((j.manifests as { declared: { credentials: string[] } }[])[1] as { declared: { credentials: string[] } }).declared.credentials = ['ghp abc']; }, 'never holds one'],
    ['a manifest that is not a map', (j: Record<string, unknown>) => { (j.manifests as unknown[]).push('tool'); }, 'cannot carry (none)'],
    ['source files that are not a map', (j: Record<string, unknown>) => { ((j.manifests as { source: { files: unknown } }[])[1] as { source: { files: unknown } }).source.files = ['main.js']; }, 'source.files is not a map'],
    ['a guardrail that is neither enforced nor advisory', (j: Record<string, unknown>) => { ((j.manifests as { protection: string }[])[0] as { protection: string }).protection = 'loose'; }, 'neither enforced'],
    ['a release version that is not one', (j: Record<string, unknown>) => { j.releaseVersion = 'latest'; }, 'release version is not'],
    ['an AAS version that is not one', (j: Record<string, unknown>) => { j.requiresAas = 'any'; }, 'requiresAas is not'],
  ])('refuses %s', (_name, change, why) => {
    expect(() => checkLibrary(edit(change))).toThrow(why);
  });

  it('orders manifests by kind, name and version, and writes guardrails without a budget and endorsements', () => {
    const tool = sampleBody().manifests[1] as never as { kind: 'tool' };
    const many = sampleBody({ manifests: [{ kind: 'guardrail', name: 'a', version: 1, need: 'optional', why: 'w', protection: 'advisory' }, { kind: 'guardrail', name: 'a', version: 2, need: 'optional', why: 'w', protection: 'advisory' }, tool as never, { ...(tool as never as object), name: 'zed' } as never] });
    const l = checkLibrary(libraryJson(signLibrary(many, custody)));
    expect(l.manifests.map((m) => `${m.kind}/${m.name}@${String(m.version)}`)).toEqual(['guardrail/a@1', 'guardrail/a@2', 'tool/fmt@2', 'tool/zed@2']);
    expect(libraryJson({ ...l, releaseVersion: '1.0.0', endorsement: { releaseVersion: '1.0.0', key: 'k', signature: 's' } }).endorsement).toEqual({ releaseVersion: '1.0.0', key: 'k', signature: 's' });
    expect(integrityHolds({ ...l, integrity: { ...l.integrity, signature: { ...l.integrity.signature, keyId: 'x' } } })).toBe(false);
    expect(endorsementText(sampleBody())).toContain('"releaseVersion":null');
    expect(endorsementText(sampleBody({ releaseVersion: '2.0.0' }))).toContain('"releaseVersion":"2.0.0"');
  });

  it('accepts an endorsed release and an allowlist of hosts', () => {
    const l = signLibrary(sampleBody({ releaseVersion: '1.2.0' }), custody);
    const j = { ...libraryJson(l), endorsement: { releaseVersion: '1.2.0', key: 'ssh-ed25519 AAAA', signature: 'sig' } };
    expect(checkLibrary(j).endorsement?.releaseVersion).toBe('1.2.0');
    const tools = sampleBody().manifests.map((m) => (m.kind === 'tool' ? { ...m, declared: { ...m.declared, network: { mode: 'allowlist' as const, hosts: ['api.example.com'] } } } : m));
    expect(checkLibrary(libraryJson(signLibrary(sampleBody({ manifests: tools }), custody))).manifests[1]).toMatchObject({ declared: { network: { hosts: ['api.example.com'] } } });
  });
});
