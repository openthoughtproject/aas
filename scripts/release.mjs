// Builds an AAS release (implementation plan, Phase 8):
//   node scripts/release.mjs <version> <out folder> [--key <key>] [--helper <sandbox-helper>] [--laya <bundle folder>]
// --key names an SSH private key (a development build signs with it now), or the release passkey: a <key>.anchor
// file from scripts/release-passkey.mjs, in which case the release is signed afterwards at the signing page.
// AAS ships with its own copy of Node, pinned to NODE_VERSION, and the built packages beside it (decision log §42's
// fallback to single executables). Node's binary is shipped exactly as the Node.js project signed it.
// The release folder holds:
//   aas-<version>-<platform>-<arch>.tar.gz  VERSION, MANIFEST (a checksum of every file), bin/aas and
//       bin/aas-sentinel, runtime/node and runtime/sandbox-helper, and node_modules with the workspace packages
//       and an explicit list of third-party files (SHIP). Files are in sorted order with fixed owners and times,
//       so the same inputs give the same bytes.
//   aas-laya-round1.tar  with --laya: the offline Laya bundle, its files checked against the pinned hashes.
//   install.sh       the installer, with the release key's public half written in.
//   SHA256SUMS       checksums of the archive, the bundle and the installer.
//   SHA256SUMS.sig   the release passkey's WebAuthn assertion over SHA256SUMS (decision log §72 ruling 1), or for a
//                    development build an SSH signature, namespace aas-release.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The pinned Laya hashes, from the one file the decisions package reads them from too.
const ROUND1 = JSON.parse(readFileSync(path.join(ROOT, 'packages', 'decisions', 'round1.json'), 'utf8'));

/** The Node a release ships, and so the one it must be built with. */
export const NODE_VERSION = 'v22.23.2';

/**
 * The third-party packages a release carries, and the only files of each. A folder (ending in `/`) carries every
 * file under it except type declarations and source maps. Every production dependency must be here or in SKIP, so
 * nothing joins a release unnoticed.
 */
export const SHIP = {
  yaml: ['LICENSE', 'package.json', 'dist/'],
  'onnxruntime-node': ['package.json', 'dist/', 'bin/napi-v6/<platform>/<arch>/'],
  'onnxruntime-common': ['package.json', 'dist/'],
  '@huggingface/tokenizers': ['LICENSE', 'package.json', 'dist/'],
};

/** Production dependencies a release leaves out, with why. */
export const SKIP = {
  'adm-zip': "used only by onnxruntime-node's install script, which a release does not run",
  'global-agent': "used only by onnxruntime-node's install script, which a release does not run",
};

