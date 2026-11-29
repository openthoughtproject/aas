import { lstatSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Assertion, KeyCustody, Timestamp } from '@aas/core';
import { AasFailure, endorsementChallenge, parseSshPublicKey, verifyAssertion, verifySshSignature } from '@aas/core';
import { audited, passkey, readPlainFile } from '@aas/store';
import { ENDORSEMENT_NAMESPACE } from './install.js';
import type { Library, LibraryBody } from './model.js';
import { checkLibrary, endorsementText, integrityHolds, isPasskeyKey, libraryJson, passkeyEndorsement, passkeyEndorsementHolds, signLibrary } from './model.js';
import type { Finding } from './screen.js';
import { screenLibrary } from './screen.js';
import { MAX_LIBRARY_BYTES, readYaml, writeYaml } from './yaml.js';

/**
 * Publishing a release (decision log §31, §59 ruling 2): the human endorses one revision of the living file
 * under a release version, signing with the key they enrolled (ssh-keygen -Y sign -n aas-library). The
 * release is written beside the living file as `<name>-<version>.library.yaml`, never over it, so a
 * receiver can tell an endorsed release from the working copy.
 */
const VERSION = /^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-[0-9A-Za-z.-]{1,32})?$/;
/** The most files beside the living one that are looked at for releases. */
const MAX_RELEASES = 100;

/** A library file read safely: a plain file of at most the library limit, never through a link (security review). */
function readLibraryFile(path: string): string {
  const r = readPlainFile(path, MAX_LIBRARY_BYTES, true);
  if ('why' in r) throw new AasFailure('denied.outside_authority', r.why === 'missing' ? 'There is no library file yet: it appears once the Sentinel has written it.' : `The library file ${basename(path)} is ${r.why === 'too large' ? 'too large' : 'not a plain file'}.`, {});
  return r.data.toString('utf8');
}

function living(path: string, custody?: KeyCustody): Library {
  const l = checkLibrary(readYaml(readLibraryFile(path)));
  // Made by this Sentinel, and unchanged since.
  if (!integrityHolds(l) || (custody !== undefined && !custody.verifyKeys('library.integrity').some((k) => Buffer.from(k).toString('base64') === l.integrity.publicKey))) throw new AasFailure('integrity.signature_invalid', 'The living library file was changed outside AAS; let the Sentinel rewrite it first.', {});
  return l;
}

function released(l: Library, releaseVersion: string): LibraryBody {
  if (!VERSION.test(releaseVersion)) throw new AasFailure('usage.invalid_argument', 'A release version is a version number, such as 1.2.0.', {});
  return { format: l.format, name: l.name, revision: l.revision, licence: l.licence, requiresAas: l.requiresAas, credentials: l.credentials, manifests: l.manifests, dependencies: [], releaseVersion };
}

/** The exact text the human signs to endorse this revision as `releaseVersion`; personal details in it come back from `publishRelease` for review. */
export function releaseText(livingPath: string, releaseVersion: string): string {
  return endorsementText(released(living(livingPath), releaseVersion));
}

/** Writes the endorsed release beside the living file, after checking the human's signature and key. */
export function publishRelease(o: { readonly db: DatabaseSync; readonly custody: KeyCustody; readonly now: () => Timestamp }, livingPath: string, releaseVersion: string, key: string, signature: string): { readonly path: string; readonly personal: readonly Finding[] } {
  const body = released(living(livingPath, o.custody), releaseVersion);
  const k = key.trim().split(/\s+/).slice(0, 2).join(' ');
  if (o.db.prepare('SELECT 1 FROM trust_human_keys WHERE key = ?').get(k) === undefined) throw new AasFailure('denied.outside_authority', 'A release is endorsed only with a signing key you enrolled.', {});
  let holds = false;
  try {
    holds = verifySshSignature(endorsementText(body), signature, parseSshPublicKey(k), ENDORSEMENT_NAMESPACE);
  } catch {
    // Not a signature at all: refused below.
  }
  if (!holds) throw new AasFailure('integrity.signature_invalid', 'The endorsement is not a signature of this release by that key.', {});
  return write(o, livingPath, body, { key: k, signature });
}

function write(o: { readonly db: DatabaseSync; readonly custody: KeyCustody; readonly now: () => Timestamp }, livingPath: string, body: LibraryBody, e: { readonly key: string; readonly signature: string }, also?: () => void): { readonly path: string; readonly personal: readonly Finding[] } {
  const releaseVersion = body.releaseVersion as string;
  const { personal } = screenLibrary(body);
  const lib: Library = { ...signLibrary(body, o.custody), endorsement: { releaseVersion, key: e.key, signature: e.signature } };
  const path = join(dirname(livingPath), `${body.name}-${releaseVersion}.library.yaml`);
  // Anything already there (a file, a link, even a dangling one) takes the version: the write never replaces it.
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) throw new AasFailure('conflict.version_mismatch', `Release ${releaseVersion} of ${body.name} is already published: choose a new version.`, {});
  audited(o.db, o.now(), { event: 'library.published', library: body.name, releaseVersion, revision: body.revision, by: isPasskeyKey(e.key) ? 'passkey' : 'ssh' }, () => {
    also?.();
    writeFileSync(path, writeYaml(libraryJson(lib)), { flag: 'wx', mode: 0o644 });
  });
  return { path, personal };
}

