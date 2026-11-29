import type { Json, KeyCustody, Signature } from '@aas/core';
import { AasFailure, PASSKEY_KEY_TYPE, canonicalise, checkToolSource, fingerprint, host, isProtectedSegment, keyIdOf, strictParse, verify, verifyEndorsement } from '@aas/core';

/**
 * A library file (catalogue "Library"; decision log §29, §31, §32, §59). A view of a project's manifests,
 * portable: paths are relative to the project, so they mean the receiver's project once installed. Every
 * field is checked here and nothing unknown is accepted, so no field can carry raw memory, credentials,
 * signed contracts, project data or protected kinds (§29). v1 carries tools and guardrails (the kinds the
 * Sentinel runs today); its dependencies are empty (§59 ruling 5).
 */

export const FORMAT = 'aas-library/1';
export const MAX_FILE_BYTES = 1024 * 1024;

export type Need = 'required' | 'optional';
export type PortableAuthority = {
  readonly files: { readonly read: readonly string[]; readonly write: readonly string[] };
  readonly network: { readonly mode: 'off' } | { readonly mode: 'allowlist'; readonly hosts: readonly string[] } | { readonly mode: 'open' };
  readonly commands: readonly string[];
  readonly credentials: readonly string[];
};
export type EmbeddedTool = {
  readonly kind: 'tool'; readonly name: string; readonly version: number; readonly need: Need; readonly why: string;
  readonly description: string; readonly declared: PortableAuthority;
  readonly source: { readonly language: 'node'; readonly entrypoint: string; readonly files: { readonly [file: string]: string } };
};
export type EmbeddedGuardrail = {
  readonly kind: 'guardrail'; readonly name: string; readonly version: number; readonly need: Need; readonly why: string;
  readonly protection: 'enforced' | 'advisory'; readonly budget?: { readonly microUnits: string; readonly currency: string };
};
export type EmbeddedManifest = EmbeddedTool | EmbeddedGuardrail;
export type CredentialRequest = { readonly name: string; readonly purpose: string; readonly need: Need };

export type LibraryBody = {
  readonly format: typeof FORMAT;
  readonly name: string;
  readonly revision: number;
  readonly releaseVersion?: string;
  readonly licence: string;
  readonly requiresAas: string;
  readonly credentials: readonly CredentialRequest[];
  readonly manifests: readonly EmbeddedManifest[];
  readonly dependencies: readonly never[];
};
export type Library = LibraryBody & {
  /** The Sentinel that made it, over the body: made by that AAS and not changed since (§31). */
  readonly integrity: { readonly publicKey: string; readonly signature: Signature };
  /** The maker's endorsement of a release, with their enrolled signing key (sshsig; §31, §59 ruling 2). */
  readonly endorsement?: { readonly releaseVersion: string; readonly key: string; readonly signature: string };
};

const refuse = (why: string, details: unknown = {}): never => {
  throw new AasFailure('usage.invalid_argument', `The library is refused: ${why}.`, details);
};
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]{1,32})?$/;
const LICENCE = /^(UNLICENSED|[A-Za-z0-9.+-]{1,64}( (AND|OR|WITH) [A-Za-z0-9.+-]{1,64}){0,7})$/;
const CREDENTIAL = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