/** The licences a shipped component may carry: permissive, and compatible with Apache-2.0. */
export const ALLOWED_LICENCES = ['0BSD', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MIT', 'MIT OR Apache-2.0', 'Apache-2.0 OR MIT', 'OFL-1.1'];

const mit = (holder) => [
  'MIT License', '', `Copyright (c) ${holder}`, '',
  'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated',
  'documentation files (the "Software"), to deal in the Software without restriction, including without limitation the',
  'rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit',
  'persons to whom the Software is furnished to do so, subject to the following conditions:', '',
  'The above copyright notice and this permission notice shall be included in all copies or substantial portions of the',
  'Software.', '',
  'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE',
  'WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR',
  'COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR',
  'OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
].join('\n');

/** The licence text of packages that publish none in the package itself: their upstream repository's. */
export const LICENCE_TEXT = { 'onnxruntime-node': mit('Microsoft Corporation'), 'onnxruntime-common': mit('Microsoft Corporation'), 'react-remove-scroll-bar': mit('2025 Anton Korzunov <thekashey@gmail.com>') };

/** What is said beside a component's licence: what it bundles, or where the rest of its notices are. */
export const NOTES = {
  '@fontsource-variable/geist': 'A font, shipped inside the machine console\u2019s page; the SIL Open Font License lets it be bundled with software, never sold by itself.',
  '@fontsource-variable/geist-mono': 'A font, shipped inside the machine console\u2019s page; the SIL Open Font License lets it be bundled with software, never sold by itself.',
  'onnxruntime-node': 'Its native library bundles further third-party components. ONNX Runtime publishes their notices as ThirdPartyNotices.txt with each release; that file follows at the end of this document.',
};

/**
 * Notices a package's native code needs beyond its own licence, kept in docs/notices for exactly the pinned version
 * (ONNX Runtime's, taken from its official 1.30.0 package on PyPI: decision log §72). A version with none stops the
 * release, so an upgrade cannot ship without them.
 */
export const BUNDLED_NOTICES = { 'onnxruntime-node': (version) => `docs/notices/onnxruntime-${version}-ThirdPartyNotices.txt` };

/** The Laya weights, installed from the offline bundle rather than carried in the release. */
export const LAYA_NOTICE = [
  '## Laya weights (installed separately, from the offline bundle)', '',
  'Licence: Apache-2.0 (its full text is under @huggingface/tokenizers above)', '',
  'Laya is a model by Convai Innovations, released under Apache-2.0. The weights AAS installs are fine-tuned from it',
  'by the Open Thought Project and are distributed under the same licence.', '',
].join('\n');

const LICENCE_FILES = ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'LICENCE', 'LICENSE-MIT'];
// Matched whatever its case (clsx ships `license`): a macOS disk finds it either way, a Linux one only so.
const licenceFile = (dir) => {
  const here = existsSync(dir) ? readdirSync(dir) : [];
  for (const f of LICENCE_FILES) {
    const found = here.find((n) => n.toUpperCase() === f.toUpperCase());
    if (found !== undefined) return path.join(dir, found);
  }
  return undefined;
};

/**
 * The third-party notices a release carries (Phase 10): every package it ships, every crate the sandbox helper is
 * built from, and the Node runtime, each with its version, licence and licence text. A component whose licence is
 * not one of ALLOWED_LICENCES, or whose licence text cannot be found, stops the release.
 */
/** Where cargo unpacked a crate, and its licence as an SPDX expression ("MIT/Apache-2.0" is the old spelling of OR). */
function crateSource(cargoHome, name, version) {
  const src = path.join(cargoHome, 'registry', 'src');
  const dir = (existsSync(src) ? readdirSync(src) : []).map((i) => path.join(src, i, `${name}-${version}`)).find((d) => existsSync(d));
  if (dir === undefined) throw new Error(`The source of ${name} ${version} is not in ${src}; run cargo fetch.`);
  const licence = /^license = "([^"]+)"/m.exec(readFileSync(path.join(dir, 'Cargo.toml'), 'utf8'))?.[1];
  return { dir, licence: licence?.replace('/', ' OR ') };
}

/** Each npm package's integrity hash as pnpm-lock.yaml pins it, by name@version, in hex. */
function npmIntegrity(root) {
  const lock = readFileSync(path.join(root, 'pnpm-lock.yaml'), 'utf8');
  const out = new Map();
  for (const m of lock.matchAll(/^ {2}'?((?:@[^@\s'/]+\/)?[^@\s'/]+)@([^'(:\s]+)'?:\n {4}resolution: \{integrity: sha512-([A-Za-z0-9+/=]+)\}/gm)) {
    out.set(`${m[1]}@${m[2]}`, Buffer.from(m[3], 'base64').toString('hex'));
  }
  return out;
}

