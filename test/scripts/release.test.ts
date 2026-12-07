import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LAYA_BUNDLE, LAYA_FILES, NODE_VERSION, SHIP, SKIP, build, bundled, filesUnder, stray, installer, main, notices, releaseTrust, sbom, shipped, sign, tar, writeBundle, writeRelease, type Entry } from '../../scripts/release.mjs';
import { Laya } from '@aas/decisions';
import { softwareAuthenticator } from '../support/authenticator.js';
import { VERSION } from '../../packages/cli/src/version.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-release-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const here = `${process.platform}-${process.arch}`;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
let made = 0;
const fresh = (name: string) => {
  made += 1;
  const d = join(dir, `${name}-${String(made)}`);
  mkdirSync(d);
  return d;
};
const keygen = (name: string) => {
  const k = join(dir, name);
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', k], { stdio: 'ignore' });
  return k;
};
const key = keygen('release');
const other = keygen('other');
const helper = join(dir, 'helper');
writeFileSync(helper, '#!/bin/sh\n');
const io = () => {
  const o = { out: '', err: '' };
  return { o, io: { stdout: { write: (s: string) => (o.out += s) }, stderr: { write: (s: string) => (o.err += s) } } };
};

/**
 * The environment an installer runs in unless a test gives its own: a home folder of its own, so nothing it does (the
 * aas link in ~/.local/bin, a login service) can touch the home of whoever runs the tests.
 */
const testHome = realpathSync(mkdtempSync(join(tmpdir(), 'aas-install-home-')));
// Stand-ins for launchctl and systemctl first on the PATH, so no test can ever start, stop or replace the login
// service of whoever runs the tests (one once replaced the real Sentinel's).
const serviceTools = realpathSync(mkdtempSync(join(tmpdir(), 'aas-install-tools-')));
for (const tool of ['launchctl', 'systemctl']) writeFileSync(join(serviceTools, tool), '#!/bin/sh\n[ "$1" = print ] && exit 1\nexit 0\n', { mode: 0o755 });
const isolated: NodeJS.ProcessEnv = { ...process.env, HOME: testHome, PATH: `${serviceTools}:${process.env.PATH ?? ''}` };

/** Any environment, with stand-in service tools first on its PATH unless the test put its own there. */
function guarded(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const first = (env.PATH ?? '').split(':')[0] ?? '';
  return first !== '' && existsSync(join(first, 'launchctl')) ? env : { ...env, PATH: `${serviceTools}:${env.PATH ?? ''}` };
}

/** Runs a release's installer on an archive. */
function install(release: string, archive: string, args: readonly string[] = [], env: NodeJS.ProcessEnv = isolated) {
  const r = spawnSync('sh', [join(release, 'install.sh'), archive, join(release, 'SHA256SUMS'), join(release, 'SHA256SUMS.sig'), ...args], { encoding: 'utf8', env: guarded(env) });
  return { status: r.status, out: r.stdout, err: r.stderr };
}
const installer_ = (release: string, args: readonly string[], env: NodeJS.ProcessEnv = isolated) => {
  const r = spawnSync('sh', [join(release, 'install.sh'), ...args], { encoding: 'utf8', env: guarded(env) });
  return { status: r.status, out: r.stdout, err: r.stderr };
};

// The decisions package's tiny test model stands in for the 1.7 GB round-1 bundle.
const tiny = join(import.meta.dirname, '../../packages/decisions/test/fixtures/tiny');
const tinyHashes = Object.fromEntries(LAYA_FILES.map((f) => [f, sha(readFileSync(join(tiny, f)))]));

/** A small signed release: a VERSION file and a stand-in bin/aas, or whatever archive bytes are given; with the tiny bundle if asked. */
function small(version: string, o: { name?: string; versionFile?: string; raw?: Buffer; laya?: boolean; manifest?: (m: string) => string; extra?: Entry[]; key?: string } = {}) {
  const out = fresh('small');
  const files: Entry[] = [
    { path: 'VERSION', data: Buffer.from(`${o.versionFile ?? version}\n`), mode: 0o644 },
    { path: 'bin/aas', data: Buffer.from(`#!/bin/sh\necho aas ${version}\n`), mode: 0o755 },
  ];
  const listed = files.map((e) => `${sha(e.data)}  ${e.path}\n`).join('');
  const entries: Entry[] = [...files, ...(o.extra ?? []), { path: 'MANIFEST', data: Buffer.from(o.manifest === undefined ? listed : o.manifest(listed)), mode: 0o644 }];
  const file = o.name ?? `aas-${version}-${here}.tar.gz`;
  const extra = o.laya === true ? [{ name: LAYA_BUNDLE, sha256: writeBundle(tiny, join(out, LAYA_BUNDLE), tinyHashes) }] : [];
  writeRelease(out, file, gzipSync(o.raw ?? tar(entries)), o.key ?? key, undefined, extra);
  return { out, archive: join(out, file), bundle: join(out, LAYA_BUNDLE) };
}