/**
 * Endorsing a release with a passkey, from the machine's console (decision log §87, lib1): the passkey answers the
 * challenge for the exact release text on the console's page (`origin`, given by the host, never the browser). It
 * must be a passkey registered for this project, and its counter must rise, as for any decision.
 */
export function publishWithPasskey(o: { readonly db: DatabaseSync; readonly custody: KeyCustody; readonly now: () => Timestamp }, livingPath: string, releaseVersion: string, a: Assertion, origin: string): { readonly path: string; readonly personal: readonly Finding[] } {
  const body = released(living(livingPath, o.custody), releaseVersion);
  const cred = passkey(o.db, a.credentialId);
  if (cred === undefined) throw new AasFailure('denied.presence_invalid', 'That passkey is not registered here.', {});
  const aas = integrityKey(o.custody);
  const signCount = verifyAssertion(cred, a, { origin, rpId: 'localhost', challenge: endorsementChallenge(endorsementText(body), aas), requireUserVerification: true });
  const e = passkeyEndorsement(cred.publicKey, a);
  // What anyone receiving it will check must hold here too.
  if (!passkeyEndorsementHolds(e.key, e.signature, endorsementText(body), aas)) throw new AasFailure('denied.presence_invalid', 'The endorsement was not made on a local page.', {});
  return write(o, livingPath, body, e, () => {
    o.db.prepare('UPDATE passkeys SET sign_count = ? WHERE id = ?').run(signCount, cred.id);
  });
}

/** The key this AAS signs library files with, as a library file names it. */
const integrityKey = (custody: KeyCustody): string => Buffer.from(custody.publicKey('library.integrity')).toString('base64');

/** The challenge a passkey answers to endorse the living library as `releaseVersion`, with the text it covers. */
export function releaseChallenge(livingPath: string, releaseVersion: string, custody: KeyCustody): { readonly text: string; readonly challenge: string } {
  const text = endorsementText(released(living(livingPath, custody), releaseVersion));
  return { text, challenge: endorsementChallenge(text, integrityKey(custody)).toString('base64url') };
}

/**
 * What the console shows before you share the library: what it holds, the personal details found in it (yours to
 * check), and the releases published so far, newest first.
 */
export type ReleasePrep = {
  readonly name: string; readonly revision: number; readonly path: string;
  readonly manifests: readonly { readonly kind: string; readonly name: string; readonly version: number; readonly why: string }[];
  readonly personal: readonly Finding[];
  readonly releases: readonly { readonly version: string; readonly path: string; readonly revision: number; readonly by: 'passkey' | 'ssh' | 'nobody' }[];
  readonly next: string;
};

export function releasePrep(livingPath: string, custody?: KeyCustody): ReleasePrep {
  const l = living(livingPath);
  // The living file is screened before every write (one holding a credential is never written), so this holds.
  const { personal } = screenLibrary(l);
  const dir = dirname(livingPath);
  const prefix = `${l.name}-`;
  const releases = readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.library.yaml') && VERSION.test(f.slice(prefix.length, -'.library.yaml'.length))).slice(0, MAX_RELEASES).flatMap((f) => {
    try {
      const r = checkLibrary(readYaml(readLibraryFile(join(dir, f))));
      // Listed only when it is what it says: signed by this Sentinel and unchanged since (a file signed with keys of
      // its own is never listed as this project's), its endorsement checked as a receiver would.
      if (r.releaseVersion === undefined || !integrityHolds(r)) return [];
      if (custody !== undefined && !custody.verifyKeys('library.integrity').some((k) => Buffer.from(k).toString('base64') === r.integrity.publicKey)) return [];
      return [{ version: r.releaseVersion, path: join(dir, f), revision: r.revision, by: endorsedHow(r) }];
    } catch {
      // Not a release this project made, or not readable: not listed.
      return [];
    }
  }).sort((a, b) => compareVersions(b.version, a.version));
  const [major, minor] = (releases[0]?.version ?? '0.0.0').split(/[.-]/, 2).map(Number) as [number, number];
  const next = `${String(major)}.${String(minor + 1)}.0`;
  return { name: l.name, revision: l.revision, path: livingPath, manifests: l.manifests.map((m) => ({ kind: m.kind, name: m.name, version: m.version, why: m.why })), personal, releases, next };
}

function compareVersions(a: string, b: string): number {
  // Both match VERSION, so each starts with three numbers.
  const [pa, pb] = [a, b].map((v) => v.split(/[.-]/, 3).map(Number)) as [number[], number[]];
  const i = [0, 1, 2].find((n) => pa[n] !== pb[n]);
  if (i !== undefined) return (pa[i] as number) - (pb[i] as number);
  // A release ranks above its pre-releases.
  const rel = (v: string): number => (v.includes('-') ? 0 : 1);
  return rel(a) - rel(b) || Number(a > b) - Number(a < b);
}

/** How a release is endorsed, checked: with a passkey, with an SSH key, or by nobody (none, or one that does not hold). */
function endorsedHow(r: Library): 'passkey' | 'ssh' | 'nobody' {
  const e = r.endorsement;
  if (e === undefined) return 'nobody';
  const text = endorsementText(r);
  if (isPasskeyKey(e.key)) return passkeyEndorsementHolds(e.key, e.signature, text, r.integrity.publicKey) ? 'passkey' : 'nobody';
  try {
    return verifySshSignature(text, e.signature, parseSshPublicKey(e.key), ENDORSEMENT_NAMESPACE) ? 'ssh' : 'nobody';
  } catch {
    return 'nobody';
  }
}