export function notices({ root = ROOT, runtime = process.execPath, cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), '.cargo') } = {}) {
  const parts = ['# Third-party notices', '', 'AAS ships these third-party components, each under its own licence.', ''];
  const native = [];
  const add = (name, version, licence, text, where) => {
    if (!ALLOWED_LICENCES.includes(licence)) throw new Error(`${name} ${version} is licensed ${String(licence)}, which a release may not ship.`);
    if (text === undefined) throw new Error(`${name} ${version} has no licence text in ${where}.`);
    parts.push(`## ${name} ${version}`, '', `Licence: ${licence}`, '', ...(Object.hasOwn(NOTES, name) ? [NOTES[name], ''] : []), '```', text.trimEnd(), '```', '');
  };
  for (const [name, dir] of [...shipped(root)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (inWorkspace(root, dir)) continue;
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const file = licenceFile(dir);
    add(name, pkg.version, pkg.license, file === undefined ? LICENCE_TEXT[name] : readFileSync(file, 'utf8'), dir);
    if (Object.hasOwn(BUNDLED_NOTICES, name)) {
      const where = path.join(root, BUNDLED_NOTICES[name](pkg.version));
      if (!existsSync(where)) throw new Error(`${name} ${pkg.version} has no bundled notices at ${where}.`);
      native.push(`## Components bundled in ${name} ${pkg.version}`, '', readFileSync(where, 'utf8').trimEnd(), '');
    }
  }
  // What the machine console's page was compiled from: its libraries are inside its bundle, not shipped as packages.
  const ship = shipped(root);
  for (const [name, dir] of [...bundled(root)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (ship.has(name)) continue;
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const file = licenceFile(dir);
    add(name, pkg.version, pkg.license, file === undefined ? LICENCE_TEXT[name] : readFileSync(file, 'utf8'), dir);
  }
  // The crates the helper is built from, as Cargo.lock pins them; the workspace's own have no source.
  const lock = readFileSync(path.join(root, 'Cargo.lock'), 'utf8');
  for (const block of lock.split('[[package]]').slice(1)) {
    const field = (k) => new RegExp(`^${k} = "([^"]+)"`, 'm').exec(block)?.[1];
    if (field('source') === undefined) continue;
    const [name, version] = [field('name'), field('version')];
    const { dir, licence } = crateSource(cargoHome, name, version);
    const file = licenceFile(dir);
    add(name, version, licence, file === undefined ? undefined : readFileSync(file, 'utf8'), dir);
  }
  // Node, as its official build carries its licence beside its bin folder.
  const nodeLicence = path.join(path.dirname(path.dirname(realpathSync(runtime))), 'LICENSE');
  add('Node.js', NODE_VERSION, 'MIT', existsSync(nodeLicence) ? readFileSync(nodeLicence, 'utf8') : undefined, nodeLicence);
  return `${parts.join('\n')}\n${LAYA_NOTICE}${native.length === 0 ? '' : `\n${native.join('\n')}\n`}`;
}

/**
 * A CycloneDX 1.5 bill of materials for a release (ASVS V15.1.2): AAS itself, every third-party package and crate it
 * ships, the Node runtime and the sandbox helper, each with its package URL and licence; the npm packages' SHA-512
 * and the crates' SHA-256 as their lockfiles pin them, and the SHA-256 of the runtime and the helper as shipped. Built from the same lists as THIRD-PARTY-NOTICES.md, with no time in it, so the
 * same release always gives the same bytes.
 */
export function sbom({ version, root = ROOT, runtime, helper, cargoHome = process.env.CARGO_HOME ?? path.join(homedir(), '.cargo') }) {
  const components = [];
  const integrity = npmIntegrity(root);
  for (const [name, dir] of [...shipped(root)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (inWorkspace(root, dir)) continue;
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const hash = integrity.get(`${name}@${pkg.version}`);
    if (hash === undefined) throw new Error(`${name} ${pkg.version} has no integrity hash in pnpm-lock.yaml.`);
    components.push({ type: 'library', name, version: pkg.version, purl: `pkg:npm/${name.replace('@', '%40')}@${pkg.version}`, licenses: [{ expression: pkg.license }], hashes: [{ alg: 'SHA-512', content: hash }] });
  }
  const ship = shipped(root);
  for (const [name, dir] of [...bundled(root)].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (ship.has(name)) continue;
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    const hash = integrity.get(`${name}@${pkg.version}`);
    if (hash === undefined) throw new Error(`${name} ${pkg.version} has no integrity hash in pnpm-lock.yaml.`);
    components.push({ type: 'library', name, version: pkg.version, purl: `pkg:npm/${name.replace('@', '%40')}@${pkg.version}`, licenses: [{ expression: pkg.license }], hashes: [{ alg: 'SHA-512', content: hash }], properties: [{ name: 'aas:bundled-in', value: '@aas/console' }] });
  }
  const lock = readFileSync(path.join(root, 'Cargo.lock'), 'utf8');
  for (const block of lock.split('[[package]]').slice(1)) {
    const field = (k) => new RegExp(`^${k} = "([^"]+)"`, 'm').exec(block)?.[1];
    if (field('source') === undefined) continue;
    const { licence } = crateSource(cargoHome, field('name'), field('version'));
    components.push({ type: 'library', name: field('name'), version: field('version'), purl: `pkg:cargo/${field('name')}@${field('version')}`, licenses: [{ expression: licence }], hashes: [{ alg: 'SHA-256', content: field('checksum') }] });
  }
  components.push({ type: 'platform', name: 'node', version: NODE_VERSION, purl: `pkg:generic/node@${NODE_VERSION}`, licenses: [{ expression: 'MIT' }], hashes: [{ alg: 'SHA-256', content: sha256(readFileSync(runtime)) }] });
  components.push({ type: 'application', name: 'sandbox-helper', version, hashes: [{ alg: 'SHA-256', content: sha256(readFileSync(helper)) }] });
  return `${JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', version: 1, metadata: { component: { type: 'application', name: 'aas', version } }, components }, null, 2)}\n`;
}

/**
 * What a release trusts (ASVS V13.4.2, V15.2.3). A release build ships core with BUILD = 'release', so it trusts
 * only RELEASE_ROOT_KEYS for release key sets, never the development root. The list may be empty: releases are signed
 * with the release passkey and checked by the installer (decision log §72 ruling 1), and no key set ships, so an
 * empty list trusts no key set at all. A build that ships the development root's trust must say so (`--development`).
 */
export function releaseTrust(trustJs, trust) {
  const at = "export const BUILD = 'development';";
  if (!trustJs.includes(at)) throw new Error("core's built trust.js no longer sets BUILD where the release builder expects it.");
  if (trust === 'development') return trustJs;
  const out = trustJs.replace(at, "export const BUILD = 'release';");
  if (out.split("export const BUILD = 'release';").length !== 2 || out.includes("BUILD = 'development'")) throw new Error('The release trust switch did not take.');
  return out;
}

const NOT_SHIPPED = /\.(d\.[cm]?ts|map|tsbuildinfo)$/;
const PATH_CHARS = /^[A-Za-z0-9._@+/-]+$/;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// Paths in a release are unique, so no two compare equal.
const byPath = (a, b) => (a.path < b.path ? -1 : 1);

/** The ustar header of one regular file: owner 0, time 0, so the same file always gives the same bytes. */
function header(file, size, mode) {
  if (!PATH_CHARS.test(file) || file.startsWith('/') || file.split('/').includes('..')) throw new Error(`Not a path a release can hold: ${file}`);
  let name = file;
  let prefix = '';
  if (file.length > 100) {
    const cut = [...file.matchAll(/\//g)].map((m) => m.index).find((i) => i <= 155 && file.length - i - 1 <= 100);
    if (cut === undefined) throw new Error(`A path is too long for the archive: ${file}`);
    prefix = file.slice(0, cut);
    name = file.slice(cut + 1);
  }
  const h = Buffer.alloc(512);
  h.write(name, 0);
  h.write(mode.toString(8).padStart(7, '0'), 100);
  h.write('0000000', 108);
  h.write('0000000', 116);
  h.write(size.toString(8).padStart(11, '0'), 124);
  h.write('00000000000', 136);
  h.write('        ', 148);
  h.write('0', 156);
  h.write('ustar', 257);
  h.write('00', 263);
  h.write(prefix, 345);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}

/** A ustar archive of regular files, in the order given. */
export function tar(entries) {
  const blocks = [];
  for (const { path: file, data, mode } of entries) blocks.push(header(file, data.length, mode), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/** Every regular file under `dir` except declarations and maps, as entries under `prefix`. Links are refused. */
export function filesUnder(dir, prefix) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) {
        if (!NOT_SHIPPED.test(name)) out.push({ path: `${prefix}/${path.relative(dir, p).split(path.sep).join('/')}`, data: readFileSync(p), mode: (st.mode & 0o111) !== 0 ? 0o755 : 0o644 });
      } else throw new Error(`A release holds plain files only: ${p}`);
    }
  };
  walk(dir);
  return out;
}

function findPackage(from, name) {
  for (let d = from; ; d = path.dirname(d)) {
    const p = path.join(d, 'node_modules', name);
    if (existsSync(path.join(p, 'package.json'))) return realpathSync(p);
    if (path.dirname(d) === d) throw new Error(`${name} is not installed; run pnpm install.`);
  }
}

/** Whether a package folder is one of the workspace's own: directly under packages/, not inside one. */
const inWorkspace = (root, dir) => path.dirname(dir) === path.join(realpathSync(root), 'packages');

/** The packages the two programs need, by name, with the folder each comes from. */
export function shipped(root = ROOT) {
  const found = new Map();
  const visit = (name, dir) => {
    const seen = found.get(name);
    if (seen !== undefined) {
      if (seen !== dir) throw new Error(`Two copies of ${name} would ship: ${seen} and ${dir}.`);
      return;
    }
    if (!inWorkspace(root, dir) && !Object.hasOwn(SHIP, name)) throw new Error(`${name} is a production dependency in neither SHIP nor SKIP.`);
    found.set(name, dir);
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    // A bundle (the console's page) ships its built files alone: its libraries are compiled into them (bundled()).
    if (isBundle(root, dir)) return;
    for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) if (!Object.hasOwn(SKIP, dep)) visit(dep, findPackage(dir, dep));
  };
  for (const program of ['cli', 'service']) visit(`@aas/${program}`, realpathSync(path.join(root, 'packages', program)));
  return found;
}

/** Whether a workspace package is a bundle: built into files that carry their libraries inside (`"aas": { "bundle": true }`). */
function isBundle(root, dir) {
  if (!inWorkspace(root, dir)) return false;
  return JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).aas?.bundle === true;
}

/**
 * The packages compiled into the shipped bundles, by name, with their folders: each bundle's production dependencies
 * and theirs, and the build tools whose CSS it says it carries (`"aas": { "css": [...] }`). They ship inside the
 * bundle, so they are in the notices and the SBOM though no package of theirs is in the archive.
 */
export function bundled(root = ROOT) {
  const found = new Map();
  const visit = (name, dir) => {
    if (found.has(name)) return;
    found.set(name, dir);
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const dep of Object.keys(pkg.dependencies ?? {}).sort()) visit(dep, findPackage(dir, dep));
  };
  for (const [, dir] of shipped(root)) {
    if (!isBundle(root, dir)) continue;
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const dep of [...Object.keys(pkg.dependencies ?? {}), ...(pkg.aas.css ?? [])].sort()) visit(dep, findPackage(dir, dep));
  }
  return found;
}