type Obj = { readonly [k: string]: Json };
function obj(v: Json | undefined, where: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (v === null || v === undefined || typeof v !== 'object' || Array.isArray(v)) return refuse(`${where} is not a map`);
  const keys = Object.keys(v);
  const unknown = keys.filter((k) => !required.includes(k) && !optional.includes(k));
  if (unknown.length > 0) refuse(`${where} has fields AAS does not know (${unknown.join(', ')})`);
  const missing = required.filter((k) => !keys.includes(k));
  if (missing.length > 0) refuse(`${where} is missing ${missing.join(', ')}`);
  return v;
}
function text(v: Json | undefined, where: string, max = 2000): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) return refuse(`${where} is not text of 1 to ${String(max)} characters`);
  return v;
}
function list(v: Json | undefined, where: string, max = 256): readonly Json[] {
  if (!Array.isArray(v) || v.length > max) return refuse(`${where} is not a list of at most ${String(max)}`);
  return v;
}
function whole(v: Json | undefined, where: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) return refuse(`${where} is not a whole number of at least 1`);
  return v;
}
function need(v: Json | undefined, where: string): Need {
  if (v !== 'required' && v !== 'optional') return refuse(`${where} is neither required nor optional`);
  return v;
}
function named(v: Json | undefined, where: string): string {
  const s = text(v, where, 64);
  if (!NAME.test(s)) refuse(`${where} is not a plain lowercase name`);
  return s;
}

/** A path relative to the project: plain segments, never climbing out, never an AAS control file. */
export function portablePath(p: string, where: string): string {
  if (p === '.') return p;
  const segs = p.split('/');
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  if (p.startsWith('/') || p.length > 512 || segs.some((s) => s === '' || s === '.' || s === '..' || /[\u0000-\u001f\\]/.test(s))) return refuse(`${where} is not a plain path in the project`, { path: p });
  if (segs.some(isProtectedSegment)) refuse(`${where} names an AAS control file`, { path: p });
  return p;
}

function authority(v: Json | undefined, where: string): PortableAuthority {
  const a = obj(v, where, ['files', 'network', 'commands', 'credentials']);
  const files = obj(a.files, `${where}.files`, ['read', 'write']);
  const net = obj(a.network, `${where}.network`, ['mode'], ['hosts']);
  const network: PortableAuthority['network'] = net.mode === 'off' && net.hosts === undefined ? { mode: 'off' }
    : net.mode === 'open' && net.hosts === undefined ? { mode: 'open' }
    : net.mode === 'allowlist' ? { mode: 'allowlist', hosts: list(net.hosts, `${where}.network.hosts`, 64).map((h) => String(host(text(h, `${where}.network.hosts`, 253)))) }
    : refuse(`${where}.network is not off, open or an allowlist`);
  if (network.mode === 'allowlist' && network.hosts.length === 0) refuse(`${where}.network allows no hosts; say off`);
  return {
    files: { read: list(files.read, `${where}.files.read`, 64).map((p) => portablePath(text(p, `${where}.files.read`, 512), `${where}.files.read`)), write: list(files.write, `${where}.files.write`, 64).map((p) => {
      // Writing the whole project would cover its control files too: a library names folders.
      if (p === '.') refuse(`${where}.files.write asks to write the whole project`);
      return portablePath(text(p, `${where}.files.write`, 512), `${where}.files.write`);
    }) },
    network,
    commands: list(a.commands, `${where}.commands`, 64).map((c) => {
      const s = text(c, `${where}.commands`, 512);
      if (!s.startsWith('/') || s.split('/').some((x) => x === '..' || x === '.')) refuse(`${where}.commands names a command by its full path`, { command: s });
      return s;
    }),
    credentials: list(a.credentials, `${where}.credentials`, 32).map((c) => {
      const s = text(c, `${where}.credentials`, 64);
      if (!CREDENTIAL.test(s)) refuse(`${where}.credentials names a credential, never holds one`, {});
      return s;
    }),
  };
}

function manifest(v: Json, i: number): EmbeddedManifest {
  const m = manifestOf(v, i);
  // Each manifest names its content hash (catalogue "Library"), and it must be the hash of what is there.
  if ((v as { contentHash?: Json }).contentHash !== contentHash(m)) refuse(`manifest ${String(i + 1)}'s content hash does not match it`);
  return m;
}