/** One ustar entry made without the builder's checks, for archives it would never make. */
function rawEntry(name: string, type: string, link = '', data = Buffer.alloc(0)) {
  const h = Buffer.alloc(512);
  h.write(name, 0);
  h.write('0000644', 100);
  h.write('0000000', 108);
  h.write('0000000', 116);
  h.write(data.length.toString(8).padStart(11, '0'), 124);
  h.write('00000000000', 136);
  h.write('        ', 148);
  h.write(type, 156);
  h.write(link, 157);
  h.write('ustar', 257);
  h.write('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}
/** An archive of a VERSION file and one raw entry. */
const withVersion = (entry: Buffer) => Buffer.concat([rawEntry('VERSION', '0', '', Buffer.from('1.0.0\n')), entry, Buffer.alloc(1024)]);

let real = { out: '', file: '', archive: '', entries: [] as string[] };
beforeAll(() => {
  const out = fresh('real');
  const r = build({ version: VERSION, out, key, helper, trust: 'development' });
  real = { out, file: r.file, archive: join(out, r.file), entries: r.entries };
}, 120_000);

describe('a release', () => {
  it('installs and runs from its own folder, carrying only what it lists', () => {
    expect(real.file).toBe(`aas-${VERSION}-${here}.tar.gz`);
    const prefix = join(fresh('p'), 'aas');
    const r = install(real.out, real.archive, ['--prefix', prefix]);
    expect(r.err).toBe('');
    expect(r.status).toBe(0);
    expect(r.out).toContain(`aas ${VERSION} installed in ${prefix}`);
    // The aas command is linked into ~/.local/bin, and the line to put that folder on the PATH is printed when it is not.
    expect(readlinkSync(join(testHome, '.local', 'bin', 'aas'))).toBe(join(prefix, 'current', 'bin', 'aas'));
    expect(r.out).toContain(`export PATH="${testHome}/.local/bin:$PATH"`);
    // On the PATH already: ready, and no line to paste.
    const onPath = install(real.out, real.archive, ['--prefix', prefix], { ...isolated, PATH: `${join(testHome, '.local', 'bin')}:${process.env.PATH ?? ''}` });
    expect(onPath.out).toContain('aas: the aas command is ready.');
    // A file there that is not this install's link is left alone.
    const otherHome = realpathSync(mkdtempSync(join(tmpdir(), 'aas-install-other-')));
    mkdirSync(join(otherHome, '.local', 'bin'), { recursive: true });
    writeFileSync(join(otherHome, '.local', 'bin', 'aas'), 'mine');
    expect(install(real.out, real.archive, ['--prefix', join(otherHome, 'aas')], { ...isolated, HOME: otherHome }).out).toContain('is not this install\'s, so it was left alone');
    expect(readFileSync(join(otherHome, '.local', 'bin', 'aas'), 'utf8')).toBe('mine');
    const fingerprint = spawnSync('ssh-keygen', ['-l', '-f', `${key}.pub`], { encoding: 'utf8' }).stdout.split(' ')[1] ?? '';
    expect(r.out).toContain(`aas install: signed by the AAS release key ${fingerprint}\n`);
    const current = join(prefix, 'current');

    // NODE_OPTIONS from the environment would make the runtime load this missing file and fail; the launcher clears it.
    const env = { ...process.env, NODE_OPTIONS: `--require ${join(dir, 'missing.js')}` };
    const v = spawnSync(join(current, 'bin', 'aas'), ['version'], { encoding: 'utf8', env });
    expect([v.status, v.stdout, v.stderr]).toEqual([0, `aas ${VERSION}\n`, '']);
    const links = fresh('links');
    symlinkSync(relative(links, join(current, 'bin', 'aas')), join(links, 'aas'));
    expect(spawnSync(join(links, 'aas'), ['version'], { encoding: 'utf8' }).stdout).toBe(`aas ${VERSION}\n`);

    // Every file is in the manifest with its checksum, and the runtime is Node exactly as it was.
    const manifest = readFileSync(join(current, 'MANIFEST'), 'utf8').trim().split('\n').map((l) => l.split('  ') as [string, string]);
    expect([...manifest.map(([, p]) => p), 'MANIFEST'].sort()).toEqual([...real.entries].sort());
    for (const [hash, p] of manifest) expect(sha(readFileSync(join(current, p))), p).toBe(hash);
    expect(manifest.find(([, p]) => p === 'runtime/node')?.[0]).toBe(sha(readFileSync(process.execPath)));

    expect(real.entries).toContain(`node_modules/onnxruntime-node/bin/napi-v6/${process.platform}/${process.arch}/onnxruntime_binding.node`);
    expect(real.entries).toContain('THIRD-PARTY-NOTICES.md');
    expect(real.entries).toEqual(expect.arrayContaining(['LICENSE', 'NOTICE', 'node_modules/@aas/decisions/round1.json']));
    expect(real.entries).toContain('SBOM.cdx.json');
    const bom = JSON.parse(sbom({ version: VERSION, runtime: process.execPath, helper })) as { bomFormat: string; specVersion: string; components: { name: string; purl?: string; licenses?: { expression: string }[]; hashes?: { content: string }[] }[] };
    expect([bom.bomFormat, bom.specVersion]).toEqual(['CycloneDX', '1.5']);
    expect(bom.components.map((c) => c.purl).filter(Boolean)).toEqual(expect.arrayContaining(['pkg:npm/%40huggingface/tokenizers@0.2.0', 'pkg:npm/yaml@2.9.0', 'pkg:cargo/libc@0.2.191', `pkg:generic/node@${NODE_VERSION}`]));
    expect(bom.components.find((c) => c.name === 'node')?.hashes?.[0]?.content).toBe(sha(readFileSync(process.execPath)));
    // Every package and crate carries its licence and its pinned hash.
    for (const c of bom.components.filter((x) => x.purl?.startsWith('pkg:npm/') === true || x.purl?.startsWith('pkg:cargo/') === true)) {
      expect(c.licenses?.[0]?.expression, c.name).toMatch(/^[A-Za-z0-9.+ -]+$/);
      expect(c.hashes?.[0]?.content, c.name).toMatch(c.purl?.startsWith('pkg:npm/') === true ? /^[0-9a-f]{128}$/ : /^[0-9a-f]{64}$/);
    }
    // The same release, the same bill.
    expect(sbom({ version: VERSION, runtime: process.execPath, helper })).toBe(sbom({ version: VERSION, runtime: process.execPath, helper }));
    expect(real.entries.filter((p) => /\.(d\.ts|map)$/.test(p))).toEqual([]);
    const tops = new Set(real.entries.filter((p) => p.startsWith('node_modules/')).map((p) => p.split('/').slice(1, p.startsWith('node_modules/@') ? 3 : 2).join('/')));
    for (const t of tops) expect(t.startsWith('@aas/') || Object.hasOwn(SHIP, t), t).toBe(true);
    for (const s of Object.keys(SKIP)) expect(tops.has(s)).toBe(false);

    // The native inference library, the tokenizer and every AAS package load from the installed folder alone.
    const probe = [
      "const { createRequire } = require('node:module');",
      "const r = createRequire(process.argv[1] + '/node_modules/@aas/decisions/package.json');",
      "if (typeof r('onnxruntime-node').InferenceSession.create !== 'function') process.exit(2);",
      "r('@huggingface/tokenizers'); r('yaml');",
      "import(process.argv[1] + '/node_modules/@aas/service/dist/index.js').then(() => import(process.argv[1] + '/node_modules/@aas/cli/dist/main.js')).then(() => process.stdout.write('ok'));",
    ].join('\n');
    const p = spawnSync(join(current, 'runtime', 'node'), ['--disable-warning=ExperimentalWarning', '-e', probe, current], { encoding: 'utf8', cwd: links });
    expect([p.status, p.stdout, p.stderr]).toEqual([0, 'ok', '']);
  }, 120_000);

  it('gives the same bytes from the same inputs, through the command line too', () => {
    const out = fresh('again');
    const { o, io: streams } = io();
    expect(main([VERSION, out, '--key', key, '--helper', helper, '--development'], streams, NODE_VERSION)).toBe(0);
    expect(o.out).toBe(readFileSync(join(real.out, 'SHA256SUMS'), 'utf8'));
    for (const f of [real.file, 'install.sh', 'SHA256SUMS', 'SHA256SUMS.sig']) expect(readFileSync(join(out, f)).equals(readFileSync(join(real.out, f))), f).toBe(true);
  }, 120_000);

  it('refuses to build from the wrong inputs', () => {
    const out = fresh('wrong');
    expect(() => build({ version: '1.0', out, key, helper })).toThrow(/three numbers/);
    expect(() => build({ version: '1.0.1000', out, key, helper })).toThrow(/three numbers/);
    expect(() => build({ version: '999.9.9', out, key, helper })).toThrow(`AAS says it is ${VERSION}: set packages/core/src/version.ts to 999.9.9`);
    const usage = io();
    expect(main(['1.0.0'], usage.io)).toBe(1);
    expect(usage.o.err).toMatch(/^usage: release\.mjs/);
    const node = io();
    expect(main([VERSION, out], node.io, 'v20.0.0')).toBe(1);
    expect(node.o.err).toBe(`A release ships Node ${NODE_VERSION} and is built with it; this is v20.0.0.\n`);
    const missing = io();
    expect(main([VERSION, out, '--helper', join(dir, 'none'), '--key', '--development'], missing.io, NODE_VERSION)).toBe(1);
    expect(missing.o.err).toContain('ENOENT');
    // Through the command line the bundle must be round 1's; the tiny model is not.
    const notRound1 = io();
    expect(main([VERSION, out, '--key', key, '--helper', helper, '--laya', tiny, '--development'], notRound1.io, NODE_VERSION)).toBe(1);
    expect(notRound1.o.err).toBe("The Laya bundle's laya.onnx does not match its pinned hash.\n");
    expect(existsSync(join(out, LAYA_BUNDLE))).toBe(false);
  });

  it('finds built files whose source is gone, so they never ship', () => {
    const pkg = fresh('stray');
    mkdirSync(join(pkg, 'src', 'deep'), { recursive: true });
    mkdirSync(join(pkg, 'dist', 'deep'), { recursive: true });
    for (const f of ['src/a.ts', 'src/deep/b.ts', 'dist/a.js', 'dist/a.d.ts', 'dist/deep/b.js', 'dist/old.js', 'dist/deep/gone.js', 'dist/old.js.map']) writeFileSync(join(pkg, f), '');
    expect(stray(join(pkg, 'dist'), join(pkg, 'src'))).toEqual(['deep/gone.js', 'old.js']);
  });
});

describe('the installer', () => {
  it('refuses an altered, incomplete, unsigned or misnamed release before changing anything', { timeout: 60_000 }, () => {
    const prefix = join(fresh('p'), 'aas');
    const refuses = (release: string, archive: string, message: RegExp | string) => {
      const r = install(release, archive, ['--prefix', prefix]);
      expect(r.status, r.err).toBe(1);
      expect(r.err).toMatch(message);
      expect(existsSync(prefix)).toBe(false);
    };
    const good = small('1.0.0');
    const bytes = readFileSync(good.archive);

    const altered = small('1.0.0');
    const flipped = Buffer.from(bytes);
    flipped[flipped.length - 20] = (flipped[flipped.length - 20] ?? 0) ^ 1;
    writeFileSync(altered.archive, flipped);
    refuses(altered.out, altered.archive, /does not match its signed checksum: it was altered or did not download completely/);

    const partial = small('1.0.0');
    writeFileSync(partial.archive, bytes.subarray(0, Math.floor(bytes.length / 2)));
    refuses(partial.out, partial.archive, /does not match its signed checksum/);

    const wrongKey = small('1.0.0');
    writeFileSync(join(wrongKey.out, 'SHA256SUMS.sig'), sign(readFileSync(join(wrongKey.out, 'SHA256SUMS'), 'utf8'), other));
    refuses(wrongKey.out, wrongKey.archive, /not signed by the AAS release key/);

    const edited = small('1.0.0');
    writeFileSync(edited.archive, flipped);
    writeFileSync(join(edited.out, 'SHA256SUMS'), readFileSync(join(edited.out, 'SHA256SUMS'), 'utf8').replace(sha(bytes), sha(flipped)));
    refuses(edited.out, edited.archive, /not signed by the AAS release key/);

    const misnamed = small('1.0.0');
    copyFileSync(misnamed.archive, join(misnamed.out, 'aas-1.0.0.tar.gz'));
    refuses(misnamed.out, join(misnamed.out, 'aas-1.0.0.tar.gz'), /is not named like an AAS release/);

    const unlisted = small('1.0.0');
    copyFileSync(unlisted.archive, join(unlisted.out, `aas-1.0.1-${here}.tar.gz`));
    refuses(unlisted.out, join(unlisted.out, `aas-1.0.1-${here}.tar.gz`), /is not in the signed checksum list/);

    const elsewhere = small('1.0.0', { name: 'aas-1.0.0-freebsd-mips.tar.gz' });
    refuses(elsewhere.out, elsewhere.archive, /is not for this machine/);

    const unreadable = small('1.0.0', { raw: Buffer.from('not an archive') });
    refuses(unreadable.out, unreadable.archive, /cannot be read/);

    const escaping = small('1.0.0', { raw: withVersion(rawEntry('../evil', '0', '', Buffer.from('x'))) });
    refuses(escaping.out, escaping.archive, /names a path outside itself/);

    const linked = small('1.0.0', { raw: withVersion(rawEntry('bin/aas', '2', '/etc/passwd')) });
    refuses(linked.out, linked.archive, /holds something other than plain files and folders/);

    // What is unpacked must be exactly what its MANIFEST lists.
    for (const [why, release] of [
      ['a file changed', small('1.0.0', { manifest: (m) => m.replace(/^[0-9a-f]{8}/, '00000000') })],
      ['a file not listed', small('1.0.0', { extra: [{ path: 'bin/extra', data: Buffer.from('x'), mode: 0o755 }] })],
    ] as const) {
      const bad = install(release.out, release.archive, ['--prefix', prefix]);
      expect([bad.status, bad.err], why).toEqual([1, `aas install: ${release.archive.split('/').pop() ?? ''} does not match its own MANIFEST\n`]);
    }
    rmSync(prefix, { recursive: true, force: true });
    const lying = small('1.0.0', { versionFile: '9.9.9' });
    const r = install(lying.out, lying.archive, ['--prefix', prefix]);
    expect([r.status, r.err]).toEqual([1, `aas install: ${lying.archive.split('/').pop() ?? ''} does not hold version 1.0.0\n`]);
    expect(readdirSync(join(prefix, 'versions'))).toEqual([]);
    expect(existsSync(join(prefix, 'INSTALLED'))).toBe(false);
  });

  it('upgrades, keeps one version to go back to, refuses to go back, and uninstalls only what it made', () => {
    const prefix = join(fresh('p'), 'aas');
    const ok = (version: string) => {
      const s = small(version);
      const r = install(s.out, s.archive, ['--prefix', prefix]);
      expect(r.status, r.err).toBe(0);
      return s;
    };
    ok('1.0.0');
    ok('1.1.0');
    mkdirSync(join(prefix, 'versions', '.stage-left-by-a-crash'));
    const last = ok('1.2.0');
    expect(readdirSync(join(prefix, 'versions')).sort()).toEqual(['1.1.0', '1.2.0']);
    expect(readlinkSync(join(prefix, 'current'))).toBe('versions/1.2.0');
    expect(readFileSync(join(prefix, 'INSTALLED'), 'utf8')).toBe('1.2.0\n');
    expect(spawnSync(join(prefix, 'current', 'bin', 'aas'), { encoding: 'utf8' }).stdout).toBe('aas 1.2.0\n');

    // The same version again repairs it in place.
    writeFileSync(join(prefix, 'current', 'bin', 'aas'), 'changed');
    expect(install(last.out, last.archive, ['--prefix', prefix]).status).toBe(0);
    expect(spawnSync(join(prefix, 'current', 'bin', 'aas'), { encoding: 'utf8' }).stdout).toBe('aas 1.2.0\n');

    const older = small('1.1.5');
    const back = install(older.out, older.archive, ['--prefix', prefix]);
    expect([back.status, back.err]).toEqual([1, 'aas install: refusing to go back from 1.2.0 to 1.1.5\n']);
    expect(readFileSync(join(prefix, 'INSTALLED'), 'utf8')).toBe('1.2.0\n');

    // Versions compare by number, not by text: 1.10.0 is newer than 1.2.0.
    ok('1.10.0');
    expect(readdirSync(join(prefix, 'versions')).sort()).toEqual(['1.10.0', '1.2.0']);

    writeFileSync(join(prefix, 'notes.txt'), 'mine');
    const gone = installer_(last.out, ['--uninstall', '--prefix', prefix]);
    expect(gone.status).toBe(0);
    expect(gone.out).toContain(`removed from ${prefix}`);
    expect(readdirSync(prefix)).toEqual(['notes.txt']);
    // The aas link goes with it, when it is this install's.
    expect(existsSync(join(testHome, '.local', 'bin', 'aas')) && readlinkSync(join(testHome, '.local', 'bin', 'aas')) === join(prefix, 'current', 'bin', 'aas')).toBe(false);
    const again = installer_(last.out, ['--uninstall', '--prefix', prefix]);
    expect([again.status, again.err]).toEqual([1, `aas install: AAS is not installed in ${prefix}\n`]);
    // A record of the installed version that is not one is not trusted for the downgrade check.
    writeFileSync(join(prefix, 'INSTALLED'), 'not a version\n');
    const confused = install(last.out, last.archive, ['--prefix', prefix]);
    expect([confused.status, confused.err]).toEqual([1, `aas install: ${prefix}/INSTALLED does not name a version; install into a new folder\n`]);
  });

  it('installs into the home folder by default, and uninstalls from it completely', () => {
    const home = fresh('home');
    const env = { ...process.env, HOME: home };
    const s = small('1.0.0');
    expect(install(s.out, s.archive, [], env).status).toBe(0);
    expect(existsSync(join(home, '.local', 'aas', 'current', 'bin', 'aas'))).toBe(true);
    expect(installer_(s.out, ['--uninstall'], env).status).toBe(0);
    expect(existsSync(join(home, '.local', 'aas'))).toBe(false);
    expect(existsSync(join(home, '.local'))).toBe(true);
  });

  it('refuses arguments it does not understand', () => {
    const s = small('1.0.0');
    const says = (args: readonly string[], message: string) => {
      const r = installer_(s.out, args);
      expect([r.status, r.err]).toEqual([1, `aas install: ${message}\n`]);
    };
    const usage = 'usage: install.sh (everything beside it), or install.sh [<archive.tar.gz>] <SHA256SUMS> <SHA256SUMS.sig> [--laya <bundle.tar>] [--prefix <folder>] [--service] [--no-laya]';
    says(['a', 'b'], usage);
    // No files named and nothing beside it: it downloads the release, and says so when it cannot.
    const bare = fresh('bare');
    copyFileSync(join(s.out, 'install.sh'), join(bare, 'install.sh'));
    const r = installer_(bare, ['--no-service'], { ...isolated, AAS_RELEASE_URL: `file://${bare}/none` });
    expect([r.status, r.err]).toEqual([1, `aas install: could not download SHA256SUMS from file://${bare}/none\n`]);
    says(['--laya'], '--laya needs a bundle');
    if (process.getuid?.() !== 0) says(['a', 'b', 'c', '--standard'], '--standard needs root: run it with sudo');
    says([join(s.out, 'SHA256SUMS'), join(s.out, 'SHA256SUMS.sig'), '--laya', join(dir, 'none.tar')], `no such file: ${join(dir, 'none.tar')}`);
    says(['a', 'b', 'c', '--service', '--prefix', '/tmp/with space'], '--service needs the install folder and home folder to be plain paths (letters, digits and . _ / @ + -)');
    says(['a', 'b', 'c', '--standard', '--prefix', '/opt/a"s</string>'], '--standard needs the install folder to be a plain path (letters, digits and . _ / @ + -)');
    says(['a', 'b', 'c', 'd'], 'too many arguments');
    says(['--bogus'], 'unknown option --bogus');
    says(['--prefix'], '--prefix needs a folder');
    says(['--prefix', 'relative'], 'the install folder must be an absolute path, not relative');
    says([join(dir, 'none'), join(s.out, 'SHA256SUMS'), join(s.out, 'SHA256SUMS.sig'), '--prefix', join(dir, 'x')], `no such file: ${join(dir, 'none')}`);
    says(['a', 'b', 'c', '--prefix', join(dir, 'x')], 'no such file: b');
  });
});

describe('the Laya bundle', () => {
  it('is written as a plain archive of exactly its files, each checked against its pinned hash', () => {
    const out = fresh('bundle');
    const file = join(out, LAYA_BUNDLE);
    const hash = writeBundle(tiny, file, tinyHashes);
    expect(hash).toBe(sha(readFileSync(file)));
    expect(spawnSync('tar', ['-tf', file], { encoding: 'utf8' }).stdout.trim().split('\n')).toEqual([...LAYA_FILES]);
    const unpacked = fresh('unpacked');
    expect(spawnSync('tar', ['-xf', file, '-C', unpacked]).status).toBe(0);
    for (const f of LAYA_FILES) expect(readFileSync(join(unpacked, f)).equals(readFileSync(join(tiny, f))), f).toBe(true);
    // A file that does not match leaves nothing behind.
    expect(() => writeBundle(tiny, join(out, 'bad.tar'), { ...tinyHashes, 'laya.onnx.data': '0'.repeat(64) })).toThrow("laya.onnx.data does not match its pinned hash");
    expect(existsSync(join(out, 'bad.tar'))).toBe(false);
    // Through build(), it joins the release and its signed checksums.
    const r = build({ version: VERSION, out: fresh('with-laya'), key, helper, laya: tiny, layaHashes: tinyHashes, trust: 'development' });
    expect(r.sums.trim().split('\n').map((l) => l.split('  ')[1])).toEqual([r.file, LAYA_BUNDLE, 'install.sh']);
  }, 120_000);

  it('installs into the machine-wide models folder in a form the Sentinel opens, alone or with a release, and refuses an altered one', async () => {
    const home = fresh('home');
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'XDG_DATA_HOME' && k !== 'XDG_CONFIG_HOME')), HOME: home };
    const models = process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'aas', 'models') : join(home, '.local', 'share', 'aas', 'models');
    const s = small('1.0.0', { laya: true });
    const both = install(s.out, s.archive, ['--laya', s.bundle], env);
    expect(both.status, both.err).toBe(0);
    expect(both.out).toContain(`aas: the Laya bundle round1 is in ${join(models, 'round1')}.`);
    expect(statSync(join(models, 'round1')).mode & 0o777).toBe(0o755);
    expect(statSync(join(models, 'round1', 'laya.onnx.data')).mode & 0o777).toBe(0o644);
    const laya = await Laya.load(join(models, 'round1'), { hashes: tinyHashes, build: 'tiny' });
    expect(laya.build).toBe('tiny');
    await laya.close();
    expect(readdirSync(models)).toEqual(['round1']);

    // One command, no files named: everything beside install.sh, the archive for this machine and the Laya bundle.
    const oneHome = fresh('one-home');
    const oneEnv = { ...env, HOME: oneHome };
    const one = installer_(s.out, ['--no-service', '--prefix', join(oneHome, 'aas')], oneEnv);
    expect(one.status, one.err).toBe(0);
    expect(one.out).toContain('aas 1.0.0 installed in');
    expect(one.out).toContain('aas: the Laya bundle round1 is in');
    // With the service left in (the default), launchd or systemd is asked to run the Sentinel: stand-ins record it.
    const tools = fresh('one-tools');
    for (const tool of ['launchctl', 'systemctl']) writeFileSync(join(tools, tool), `#!/bin/sh\necho "${tool} $*" >> "${join(tools, 'calls')}"\n[ "$1" = print ] && exit 1\nexit 0\n`, { mode: 0o755 });
    const served = installer_(s.out, ['--prefix', join(oneHome, 'aas2'), '--no-laya'], { ...oneEnv, PATH: `${tools}:${process.env.PATH ?? ''}` });
    expect(served.status, served.err).toBe(0);
    expect(served.out).toContain('the Sentinel runs as a login service for you');
    expect(served.out).not.toContain('Laya bundle');
    // Run as `curl … | sh` from a folder with nothing in it: the release is downloaded, then checked and installed.
    const empty = fresh('piped');
    const piped = spawnSync('sh', ['-s', '--', '--no-service'], { input: readFileSync(join(s.out, 'install.sh')), cwd: empty, encoding: 'utf8', env: guarded({ ...oneEnv, AAS_RELEASE_URL: `file://${s.out}` }) });
    expect(piped.status, piped.stderr).toBe(0);
    expect(piped.stdout).toContain(`aas install: downloading the release from file://${s.out}`);
    expect(piped.stdout).toContain('aas: the Laya bundle round1 is in');
    expect(readdirSync(empty)).toEqual([]);
    // Piped from a folder that happens to hold a checksum list (an old download, say): that list is ignored, and the
    // release is downloaded as from anywhere else.
    const stray = fresh('stray');
    writeFileSync(join(stray, 'SHA256SUMS'), 'not this one\n');
    const strayRun = spawnSync('sh', ['-s', '--', '--no-service'], { input: readFileSync(join(s.out, 'install.sh')), cwd: stray, encoding: 'utf8', env: guarded({ ...oneEnv, AAS_RELEASE_URL: `file://${s.out}` }) });
    expect(strayRun.status, strayRun.stderr).toBe(0);
    expect(strayRun.stdout).toContain(`aas install: downloading the release from file://${s.out}`);
    const noRelease = fresh('no-release');
    const nowhere = spawnSync('sh', ['-s', '--', '--no-service'], { input: readFileSync(join(s.out, 'install.sh')), cwd: empty, encoding: 'utf8', env: guarded({ ...oneEnv, AAS_RELEASE_URL: `file://${noRelease}` }) });
    expect([nowhere.status, nowhere.stderr]).toEqual([1, `aas install: could not download SHA256SUMS from file://${noRelease}\n`]);
    // By default it downloads the latest release of the public repository.
    expect(readFileSync(join(s.out, 'install.sh'), 'utf8')).toContain('https://github.com/openthoughtproject/aas/releases/latest/download');

    // The bundle the list names must be there, unless left out.
    const noBundle = small('1.0.1', { laya: true });
    rmSync(noBundle.bundle);
    const missing = installer_(noBundle.out, ['--no-service', '--prefix', join(oneHome, 'aas3')], oneEnv);
    expect([missing.status, missing.err]).toEqual([1, `aas install: the checksum list names ${LAYA_BUNDLE}, but it is not beside install.sh: download it too, or leave it out with --no-laya\n`]);
    // No archive for this machine in the list.
    const other = small('1.0.2', { name: 'aas-1.0.2-plan9-mips.tar.gz' });
    expect(installer_(other.out, ['--no-service'], oneEnv).err).toContain('this release has no archive for this machine');

    // The bundle alone, with the checksum list and its signature: AAS itself is left as it is.
    const alone = installer_(s.out, [join(s.out, 'SHA256SUMS'), join(s.out, 'SHA256SUMS.sig'), '--laya', s.bundle, '--prefix', join(home, 'elsewhere')], env);
    expect(alone.status, alone.err).toBe(0);
    expect(existsSync(join(home, 'elsewhere'))).toBe(false);

    const refuses = (bundle: string, message: string) => {
      const r = installer_(s.out, [join(s.out, 'SHA256SUMS'), join(s.out, 'SHA256SUMS.sig'), '--laya', bundle], env);
      expect([r.status, r.err]).toEqual([1, `aas install: ${message}\n`]);
    };
    const altered = Buffer.from(readFileSync(s.bundle));
    altered[600] = (altered[600] ?? 0) ^ 1;
    writeFileSync(join(fresh('x'), LAYA_BUNDLE), altered);
    refuses(join(dir, `x-${String(made)}`, LAYA_BUNDLE), `${LAYA_BUNDLE} does not match its signed checksum: it was altered or did not download completely`);
    copyFileSync(s.bundle, join(fresh('y'), 'aas-laya-round2.tar'));
    refuses(join(dir, `y-${String(made)}`, 'aas-laya-round2.tar'), 'aas-laya-round2.tar is not in the signed checksum list');
    copyFileSync(s.bundle, join(fresh('z'), 'laya.tar'));
    refuses(join(dir, `z-${String(made)}`, 'laya.tar'), 'laya.tar is not named like a Laya bundle');
  });
});