/** Each built .js under `dist` with no .ts beside it in `src`, by relative path. */
export function stray(dist, src) {
  const out = [];
  const walk = (rel) => {
    for (const e of readdirSync(path.join(dist, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const r = path.join(rel, e.name);
      if (e.isDirectory()) walk(r);
      else if (r.endsWith('.js') && !existsSync(path.join(src, `${r.slice(0, -3)}.ts`))) out.push(r);
    }
  };
  walk('');
  return out;
}

function packageEntries(name, dir, isWorkspace, platform, arch) {
  if (isWorkspace && !existsSync(path.join(dir, 'dist'))) throw new Error(`${name} has not been built; run pnpm build.`);
  // A build left from a source file since moved or removed would ship code nobody reviews: refused. A bundle's build
  // is one set of files made from all its sources at once, so it has no file-for-file match to check.
  const bundle = isWorkspace && JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).aas?.bundle === true;
  if (isWorkspace && !bundle && existsSync(path.join(dir, 'src'))) {
    const stale = stray(path.join(dir, 'dist'), path.join(dir, 'src'));
    if (stale.length > 0) throw new Error(`${name} has built files with no source (${stale.join(', ')}): remove them, or clean and rebuild.`);
  }
  // A workspace package ships its package.json, its build and the data files it lists (decisions' round1.json).
  const listed = isWorkspace ? (JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).files ?? []).filter((f) => f !== 'dist') : [];
  const keep = isWorkspace ? ['package.json', 'dist/', ...listed] : SHIP[name].map((k) => k.replace('<platform>', platform).replace('<arch>', arch));
  const out = [];
  for (const k of keep) {
    const p = path.join(dir, k);
    if (k.endsWith('/')) out.push(...filesUnder(p, `node_modules/${name}/${k.slice(0, -1)}`));
    else out.push({ path: `node_modules/${name}/${k}`, data: readFileSync(p), mode: 0o644 });
  }
  return out;
}