function manifestOf(v: Json, i: number): EmbeddedManifest {
  const where = `manifest ${String(i + 1)}`;
  const kind = (v !== null && typeof v === 'object' && !Array.isArray(v) ? v.kind : undefined);
  if (kind === 'tool') {
    const m = obj(v, where, ['kind', 'name', 'version', 'need', 'why', 'description', 'declared', 'source', 'contentHash']);
    const src = obj(m.source, `${where}.source`, ['language', 'entrypoint', 'files']);
    if (src.language !== 'node') refuse(`${where} is a tool in a language AAS does not run`);
    if (src.files === null || typeof src.files !== 'object' || Array.isArray(src.files)) return refuse(`${where}.source.files is not a map`);
    const files = src.files;
    const source = { language: 'node' as const, entrypoint: text(src.entrypoint, `${where}.source.entrypoint`, 128), files: Object.fromEntries(Object.entries(files).map(([f, c]) => {
      if (typeof c !== 'string' || Buffer.byteLength(c) > MAX_FILE_BYTES) refuse(`${where}.source.files.${f} is not text within ${String(MAX_FILE_BYTES)} bytes`);
      return [f, c as string];
    })) };
    checkToolSource(source);
    return { kind: 'tool', name: named(m.name, `${where}.name`), version: whole(m.version, `${where}.version`), need: need(m.need, `${where}.need`), why: text(m.why, `${where}.why`, 500), description: text(m.description, `${where}.description`, 500), declared: authority(m.declared, `${where}.declared`), source };
  }
  if (kind === 'guardrail') {
    const m = obj(v, where, ['kind', 'name', 'version', 'need', 'why', 'protection', 'contentHash'], ['budget']);
    if (m.protection !== 'enforced' && m.protection !== 'advisory') refuse(`${where}.protection is neither enforced nor advisory`);
    const out: EmbeddedGuardrail = { kind: 'guardrail', name: named(m.name, `${where}.name`), version: whole(m.version, `${where}.version`), need: need(m.need, `${where}.need`), why: text(m.why, `${where}.why`, 500), protection: m.protection as 'enforced' | 'advisory' };
    if (m.budget === undefined) return out;
    const b = obj(m.budget, `${where}.budget`, ['microUnits', 'currency']);
    if (typeof b.microUnits !== 'string' || !/^[0-9]{1,18}$/.test(b.microUnits) || typeof b.currency !== 'string' || !/^[A-Z]{3}$/.test(b.currency)) refuse(`${where}.budget is not an amount in micro-units and a currency`);
    return { ...out, budget: { microUnits: b.microUnits as string, currency: b.currency as string } };
  }
  return refuse(`${where} is a kind a library cannot carry (${typeof kind === 'string' ? kind : 'none'})`);
}

const ORDER = (a: EmbeddedManifest, b: EmbeddedManifest): number => (a.kind === b.kind ? (a.name === b.name ? a.version - b.version : a.name < b.name ? -1 : 1) : a.kind < b.kind ? -1 : 1);

