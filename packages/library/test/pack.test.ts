import { describe, expect, it } from 'vitest';
import { generateKeyPair, seedCustody } from '@aas/core';
import { libraryJson, packLibrary, signLibrary, unpackLibrary, writeYaml } from '../src/index.js';
import { sampleBody } from './fixtures.js';

const custody = seedCustody(generateKeyPair().privateKey);
const text = writeYaml(libraryJson(signLibrary(sampleBody(), custody)));

describe('a library laid out as files', () => {
  it('unpacks into library.yaml and one file per tool file, and packs back byte for byte', () => {
    const { libraryYaml, files } = unpackLibrary(text);
    expect(Object.keys(files).sort()).toEqual(['files/fmt@2/lib/util.js', 'files/fmt@2/main.js']);
    expect(files['files/fmt@2/main.js']).toBe("const fs = require('fs');\nconsole.log('ok');\n");
    expect(libraryYaml).toContain('files/fmt@2/main.js');
    expect(libraryYaml).not.toContain("require('fs')");
    expect(packLibrary(libraryYaml, (p) => files[p] ?? null)).toBe(text);
  });

  it('refuses a library it could not pack back the same, or one changed since it was signed', () => {
    expect(() => unpackLibrary(`${text}\n`)).toThrow('not in the form AAS writes');
    const tampered = writeYaml(libraryJson({ ...signLibrary(sampleBody(), custody), revision: 4 }));
    expect(() => unpackLibrary(tampered)).toThrow('changed since it was signed');
    const { libraryYaml, files } = unpackLibrary(text);
    // An edited file: its signature no longer holds, so it is refused, with how to change a library.
    expect(() => packLibrary(libraryYaml, (p) => (p === 'files/fmt@2/main.js' ? 'changed\n' : files[p] ?? null))).toThrow('release it again with aas publish');
    expect(() => packLibrary(libraryYaml, (p) => (p === 'files/fmt@2/main.js' ? null : files[p] ?? null))).toThrow('files/fmt@2/main.js is missing');
    // library.yaml cannot point the packer at any other file.
    expect(() => packLibrary(libraryYaml.replace('files/fmt@2/main.js', '../../etc/passwd'), (p) => files[p] ?? null)).toThrow('is not at files/fmt@2/main.js');
    expect(() => packLibrary('format: x\n', () => null)).toThrow('has no manifests');
    // A change outside the files breaks the signature the same way; any other fault is the library's own.
    expect(() => packLibrary(libraryYaml.replace('revision: 3', 'revision: 4'), (p) => files[p] ?? null)).toThrow('release it again with aas publish');
    expect(() => packLibrary(libraryYaml.replace('licence: "MIT"', 'licence: "not a licence!"'), (p) => files[p] ?? null)).toThrow('The library is refused');
  });
});