/**
 * A launcher. It follows links to itself, so it can be linked from anywhere on the PATH, and clears NODE_OPTIONS and
 * NODE_PATH, so nothing in the environment can load code into AAS through the runtime.
 */
export function launcher(entry) {
  return Buffer.from([
    '#!/bin/sh',
    'self=$0',
    'while [ -L "$self" ]; do t=$(readlink "$self"); case $t in /*) self=$t ;; *) self=$(dirname "$self")/$t ;; esac; done',
    'here=$(cd "$(dirname "$self")/.." && pwd)',
    'unset NODE_OPTIONS NODE_PATH',
    `exec "$here/runtime/node" --disable-warning=ExperimentalWarning "$here/${entry}" "$@"`,
    '',
  ].join('\n'));
}

/** Signs `text` with an SSH key, namespace aas-release, and returns the signature. */
export function sign(text, key) {
  const dir = mkdtempSync(path.join(tmpdir(), 'aas-sign-'));
  try {
    writeFileSync(path.join(dir, 'SHA256SUMS'), text);
    // Without an agent: the key is read from its file, and a forwarded agent that drops the connection would kill
    // ssh-keygen with SIGPIPE.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'SSH_AUTH_SOCK'));
    execFileSync('ssh-keygen', ['-Y', 'sign', '-n', 'aas-release', '-f', key, path.join(dir, 'SHA256SUMS')], { stdio: 'ignore', env });
    return readFileSync(path.join(dir, 'SHA256SUMS.sig'), 'utf8');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The installer with the release key written in: the release passkey's anchor (`webauthn-es256 <SPKI, base64> <rp
 * id> <origin>`, from scripts/release-passkey.mjs), or for a development build an Ed25519 SSH key, plain or on a
 * security key.
 */
export function installer(publicKey, root = ROOT) {
  const passkey = /^webauthn-es256 [A-Za-z0-9+/]+={0,2} [a-z0-9.-]{1,253} http:\/\/localhost:[0-9]{2,5}$/.test(publicKey.trim());
  const anchor = passkey ? publicKey.trim() : publicKey.trim().split(/\s+/).slice(0, 2).join(' ');
  if (!passkey && !/^(ssh-ed25519|sk-ssh-ed25519@openssh\.com) [A-Za-z0-9+/]+={0,2}$/.test(anchor)) throw new Error('The release key must be the release passkey\'s anchor, or an Ed25519 SSH public key.');
  return readFileSync(path.join(root, 'packaging', 'install.sh.in'), 'utf8').replace('@ANCHOR@', () => anchor).replace('@RELEASE_URL@', () => RELEASE_URL);
}

/** Where `curl … | sh` downloads a release from: the latest release of the public repository. */
export const RELEASE_URL = 'https://github.com/openthoughtproject/aas/releases/latest/download';

/**
 * Writes an archive, the installer, the checksum list and its signature into `out`. `extra` names files already in
 * `out` (the Laya bundle) with their checksums. Returns the checksum list.
 */
export function writeRelease(out, file, archive, key, root = ROOT, extra = []) {
  mkdirSync(out, { recursive: true });
  // A passkey (its anchor in `<key>.anchor`) signs afterwards, with you at the signing page; an SSH key signs now.
  const passkey = existsSync(`${key}.anchor`);
  const install = Buffer.from(installer(readFileSync(passkey ? `${key}.anchor` : `${key}.pub`, 'utf8'), root));
  writeFileSync(path.join(out, file), archive);
  writeFileSync(path.join(out, 'install.sh'), install);
  chmodSync(path.join(out, 'install.sh'), 0o755);
  const lines = [{ name: file, sha256: sha256(archive) }, ...extra, { name: 'install.sh', sha256: sha256(install) }];
  const sums = lines.sort((a, b) => (a.name < b.name ? -1 : 1)).map((l) => `${l.sha256}  ${l.name}\n`).join('');
  writeFileSync(path.join(out, 'SHA256SUMS'), sums);
  if (!passkey) writeFileSync(path.join(out, 'SHA256SUMS.sig'), sign(sums, key));
  return sums;
}

/** The Laya bundle's files, in the order the offline bundle holds them. */
export const LAYA_FILES = ['laya.onnx', 'laya.onnx.data', 'laya_config.json', 'tokenizer/tokenizer.json', 'tokenizer/tokenizer_config.json'];
export const LAYA_BUNDLE = 'aas-laya-round1.tar';

/**
 * Writes the offline Laya bundle to `file`: a plain tar (the weights do not compress) of LAYA_FILES from `dir`,
 * streamed, so the 1.7 GB of weights are never held in memory. Each file must match its pinned hash, or nothing is
 * left behind. Returns the bundle's SHA-256.
 */
export function writeBundle(dir, file, hashes = ROUND1) {
  const out = openSync(file, 'w', 0o644);
  const whole = createHash('sha256');
  const put = (b) => {
    writeSync(out, b);
    whole.update(b);
  };
  try {
    const chunk = Buffer.alloc(1 << 20);
    for (const f of LAYA_FILES) {
      const p = path.join(dir, f);
      const size = statSync(p).size;
      put(header(f, size, 0o644));
      const one = createHash('sha256');
      const fd = openSync(p, 'r');
      try {
        for (let n = readSync(fd, chunk); n > 0; n = readSync(fd, chunk)) {
          put(chunk.subarray(0, n));
          one.update(chunk.subarray(0, n));
        }
      } finally {
        closeSync(fd);
      }
      if (one.digest('hex') !== hashes[f]) throw new Error(`The Laya bundle's ${f} does not match its pinned hash.`);
      put(Buffer.alloc((512 - (size % 512)) % 512));
    }
    put(Buffer.alloc(1024));
  } catch (e) {
    closeSync(out);
    rmSync(file, { force: true });
    throw e;
  }
  closeSync(out);
  return whole.digest('hex');
}