/** Checks a parsed library file field by field; returns it typed, or refuses. */
export function checkLibrary(v: Json): Library {
  const l = obj(v, 'the library', ['format', 'name', 'revision', 'licence', 'requiresAas', 'credentials', 'manifests', 'dependencies', 'integrity'], ['releaseVersion', 'endorsement']);
  if (l.format !== FORMAT) refuse(`its format is not ${FORMAT}`);
  if (list(l.dependencies, 'dependencies').length > 0) refuse('it depends on other libraries, which v1 does not fetch');
  const licence = text(l.licence, 'licence', 200);
  if (!LICENCE.test(licence)) refuse('its licence is not an SPDX expression or UNLICENSED');
  const releaseVersion = l.releaseVersion === undefined ? undefined : text(l.releaseVersion, 'releaseVersion', 64);
  if (releaseVersion !== undefined && !VERSION.test(releaseVersion)) refuse('its release version is not a version number');
  const requiresAas = text(l.requiresAas, 'requiresAas', 64);
  if (!VERSION.test(requiresAas)) refuse('requiresAas is not a version number');
  const manifests = list(l.manifests, 'manifests', 512).map(manifest);
  const seen = new Set<string>();
  for (const m of manifests) {
    const k = `${m.kind}/${m.name}@${String(m.version)}`;
    if (seen.has(k)) refuse(`it carries ${k} twice`);
    seen.add(k);
  }
  if ([...manifests].sort(ORDER).some((m, i) => m !== manifests[i])) refuse('its manifests are not in order by kind, name and version');
  const credentials = list(l.credentials, 'credentials', 32).map((c, i) => {
    const r = obj(c, `credential ${String(i + 1)}`, ['name', 'purpose', 'need']);
    const name = text(r.name, `credential ${String(i + 1)}.name`, 64);
    if (!CREDENTIAL.test(name)) refuse('a credential request names a credential, never holds one');
    return { name, purpose: text(r.purpose, `credential ${String(i + 1)}.purpose`, 500), need: need(r.need, `credential ${String(i + 1)}.need`) };
  });
  const integrity = obj(l.integrity, 'integrity', ['publicKey', 'signature']);
  const sig = obj(integrity.signature, 'integrity.signature', ['alg', 'role', 'keyId', 'value']);
  const body: LibraryBody = { format: FORMAT, name: named(l.name, 'name'), revision: whole(l.revision, 'revision'), ...(releaseVersion === undefined ? {} : { releaseVersion }), licence, requiresAas, credentials, manifests, dependencies: [] };
  const lib: Library = { ...body, integrity: { publicKey: text(integrity.publicKey, 'integrity.publicKey', 64), signature: { alg: text(sig.alg, 'alg', 32), role: text(sig.role, 'role', 32), keyId: text(sig.keyId, 'keyId', 128), value: text(sig.value, 'value', 256) } as Signature } };
  if (l.endorsement === undefined) return lib;
  const e = obj(l.endorsement, 'endorsement', ['releaseVersion', 'key', 'signature']);
  if (releaseVersion === undefined || e.releaseVersion !== releaseVersion) return refuse('its endorsement is not for its release version');
  return { ...lib, endorsement: { releaseVersion, key: text(e.key, 'endorsement.key', 1024), signature: text(e.signature, 'endorsement.signature', 4096) } };
}

/** One manifest as it is written, without its content hash. */
function manifestJson(m: EmbeddedManifest): { [k: string]: Json } {
  return (m.kind === 'tool'
      ? { kind: m.kind, name: m.name, version: m.version, need: m.need, why: m.why, description: m.description,
        declared: { files: { read: [...m.declared.files.read], write: [...m.declared.files.write] }, network: m.declared.network.mode === 'allowlist' ? { mode: 'allowlist', hosts: [...m.declared.network.hosts] } : { mode: m.declared.network.mode }, commands: [...m.declared.commands], credentials: [...m.declared.credentials] },
        source: { language: m.source.language, entrypoint: m.source.entrypoint, files: Object.fromEntries(Object.keys(m.source.files).sort().map((f) => [f, m.source.files[f] as string])) } }
      : { kind: m.kind, name: m.name, version: m.version, need: m.need, why: m.why, protection: m.protection, ...(m.budget === undefined ? {} : { budget: { microUnits: m.budget.microUnits, currency: m.budget.currency } }) });
}

/** The body as it is signed and written: fields in a fixed order, each manifest with its content hash. */
export function bodyJson(b: LibraryBody): { [k: string]: Json } {
  return {
    format: b.format, name: b.name, revision: b.revision, ...(b.releaseVersion === undefined ? {} : { releaseVersion: b.releaseVersion }),
    licence: b.licence, requiresAas: b.requiresAas,
    credentials: b.credentials.map((c) => ({ name: c.name, purpose: c.purpose, need: c.need })),
    manifests: [...b.manifests].sort(ORDER).map((m) => ({ ...manifestJson(m), contentHash: contentHash(m) })),
    dependencies: [],
  };
}