describe('the login service', () => {
  it('runs the Sentinel as a login service when asked, restarts it on upgrade, and removes it on uninstall', async () => {
    // Stand-ins for launchctl and systemctl that record what they were asked, so the machine's own are not touched.
    const home = fresh('home');
    const tools = fresh('tools');
    const log = join(tools, 'calls');
    for (const tool of ['launchctl', 'systemctl']) {
      writeFileSync(join(tools, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\n`);
      chmodSync(join(tools, tool), 0o755);
    }
    // launchd lets the old job go once asked once more, and refuses the first start while it is still going, as the
    // real one did on the first reinstall ("Bootstrap failed: 5: Input/output error").
    writeFileSync(join(tools, 'launchctl'), [
      '#!/bin/sh', `echo "launchctl $*" >> "${log}"`,
      `if [ "$1" = print ]; then [ -f "${tools}/gone" ] && exit 1; touch "${tools}/gone"; exit 0; fi`,
      `if [ "$1" = bootstrap ] && [ ! -f "${tools}/started" ]; then touch "${tools}/started"; exit 5; fi`,
      'exit 0', '',
    ].join('\n'));
    const rest = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'XDG_CONFIG_HOME'));
    const env = { ...rest, HOME: home, PATH: `${tools}:${process.env.PATH ?? ''}` };
    const calls = () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
    const uid = String(process.getuid?.() ?? 0);
    const prefix = join(home, '.local', 'aas');
    const plist = join(home, 'Library', 'LaunchAgents', 'org.openthoughtproject.aas.sentinel.plist');
    const unit = join(home, '.config', 'systemd', 'user', 'aas-sentinel.service');
    const file = process.platform === 'darwin' ? plist : unit;

    // Without --service nothing is registered.
    const plain = small('1.0.0');
    expect(install(plain.out, plain.archive, [], env).status).toBe(0);
    expect([existsSync(plist), existsSync(unit), calls()]).toEqual([false, false, '']);

    // A node the earlier version left running (its service gone, it still held the cluster's lead): stopped by the
    // upgrade, by its path; a process of anything else is not.
    const stray = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)', `${prefix}/versions/1.0.0/node_modules/@aas/service/dist/bin.js`, '--node'], { stdio: 'ignore' });
    const other = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)', `${prefix}/versions/1.0.0/node_modules/@aas/service/dist/agent-host-bin.js`], { stdio: 'ignore' });
    const strayGone = new Promise((resolve) => { stray.on('exit', resolve); });
    const s = small('1.1.0');
    const r = install(s.out, s.archive, ['--service'], env);
    expect(r.status, r.err).toBe(0);
    expect(r.out).toContain('the Sentinel runs as a login service for you');
    await strayGone;
    expect(other.exitCode).toBeNull();
    other.kill();
    const text = readFileSync(file, 'utf8');
    if (process.platform === 'darwin') {
      expect(text).toContain(`<array><string>${prefix}/current/bin/aas-sentinel</string></array>`);
      expect(text).toContain('<key>Umask</key><integer>63</integer>');
      expect(spawnSync('plutil', ['-lint', plist]).status).toBe(0);
      const job = `gui/${uid}/org.openthoughtproject.aas.sentinel`;
      expect(calls()).toBe(`launchctl bootout ${job}\nlaunchctl print ${job}\nlaunchctl print ${job}\nlaunchctl bootstrap gui/${uid} ${plist}\nlaunchctl bootstrap gui/${uid} ${plist}\n`);
    } else {
      expect(text).toContain(`ExecStart=${prefix}/current/bin/aas-sentinel\n`);
      expect(text).toContain('NoNewPrivileges=yes\n');
      expect(calls()).toBe('systemctl --user daemon-reload\nsystemctl --user enable aas-sentinel.service\nsystemctl --user restart aas-sentinel.service\n');
      const verify = spawnSync('systemd-analyze', ['--user', 'verify', unit], { encoding: 'utf8', env });
      if (verify.error === undefined) expect(verify.stderr.split('\n').filter((l) => l.includes(unit) && !l.includes('Command') && !l.includes('executable')), verify.stderr).toEqual([]);
    }

    // Installing only a Laya bundle restarts it, so it opens the bundle.
    const withLaya = small('1.1.0', { laya: true });
    writeFileSync(log, '');
    const laya = installer_(withLaya.out, [join(withLaya.out, 'SHA256SUMS'), join(withLaya.out, 'SHA256SUMS.sig'), '--laya', withLaya.bundle], env);
    expect(laya.out).toContain('aas: the Sentinel was restarted to open it.');
    expect(calls()).toBe(process.platform === 'darwin' ? `launchctl kickstart -k gui/${uid}/org.openthoughtproject.aas.sentinel\n` : 'systemctl --user restart aas-sentinel.service\n');

    // A second install folder may not take the login service over, and uninstalling it leaves the service alone.
    const elsewhere = join(home, 'other-aas');
    const taken = install(s.out, s.archive, ['--service', '--prefix', elsewhere], env);
    expect([taken.status, taken.err]).toEqual([1, `aas install: the login service runs AAS from another folder (${file}); uninstall it there first\n`]);
    expect(install(s.out, s.archive, ['--prefix', elsewhere], env).status).toBe(0);
    writeFileSync(log, '');
    expect(installer_(s.out, ['--uninstall', '--prefix', elsewhere], env).status).toBe(0);
    expect([existsSync(file), calls()]).toEqual([true, '']);

    // An upgrade restarts it; uninstalling stops it and removes its file.
    const next = small('1.2.0');
    writeFileSync(log, '');
    expect(install(next.out, next.archive, ['--service'], env).status).toBe(0);
    expect(calls()).toContain(process.platform === 'darwin' ? 'launchctl bootstrap' : 'systemctl --user restart aas-sentinel.service');
    writeFileSync(log, '');
    expect(installer_(next.out, ['--uninstall'], env).status).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(calls()).toBe(process.platform === 'darwin' ? `launchctl bootout gui/${uid}/org.openthoughtproject.aas.sentinel\n` : 'systemctl --user disable --now aas-sentinel.service\nsystemctl --user daemon-reload\n');
  });
});

describe("the builder's parts", () => {
  it('puts long paths in the ustar prefix field, and refuses paths it cannot hold', () => {
    const long = `a/${'b'.repeat(60)}/${'c'.repeat(60)}/file.txt`;
    const out = fresh('tar');
    writeFileSync(join(out, 'x.tar'), tar([{ path: long, data: Buffer.from('hi'), mode: 0o644 }]));
    expect(spawnSync('tar', ['-xf', join(out, 'x.tar'), '-C', out]).status).toBe(0);
    expect(readFileSync(join(out, long), 'utf8')).toBe('hi');
    const one = (p: string) => () => tar([{ path: p, data: Buffer.alloc(0), mode: 0o644 }]);
    expect(one('x'.repeat(101))).toThrow(/too long/);
    expect(one(`${'x'.repeat(156)}/y`)).toThrow(/too long/);
    expect(one('../x')).toThrow(/Not a path a release can hold/);
    expect(one('/x')).toThrow(/Not a path a release can hold/);
    expect(one('with space')).toThrow(/Not a path a release can hold/);
  });

  it('takes plain files only, without declarations or maps, keeping whether each runs', () => {
    const d = fresh('files');
    mkdirSync(join(d, 'sub'));
    for (const f of ['a.js', 'a.d.ts', 'a.js.map', 'sub/b.js']) writeFileSync(join(d, f), f);
    chmodSync(join(d, 'sub', 'b.js'), 0o755);
    expect(filesUnder(d, 'p').map((e) => [e.path, e.mode])).toEqual([['p/a.js', 0o644], ['p/sub/b.js', 0o755]]);
    symlinkSync(join(d, 'a.js'), join(d, 'link'));
    expect(() => filesUnder(d, 'p')).toThrow(/plain files only/);
  });

  it('pins the installer to an Ed25519 release key', () => {
    const pub = readFileSync(`${key}.pub`, 'utf8');
    const text = installer(pub);
    expect(text).toContain(`ANCHOR='${pub.split(' ').slice(0, 2).join(' ')}'`);
    expect(text).not.toContain('@ANCHOR@');
    expect(installer('sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29t me')).toContain("ANCHOR='sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29t'");
    expect(() => installer('ssh-rsa AAAAB3NzaC1yc2E me')).toThrow(/Ed25519/);
    expect(() => installer("ssh-ed25519 AAAA'; rm -rf / #")).toThrow(/Ed25519/);
  });

  it('lists what the two programs need, and refuses an unlisted dependency, two copies of one, or a missing one', () => {
    const names = [...shipped().keys()];
    for (const n of ['@aas/cli', '@aas/service', '@aas/core', '@aas/decisions', 'yaml', 'onnxruntime-node', 'onnxruntime-common', '@huggingface/tokenizers']) expect(names).toContain(n);
    for (const n of names) expect(n.startsWith('@aas/') || Object.hasOwn(SHIP, n), n).toBe(true);
    for (const n of Object.keys(SKIP)) expect(names).not.toContain(n);

    const pkg = (name: string, deps: readonly string[] = []) => JSON.stringify({ name, dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])) });
    const workspace = (files: Record<string, string>, links: Record<string, string> = {}) => {
      const root = fresh('ws');
      for (const [f, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, f)), { recursive: true });
        writeFileSync(join(root, f), text);
      }
      for (const [l, target] of Object.entries(links)) {
        mkdirSync(dirname(join(root, l)), { recursive: true });
        symlinkSync(join(root, target), join(root, l));
      }
      return root;
    };
    expect(() => shipped(workspace({
      'packages/cli/package.json': pkg('@aas/cli', ['adm-zip', 'left-pad']),
      'packages/cli/node_modules/left-pad/package.json': pkg('left-pad'),
      'packages/service/package.json': pkg('@aas/service'),
    }))).toThrow('left-pad is a production dependency in neither SHIP nor SKIP.');
    expect(() => shipped(workspace({
      'packages/cli/package.json': pkg('@aas/cli', ['yaml']),
      'packages/cli/node_modules/yaml/package.json': pkg('yaml'),
      'packages/service/package.json': pkg('@aas/service', ['yaml']),
      'packages/service/node_modules/yaml/package.json': pkg('yaml'),
    }))).toThrow(/^Two copies of yaml would ship/);
    expect(() => shipped(workspace({
      'packages/cli/package.json': pkg('@aas/cli', ['yaml']),
      'packages/service/package.json': pkg('@aas/service'),
    }))).toThrow('yaml is not installed; run pnpm install.');

    const out = fresh('o');
    expect(() => build({ version: '1.0.0', out, key, helper, trust: 'development', root: workspace({ 'packages/core/dist/version.js': 'export {};\n' }) })).toThrow('AAS says it is undefined');
    expect(() => build({ version: '1.0.0', out, key, helper, trust: 'development', root: workspace({
      'packages/cli/package.json': pkg('@aas/cli', ['@aas/store']),
      'packages/cli/dist/bin.js': '',
      'packages/core/dist/version.js': "export const AAS_VERSION = '1.0.0';\n",
      'packages/store/package.json': pkg('@aas/store'),
      'packages/service/package.json': pkg('@aas/service'),
      'packages/service/dist/index.js': '',
    }, { 'packages/cli/node_modules/@aas/store': 'packages/store' }) })).toThrow('@aas/store has not been built; run pnpm build.');
    // A built file whose source is gone stops the build.
    expect(() => build({ version: '1.0.0', out, key, helper, trust: 'development', root: workspace({
      'packages/cli/package.json': pkg('@aas/cli'),
      'packages/cli/src/bin.ts': '',
      'packages/cli/dist/bin.js': '',
      'packages/cli/dist/old.js': '',
      'packages/core/dist/version.js': "export const AAS_VERSION = '1.0.0';\n",
      'packages/service/package.json': pkg('@aas/service'),
      'packages/service/dist/index.js': '',
    }) })).toThrow('@aas/cli has built files with no source (old.js)');
  });

  it('ships release trust, which never trusts the development root, and development trust only when told to', () => {
    const built = readFileSync(join(import.meta.dirname, '../../packages/core/dist/crypto/trust.js'), 'utf8');
    expect(releaseTrust(built, 'development')).toBe(built);
    // With no release root keys, a release trusts no release key set at all; never the development root.
    expect(releaseTrust(built, 'release')).toContain("export const BUILD = 'release';");
    const withKeys = built.replace('export const RELEASE_ROOT_KEYS = [];', "export const RELEASE_ROOT_KEYS = ['ssh-ed25519 AAAA root'];");
    expect(releaseTrust(withKeys, 'release')).toContain("export const BUILD = 'release';");
    expect(() => releaseTrust('export const BUILD = "x";', 'release')).toThrow('no longer sets BUILD');
    // Two settings of BUILD: switching one leaves development trust, so it is refused.
    const twice = `${withKeys}\nexport const BUILD = 'development';\n`;
    expect(() => releaseTrust(twice, 'release')).toThrow('did not take');
    // A release is signed with the release passkey: one asked for with an SSH key is refused.
    expect(() => build({ version: VERSION, out: fresh('no-keys'), key, helper })).toThrow('signed with the release passkey');
    const quiet = { stdout: { write: () => true }, stderr: { write: () => true } };
    expect(main([VERSION, fresh('no-keys-cli'), '--key', key, '--helper', helper], quiet, NODE_VERSION)).toBe(1);
  });

  it('carries every shipped component\'s licence, and refuses one it may not ship or cannot find the text of', () => {
    const text = notices();
    for (const name of ['@huggingface/tokenizers', 'onnxruntime-common', 'onnxruntime-node', 'yaml', 'libc', 'Node.js']) expect(text).toContain(`## ${name} `);
    expect(text).toContain('Copyright (c) Microsoft Corporation');
    expect(text).toContain('ThirdPartyNotices.txt');
    // ONNX Runtime's own notices for its bundled components follow, for exactly the pinned version.
    expect(text).toContain('## Components bundled in onnxruntime-node 1.30.0');
    expect(text).toContain('THIRD PARTY SOFTWARE NOTICES AND INFORMATION');
    expect(text).toContain('## Laya weights');
    const pkg = (name: string, licence: string, deps: readonly string[] = []) => JSON.stringify({ name, version: '1.0.0', license: licence, dependencies: Object.fromEntries(deps.map((d) => [d, '1.0.0'])) });
    const tree = (files: Record<string, string>) => {
      const root = fresh('nt');
      for (const [f, body] of Object.entries(files)) {
        mkdirSync(dirname(join(root, f)), { recursive: true });
        writeFileSync(join(root, f), body);
      }
      return root;
    };
    const base = {
      'packages/cli/package.json': pkg('@aas/cli', 'Apache-2.0', ['yaml']),
      'packages/service/package.json': pkg('@aas/service', 'Apache-2.0'),
      'Cargo.lock': 'version = 4\n\n[[package]]\nname = "sandbox-helper"\nversion = "0.0.0"\n',
    };
    const runtime = join(tree({ 'node/LICENSE': 'Node.js is licensed', 'node/bin/node': '' }), 'node', 'bin', 'node');
    const cargoHome = fresh('cargo');
    expect(() => notices({ root: tree({ ...base, 'packages/cli/node_modules/yaml/package.json': pkg('yaml', 'GPL-3.0') }), runtime, cargoHome })).toThrow('yaml 1.0.0 is licensed GPL-3.0, which a release may not ship.');
    expect(() => notices({ root: tree({ ...base, 'packages/cli/node_modules/yaml/package.json': pkg('yaml', 'ISC') }), runtime, cargoHome })).toThrow(/yaml 1\.0\.0 has no licence text/);
    const ok = { ...base, 'packages/cli/node_modules/yaml/package.json': pkg('yaml', 'ISC'), 'packages/cli/node_modules/yaml/LICENSE': 'ISC text' };
    expect(notices({ root: tree(ok), runtime, cargoHome })).toContain('Node.js is licensed');
    // A package whose bundled notices are kept here stops the release when its version has none.
    const onnx = { ...ok, 'packages/cli/package.json': pkg('@aas/cli', 'Apache-2.0', ['yaml', 'onnxruntime-node']), 'packages/cli/node_modules/onnxruntime-node/package.json': pkg('onnxruntime-node', 'MIT'), 'packages/cli/node_modules/onnxruntime-node/LICENSE': 'MIT text' };
    expect(() => notices({ root: tree(onnx), runtime, cargoHome })).toThrow('onnxruntime-node 1.0.0 has no bundled notices');
    expect(notices({ root: tree({ ...onnx, 'docs/notices/onnxruntime-1.0.0-ThirdPartyNotices.txt': 'bundled text\n' }), runtime, cargoHome })).toContain('## Components bundled in onnxruntime-node 1.0.0\n\nbundled text');
    const crate = { ...ok, 'Cargo.lock': `${base['Cargo.lock']}\n[[package]]\nname = "libc"\nversion = "0.2.1"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n` };
    expect(() => notices({ root: tree(crate), runtime, cargoHome })).toThrow('The source of libc 0.2.1 is not in');
    mkdirSync(join(cargoHome, 'registry', 'src', 'index', 'libc-0.2.1'), { recursive: true });
    writeFileSync(join(cargoHome, 'registry', 'src', 'index', 'libc-0.2.1', 'Cargo.toml'), 'license = "MIT/Apache-2.0"\n');
    expect(() => notices({ root: tree(crate), runtime, cargoHome })).toThrow(/libc 0\.2\.1 has no licence text/);
    writeFileSync(join(cargoHome, 'registry', 'src', 'index', 'libc-0.2.1', 'LICENSE-MIT'), 'MIT text');
    expect(notices({ root: tree(crate), runtime, cargoHome })).toContain('## libc 0.2.1\n\nLicence: MIT OR Apache-2.0');
    expect(() => notices({ root: tree(ok), runtime: join(tree({ 'bin/node': '' }), 'bin', 'node'), cargoHome })).toThrow(/Node\.js v[\d.]+ has no licence text/);
  });

  it('ships the console as its built page alone, and carries the licence of everything compiled into it', () => {
    // The real tree: the console ships, its libraries do not, and each is in the notices and the SBOM.
    expect(shipped().has('@aas/console')).toBe(true);
    for (const n of ['react', 'react-dom', 'radix-ui', 'lucide-react', '@tanstack/react-query']) expect(shipped().has(n), n).toBe(false);
    const inside = bundled();
    for (const n of ['react', 'react-dom', 'radix-ui', 'tailwindcss', 'tw-animate-css', '@fontsource-variable/geist']) expect(inside.has(n), n).toBe(true);
    const text = notices();
    for (const n of ['react', 'radix-ui', 'tailwindcss', '@fontsource-variable/geist', 'react-remove-scroll-bar']) expect(text).toContain(`## ${n} `);
    expect(text).toContain('Licence: OFL-1.1');
    expect(text).toContain('never sold by itself');
    const bom = JSON.parse(sbom({ version: VERSION, runtime: process.execPath, helper })) as { components: { name: string; properties?: { name: string; value: string }[] }[] };
    expect(bom.components.find((c) => c.name === 'react')?.properties).toEqual([{ name: 'aas:bundled-in', value: '@aas/console' }]);

    // A made-up tree: a bundle's libraries need licence texts and lockfile hashes like anything shipped.
    const files = (f: Record<string, string>) => {
      const root = fresh('bundle');
      for (const [p, body] of Object.entries(f)) {
        mkdirSync(dirname(join(root, p)), { recursive: true });
        writeFileSync(join(root, p), body);
      }
      symlinkSync(join(root, 'packages', 'console'), join(root, 'packages', 'service', 'node_modules', '@aas', 'console'));
      return root;
    };
    const tree = {
      'packages/cli/package.json': JSON.stringify({ name: '@aas/cli', version: '1.0.0', license: 'Apache-2.0' }),
      'packages/service/package.json': JSON.stringify({ name: '@aas/service', version: '1.0.0', license: 'Apache-2.0', dependencies: { '@aas/console': 'workspace:*' } }),
      'packages/service/node_modules/@aas/.keep': '',
      'packages/console/package.json': JSON.stringify({ name: '@aas/console', version: '1.0.0', license: 'Apache-2.0', aas: { bundle: true, css: ['styler'] }, dependencies: { lib: '1.0.0' } }),
      'packages/console/node_modules/lib/package.json': JSON.stringify({ name: 'lib', version: '1.0.0', license: 'MIT', dependencies: { inner: '1.0.0' } }),
      'packages/console/node_modules/lib/LICENSE': 'lib licence',
      'packages/console/node_modules/inner/package.json': JSON.stringify({ name: 'inner', version: '2.0.0', license: 'ISC' }),
      'packages/console/node_modules/inner/LICENSE': 'inner licence',
      'packages/console/node_modules/styler/package.json': JSON.stringify({ name: 'styler', version: '3.0.0', license: 'MIT' }),
      'packages/console/node_modules/styler/LICENSE': 'styler licence',
      'Cargo.lock': 'version = 4\n',
    };
    const root = files(tree);
    expect([...shipped(root).keys()].sort()).toEqual(['@aas/cli', '@aas/console', '@aas/service']);
    expect([...bundled(root).keys()].sort()).toEqual(['inner', 'lib', 'styler']);
    const said = notices({ root, runtime: process.execPath, cargoHome: fresh('cargo') });
    for (const t of ['## lib 1.0.0', '## inner 2.0.0', '## styler 3.0.0', 'inner licence']) expect(said).toContain(t);
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'packages:\n');
    expect(() => sbom({ version: '1.0.0', root, runtime: process.execPath, helper, cargoHome: fresh('cargo') })).toThrow('inner 2.0.0 has no integrity hash in pnpm-lock.yaml.');
    const hash = (n: string, v: string) => `  ${n}@${v}:\n    resolution: {integrity: sha512-${Buffer.from(n).toString('base64')}}\n`;
    writeFileSync(join(root, 'pnpm-lock.yaml'), `packages:\n\n${hash('inner', '2.0.0')}\n${hash('lib', '1.0.0')}\n${hash('styler', '3.0.0')}`);
    const made = JSON.parse(sbom({ version: '1.0.0', root, runtime: process.execPath, helper, cargoHome: fresh('cargo') })) as { components: { name: string }[] };
    expect(made.components.map((c) => c.name)).toEqual(expect.arrayContaining(['inner', 'lib', 'styler']));
  });
});

describe('a release signed with the release passkey', () => {
  it('installs only with the passkey\'s own assertion over its checksum list, from the signing page, with the user verified', async () => {
    const { ORIGIN, RP_ID, anchorOf, challengeFor, credentialFrom, signatureFrom } = await import('../../scripts/release-passkey.mjs');
    const pk = softwareAuthenticator(ORIGIN, RP_ID);
    const made = pk.create(Buffer.alloc(32, 9));
    const cred = credentialFrom({ attestationObject: made.attestationObject.toString('base64url'), clientDataJSON: made.clientDataJSON.toString('base64url') }, Buffer.alloc(32, 9));
    const keyBase = join(dir, 'release-passkey');
    writeFileSync(`${keyBase}.anchor`, `${anchorOf(cred)}\n`);
    const r = small(VERSION, { key: keyBase });
    // Built, but not signed until the passkey signs it.
    expect(existsSync(join(r.out, 'SHA256SUMS.sig'))).toBe(false);
    expect(readFileSync(join(r.out, 'install.sh'), 'utf8')).toContain(anchorOf(cred));
    const sums = readFileSync(join(r.out, 'SHA256SUMS'));
    const encode = (a: { credentialId: string; authenticatorData: Buffer; clientDataJSON: Buffer; signature: Buffer }) => ({ credentialId: a.credentialId, authenticatorData: a.authenticatorData.toString('base64url'), clientDataJSON: a.clientDataJSON.toString('base64url'), signature: a.signature.toString('base64url') });
    const raw = (a: { authenticatorData: Buffer; clientDataJSON: Buffer; signature: Buffer }) => `aas-passkey-signature 1\nauthenticatorData ${a.authenticatorData.toString('base64')}\nclientDataJSON ${a.clientDataJSON.toString('base64')}\nsignature ${a.signature.toString('base64')}\n`;
    const prefix = () => ['--prefix', join(fresh('pp'), 'aas')];
    // The signer checks the assertion before it writes it; then the installer checks it again, alone.
    expect(() => signatureFrom(cred, encode(pk.get(challengeFor(sums), { flags: 0x01 })), sums)).toThrow('not verified');
    writeFileSync(join(r.out, 'SHA256SUMS.sig'), signatureFrom(cred, encode(pk.get(challengeFor(sums))), sums));
    const ok = install(r.out, r.archive, prefix());
    expect(ok.status, ok.err).toBe(0);
    expect(ok.out).toContain('signed by the AAS release passkey');
    // Each of these is refused: another list, no verified user, another page, another site, another passkey, junk.
    const refused = (sig: string, why = 'not signed by the AAS release key') => {
      writeFileSync(join(r.out, 'SHA256SUMS.sig'), sig);
      const x = install(r.out, r.archive, prefix());
      expect(x.status).toBe(1);
      expect(x.err).toContain(why);
    };
    refused(raw(pk.get(challengeFor(Buffer.from('another list')))));
    refused(raw(pk.get(challengeFor(sums), { flags: 0x01 })));
    refused(raw(pk.get(challengeFor(sums), { origin: 'http://localhost:1' })));
    refused(raw(softwareAuthenticator(ORIGIN, 'example.com').get(challengeFor(sums))));
    refused(raw(softwareAuthenticator(ORIGIN, RP_ID, 8).get(challengeFor(sums))));
    refused('not a signature\n');
    refused(raw(pk.get(challengeFor(sums))).replace('aas-passkey-signature 1', 'aas-passkey-signature 2'));
  });
});

describe('the release passkey\'s pages', () => {
  it('makes the passkey and signs a release on a page on this machine alone, checking each result', async () => {
    const { ORIGIN, RP_ID, main, serve } = await import('../../scripts/release-passkey.mjs');
    const pk = softwareAuthenticator(ORIGIN, RP_ID, 11);
    const at = (p: string, init: RequestInit = {}) => fetch(`${ORIGIN}${p}`, init);
    const challengeOf = (html: string) => Buffer.from(/challenge: d\('([A-Za-z0-9_-]+)'\)/.exec(html)?.[1] ?? '', 'base64url');
    const post = (body: object) => at('/result', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const keyBase = join(fresh('ceremony'), 'release');
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // The ceremony: the page, a refused answer, then the passkey made.
      const making = main(['create', keyBase]);
      await new Promise((r) => setTimeout(r, 200));
      const html = await (await at('/')).text();
      expect(html).toContain('Create with Touch ID');
      expect((await at('/nothing')).status).toBe(404);
      expect((await post({ attestationObject: 'x', clientDataJSON: 'x' })).status).toBe(400);
      const made = pk.create(challengeOf(html));
      expect(await (await post({ attestationObject: made.attestationObject.toString('base64url'), clientDataJSON: made.clientDataJSON.toString('base64url') })).text()).toContain('Made. Its fingerprint is');
      expect(await making).toBe(0);
      expect(readFileSync(`${keyBase}.anchor`, 'utf8')).toMatch(/^webauthn-es256 [A-Za-z0-9+/=]+ localhost http:\/\/localhost:47100\n$/);
      await expect(main(['create', keyBase])).rejects.toThrow('nothing is overwritten');
      // A signature: over the release's checksum list, checked, then written.
      const release = fresh('to-sign');
      writeFileSync(join(release, 'SHA256SUMS'), 'abc  file\n');
      const signing = main(['sign', keyBase, release]);
      await new Promise((r) => setTimeout(r, 200));
      const page = await (await at('/')).text();
      expect(page).toContain('Sign with Touch ID');
      // What is signed is shown in full, never blind: the list's own hash and every line of it.
      expect(page).toContain('SHA-256 of the checksum list: ' + createHash('sha256').update('abc  file\n').digest('hex'));
      expect(page).toContain('abc  file');
      const a = pk.get(challengeOf(page));
      expect(await (await post({ credentialId: a.credentialId, authenticatorData: a.authenticatorData.toString('base64url'), clientDataJSON: a.clientDataJSON.toString('base64url'), signature: a.signature.toString('base64url') })).text()).toBe('Signed. SHA256SUMS.sig is written.');
      expect(await signing).toBe(0);
      expect(readFileSync(join(release, 'SHA256SUMS.sig'), 'utf8')).toMatch(/^aas-passkey-signature 1\n/);
      expect(await main(['nonsense'])).toBe(2);
      // Only to its own name: a request for another host is refused.
      const other = serve('<p>x</p>', () => 'ok', 47101);
      await new Promise((r) => setTimeout(r, 100));
      expect((await fetch('http://127.0.0.1:47101/')).status).toBe(421);
      await fetch('http://localhost:47101/result', { method: 'POST', body: '{}' });
      await other;
    } finally {
      quiet.mockRestore();
    }
  });
});