/** Builds a release of `version` into `out`, with the offline Laya bundle from `laya` if given. */
export function build({ version, out, key, helper, laya, layaHashes = ROUND1, runtime = process.execPath, platform = process.platform, arch = process.arch, root = ROOT, trust = 'release' }) {
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version)) throw new Error('A release version is three numbers of at most three digits: a.b.c.');
  const built = readFileSync(path.join(root, 'packages', 'core', 'dist', 'version.js'), 'utf8').match(/AAS_VERSION = '([^']+)'/)?.[1];
  if (built !== version) throw new Error(`AAS says it is ${String(built)}: set packages/core/src/version.ts to ${version} and rebuild.`);
  // A release is signed with the release passkey (decision log §72 ruling 1); an SSH key signs only development builds.
  if (trust === 'release' && !existsSync(`${key}.anchor`)) throw new Error('A release is signed with the release passkey (--key packaging/release-passkey); an SSH key signs only a development build: pass --development.');
  const entries = [
    { path: 'VERSION', data: Buffer.from(`${version}\n`), mode: 0o644 },
    { path: 'bin/aas', data: launcher('node_modules/@aas/cli/dist/bin.js'), mode: 0o755 },
    { path: 'bin/aas-sentinel', data: launcher('node_modules/@aas/service/dist/bin.js'), mode: 0o755 },
    { path: 'bin/aas-agent-host', data: launcher('node_modules/@aas/service/dist/agent-host-bin.js'), mode: 0o755 },
    { path: 'runtime/node', data: readFileSync(runtime), mode: 0o755 },
    { path: 'runtime/sandbox-helper', data: readFileSync(helper), mode: 0o755 },
  ];
  for (const [name, dir] of shipped(root)) entries.push(...packageEntries(name, dir, inWorkspace(root, dir), platform, arch));
  // Exactly one trust.js, and it must be found: a release that could not be switched to release trust is no release.
  const trustFiles = entries.filter((e) => e.path.endsWith('/crypto/trust.js'));
  if (trustFiles.length !== 1 || trustFiles[0]?.path !== 'node_modules/@aas/core/dist/crypto/trust.js') throw new Error(`A release carries exactly one core trust.js; this one has ${String(trustFiles.length)}.`);
  trustFiles[0].data = Buffer.from(releaseTrust(trustFiles[0].data.toString('utf8'), trust));
  // AAS's own licence and notice (Apache-2.0, sections 4(a) and 4(d)), then everything it ships from others.
  for (const f of ['LICENSE', 'NOTICE']) entries.push({ path: f, data: readFileSync(path.join(root, f)), mode: 0o644 });
  entries.push({ path: 'THIRD-PARTY-NOTICES.md', data: Buffer.from(notices({ root, runtime })), mode: 0o644 });
  entries.push({ path: 'SBOM.cdx.json', data: Buffer.from(sbom({ version, root, runtime, helper })), mode: 0o644 });
  entries.sort(byPath);
  entries.push({ path: 'MANIFEST', data: Buffer.from(entries.map((e) => `${sha256(e.data)}  ${e.path}\n`).join('')), mode: 0o644 });
  entries.sort(byPath);
  const file = `aas-${version}-${platform}-${arch}.tar.gz`;
  mkdirSync(out, { recursive: true });
  const extra = laya === undefined ? [] : [{ name: LAYA_BUNDLE, sha256: writeBundle(laya, path.join(out, LAYA_BUNDLE), layaHashes) }];
  const sums = writeRelease(out, file, gzipSync(tar(entries)), key, root, extra);
  return { file, sums, entries: entries.map((e) => e.path) };
}

export function main(argv, io, nodeVersion = process.version) {
  try {
    const option = (name, fallback) => {
      const i = argv.indexOf(`--${name}`);
      return i >= 0 ? argv[i + 1] ?? '' : fallback;
    };
    const words = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
    if (words.length !== 2) throw new Error('usage: release.mjs <version> <out folder> [--key <ssh private key>] [--helper <sandbox-helper>] [--laya <bundle folder>] [--development]');
    if (nodeVersion !== NODE_VERSION) throw new Error(`A release ships Node ${NODE_VERSION} and is built with it; this is ${nodeVersion}.`);
    const helper = option('helper', path.join(ROOT, 'target', 'release', 'sandbox-helper'));
    const key = option('key', path.join(homedir(), '.config', 'aas-dev', 'root_ed25519'));
    const laya = option('laya', undefined);
    const trust = argv.includes('--development') ? 'development' : 'release';
    io.stdout.write(build({ version: words[0], out: path.resolve(words[1]), key, helper, trust, ...(laya === undefined ? {} : { laya }) }).sums);
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), process);
}