export function libraryJson(l: Library): { [k: string]: Json } {
  const body = bodyJson(l);
  return {
    ...body, integrity: { publicKey: l.integrity.publicKey, signature: { alg: l.integrity.signature.alg, role: l.integrity.signature.role, keyId: l.integrity.signature.keyId, value: l.integrity.signature.value } },
    ...(l.endorsement === undefined ? {} : { endorsement: { releaseVersion: l.endorsement.releaseVersion, key: l.endorsement.key, signature: l.endorsement.signature } }),
  };
}

/** A manifest's content hash in a library: over its portable form, so it is the same on every machine. */
export function contentHash(m: EmbeddedManifest): string {
  return fingerprint(`manifest/${m.kind}`, manifestJson(m));
}

/** Signs a body with the Sentinel's key (role library.integrity). */
export function signLibrary(b: LibraryBody, custody: KeyCustody): Library {
  return { ...b, integrity: { publicKey: Buffer.from(custody.publicKey('library.integrity')).toString('base64'), signature: custody.sign('library.integrity', bodyJson(b)) } };
}

/** True if the integrity signature holds over the body, by the key it names. */
export function integrityHolds(l: Library): boolean {
  const key = Buffer.from(l.integrity.publicKey, 'base64');
  if (key.length !== 32 || keyIdOf(key) !== l.integrity.signature.keyId) return false;
  try {
    return verify('library.integrity', bodyJson(l), l.integrity.signature, key);
  } catch {
    return false;
  }
}

/** What an endorsement signs: the release version and the canonical body. */
export function endorsementText(l: LibraryBody): string {
  return canonicalise({ releaseVersion: l.releaseVersion ?? null, body: bodyJson(l) });
}

/**
 * A passkey's endorsement (decision log §87, lib1), in the same two fields as an SSH one: the key is
 * `webauthn-es256 <SPKI, base64>` and the signature the passkey's assertion (authenticator data, client data and
 * signature, base64url) as canonical JSON in base64url.
 */
export function passkeyEndorsement(publicKey: string, a: { readonly authenticatorData: Uint8Array; readonly clientDataJSON: Uint8Array; readonly signature: Uint8Array }): { readonly key: string; readonly signature: string } {
  const b = (x: Uint8Array): string => Buffer.from(x).toString('base64url');
  return {
    key: `${PASSKEY_KEY_TYPE} ${Buffer.from(publicKey, 'base64url').toString('base64')}`,
    signature: Buffer.from(canonicalise({ authenticatorData: b(a.authenticatorData), clientDataJSON: b(a.clientDataJSON), signature: b(a.signature) }), 'utf8').toString('base64url'),
  };
}

/** Whether a key names a passkey rather than an SSH key. */
export const isPasskeyKey = (key: string): boolean => key.startsWith(`${PASSKEY_KEY_TYPE} `);

/** Whether a passkey's endorsement holds for this text and this AAS signing key; never throws. */
export function passkeyEndorsementHolds(key: string, signature: string, text: string, integrityKey: string): boolean {
  try {
    const spki = Buffer.from(key.slice(PASSKEY_KEY_TYPE.length + 1), 'base64').toString('base64url');
    const a = strictParse(Buffer.from(signature, 'base64url').toString('utf8')) as { authenticatorData?: unknown; clientDataJSON?: unknown; signature?: unknown };
    const bytes = (x: unknown): Uint8Array => {
      if (typeof x !== 'string' || !/^[A-Za-z0-9_-]+$/.test(x)) throw new Error('not base64url');
      return Buffer.from(x, 'base64url');
    };
    verifyEndorsement(spki, { authenticatorData: bytes(a.authenticatorData), clientDataJSON: bytes(a.clientDataJSON), signature: bytes(a.signature) }, text, integrityKey);
    return true;
  } catch {
    return false;
  }
}
