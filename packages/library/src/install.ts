import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentWritablePath, Authority, CanonicalPath, Contract, Guardrail, Host, Json, KeyCustody, StatusChange, Timestamp, ToolManifest } from '@aas/core';
import { AasFailure, MAX_VIEW, authorityWithin, canonicalPath, canonicalise, checkSupersession, cleanView, contractStatus, effectiveAuthority, money, parseSshPublicKey, toolHash, validateDraft, verifySshSignature } from '@aas/core';
import { MAX_VIEW_LINES, addRequest, attachGuardrail, audited, currentRoot, decision, loadContract, registerTool, request, issueContract } from '@aas/store';
import type { EmbeddedManifest, Library, PortableAuthority } from './model.js';
import { checkLibrary, endorsementText, integrityHolds, isPasskeyKey, passkeyEndorsementHolds } from './model.js';
import type { Finding } from './screen.js';
import { screenLibrary } from './screen.js';
import { readYaml } from './yaml.js';

/**
 * Installing a library (decision log §29, §30, §32; catalogue "Library install"; invariant 13). Plug,
 * review, play, with one deliberate pause: it always asks the human.
 * - **Verify**: strict YAML, every field, the Sentinel's signature, screening, and the maker's endorsement.
 * - **Show**: what it is, who vouches for it, what it asks for, what it could reach combined with what the
 *   project already holds, and what will be reused, added or left out.
 * - **Approve**: a passkey approval of that exact file, in every preset.
 * - **Fit**: identical items reused, anything different added alongside under the library's name, a new
 *   root grant that adds what the library asks for, and the install recorded.
 * Nothing is installed before the approval.
 */

export const ENDORSEMENT_NAMESPACE = 'aas-library';

export type Source = { readonly kind: 'file'; readonly path: string } | { readonly kind: 'url'; readonly url: string } | { readonly kind: 'git'; readonly url: string; readonly commit: string; readonly path: string };
export type Planned = { readonly item: string; readonly outcome: 'reused' | 'alongside' | 'unavailable'; readonly lineage?: string; readonly reason?: string };
export type InstallOptions = {
  readonly db: DatabaseSync; readonly custody: KeyCustody; readonly projectRoot: CanonicalPath; readonly now: () => Timestamp;
  /** The Sentinel's leader fence (`sentinel.leaderWrite`), so a replaced leader cannot install. */
  readonly leaderWrite?: <T>(write: () => T) => T;
};
export type Prepared = {
  readonly library: Library; readonly fileSha256: string; readonly source: Source; readonly endorsedBy?: string; readonly trustMaker?: string;
  readonly personal: readonly Finding[]; readonly plan: readonly Planned[]; readonly authority: Authority; readonly requestId: string;
  /** The root grant it was worked out against, and a fingerprint of everything the approval covers. */
  readonly root: string; readonly fingerprint: string;
};

const refuse = (why: string, details: unknown = {}): never => {
  throw new AasFailure('denied.outside_authority', `The library cannot be installed: ${why}.`, details);
};
const keyOf = (k: string): string => k.trim().split(/\s+/).slice(0, 2).join(' ');
/** A key as people check it: SHA256 of its blob, as ssh-keygen -l shows. */
/** A maker as people check it: an SSH key's fingerprint, or a passkey's with that of the AAS that signed with it. */
const makerName = (k: string): string => {
  const [type, passkey, aas] = k.split(' ');
  return isPasskeyKey(k) ? `the passkey ${keyFingerprint(`${String(type)} ${String(passkey)}`)} on the AAS ${keyFingerprint(`aas ${String(aas)}`)} (endorsed on a local page, whose address cannot be checked)` : keyFingerprint(k);
};
export const keyFingerprint = (k: string): string => `SHA256:${createHash('sha256').update(Buffer.from(k.split(' ')[1] ?? '', 'base64')).digest('base64').replace(/=+$/, '')}`;

function absolute(root: CanonicalPath, rel: string): CanonicalPath {
  return canonicalPath(rel === '.' ? root : join(root, rel));
}

/** A portable authority, made absolute in the receiver's project. */
export function inProject(a: PortableAuthority, root: CanonicalPath): Authority {
  return {
    files: { read: a.files.read.map((p) => absolute(root, p)), write: a.files.write.map((p) => absolute(root, p) as AgentWritablePath) },
    network: a.network.mode === 'allowlist' ? { mode: 'allowlist', hosts: a.network.hosts.map((h) => h as Host) } : { mode: a.network.mode },
    commands: a.commands.map((c) => canonicalPath(c)), credentials: [...a.credentials], flows: [],
  };
}

/** Everything both authorities hold. */
export function union(a: Authority, b: Authority): Authority {
  const uniq = <T>(xs: readonly T[]): T[] => [...new Set(xs)];
  const network: Authority['network'] = a.network.mode === 'open' || b.network.mode === 'open' ? { mode: 'open' }
    : a.network.mode === 'allowlist' || b.network.mode === 'allowlist' ? { mode: 'allowlist', hosts: uniq([...(a.network.mode === 'allowlist' ? a.network.hosts : []), ...(b.network.mode === 'allowlist' ? b.network.hosts : [])]) }
    : { mode: 'off' };
  return { files: { read: uniq([...a.files.read, ...b.files.read]), write: uniq([...a.files.write, ...b.files.write]) }, network, commands: uniq([...a.commands, ...b.commands]), credentials: uniq([...a.credentials, ...b.credentials]), flows: [...a.flows, ...b.flows] };
}

const toolOf = (m: Extract<EmbeddedManifest, { kind: 'tool' }>, lineage: string, root: CanonicalPath): ToolManifest => ({ lineage, version: m.version, spec: { description: m.description, declared: inProject(m.declared, root), source: { language: 'node', entrypoint: m.source.entrypoint, files: { ...m.source.files } } } });
const guardrailOf = (m: Extract<EmbeddedManifest, { kind: 'guardrail' }>, id: string): Guardrail => ({ id, version: m.version, protection: m.protection, limits: m.budget === undefined ? {} : { budget: money(BigInt(m.budget.microUnits), m.budget.currency) } });

/** Verifies a library file, works out what installing it would do, and asks the human. Installs nothing. */
export function prepareInstall(o: InstallOptions, text: string, source: Source): Prepared {
  const library = checkLibrary(readYaml(text));
  if (!integrityHolds(library)) refuse('it was changed after the AAS that made it signed it');
  const personal = screenLibrary(library).personal;
  const fileSha256 = createHash('sha256').update(text).digest('hex');
  // Who vouches for it: an endorsement must hold; from a URL or git one is required (§59 ruling 2).
  let endorsedBy: string | undefined;
  let trustMaker: string | undefined;
  if (library.endorsement !== undefined) {
    const passkey = isPasskeyKey(library.endorsement.key);
    // A passkey endorses together with the AAS key that signed the file (lib1, security review): that pair is the
    // maker, as an SSH key alone is.
    const key = passkey ? `${keyOf(library.endorsement.key)} ${library.integrity.publicKey}` : keyOf(library.endorsement.key);
    const signature = library.endorsement.signature;
    const holds = (): boolean => {
      // Made with a passkey on a local page (lib1), or with an SSH key (ssh-keygen -Y sign).
      if (passkey) return passkeyEndorsementHolds(keyOf(library.endorsement?.key ?? ''), signature, endorsementText(library), library.integrity.publicKey);
      try {
        return verifySshSignature(endorsementText(library), signature, parseSshPublicKey(key), ENDORSEMENT_NAMESPACE);
      } catch {
        return false;
      }
    };
    if (!holds()) refuse('its endorsement does not hold');
    endorsedBy = key;
    const trusted = o.db.prepare('SELECT 1 FROM trusted_makers WHERE key = ? UNION SELECT 1 FROM trust_human_keys WHERE key = ?').get(key, key) !== undefined;
    if (!trusted) trustMaker = key;
  } else if (source.kind !== 'file') refuse('from a URL or git a library needs its maker\'s endorsement');
  // What it would do here.
  const key = o.custody.verifyKeys('contract.award');
  const root = loadContract(o.db, currentRoot(o.db), key).contract;
  let authority = effectiveAuthority(root);
  const plan: Planned[] = [];
  const toolsHere = (o.db.prepare("SELECT lineage, version, content_hash FROM manifest_versions WHERE kind = 'tool'").all() as { lineage: string; version: number; content_hash: string }[]);
  for (const m of library.manifests) {
    const item = `${m.kind} ${m.name}@${String(m.version)}`;
    if (m.kind === 'guardrail') continue;
    const lineage = `lib:${library.name}:${m.name}`;
    const tool = toolOf(m, lineage, o.projectRoot);
    try {
      // What its code reaches must be within what it declares (Phase 4's check, at install too).
      validateDraft(tool, tool.spec.declared);
    } catch (e) {
      plan.push({ item, outcome: 'unavailable', reason: (e as Error).message });
      continue;
    }
    const hash = toolHash(tool.spec);
    // The same tool already here (same code, same declaration): reused, never duplicated (§30).
    const same = toolsHere.find((t) => t.content_hash === hash);
    if (same !== undefined) {
      plan.push({ item, outcome: 'reused', lineage: same.lineage });
      continue;
    }
    if (toolsHere.some((t) => t.lineage === lineage && t.version === m.version)) {
      plan.push({ item, outcome: 'unavailable', reason: 'a different version of it is already installed under the same number' });
      continue;
    }
    plan.push({ item, outcome: 'alongside', lineage });
    authority = union(authority, tool.spec.declared);
  }
  // A guardrail is attached to the library's own tools added here; with none added it has nothing to guard.
  const addsTools = plan.some((x) => x.outcome === 'alongside');
  for (const m of library.manifests) {
    if (m.kind !== 'guardrail') continue;
    plan.push(addsTools ? { item: `guardrail ${m.name}@${String(m.version)}`, outcome: 'alongside', lineage: `lib:${library.name}:${m.name}` } : { item: `guardrail ${m.name}@${String(m.version)}`, outcome: 'unavailable', reason: 'none of the library\'s own tools is added here for it to guard' });
  }
  // The approval covers exactly this: this file, against this root grant, with this result.
  const fingerprint = createHash('sha256').update(canonicalise({ fileSha256, root: root.id, authority: authority as unknown as Json, plan: plan as unknown as Json, trustMaker: trustMaker ?? null })).digest('hex');
  const requestId = `install-${library.name}-${fingerprint.slice(0, 16)}`;
  if (request(o.db, requestId) === undefined) {
    const describe = (a: Authority): string => [`read ${a.files.read.join(', ') || 'nothing'}`, `write ${a.files.write.join(', ') || 'nothing'}`, `network ${a.network.mode === 'allowlist' ? a.network.hosts.join(', ') : a.network.mode}`, `commands ${a.commands.join(', ') || 'none'}`, `credentials ${a.credentials.join(', ') || 'none'}`].join('; ');
    const view = [
      `Install the library ${library.name} (revision ${String(library.revision)}${library.releaseVersion === undefined ? '' : `, release ${library.releaseVersion}`}, licence ${library.licence})?`,
      `With it, the project could ${describe(authority)}.`,
      endorsedBy === undefined ? 'Nobody vouches for it: it is not endorsed by its maker. (Its AAS signature only shows it is unchanged, not who made it.)' : trustMaker === undefined ? `Endorsed by ${makerName(endorsedBy)}, a maker you trust.` : `Endorsed by ${makerName(endorsedBy)}, a maker you have not trusted before. Check ${isPasskeyKey(endorsedBy) ? 'these fingerprints' : 'this fingerprint'} with them: approving also trusts this maker.`,
      ...personal.map((f) => `Personal detail to review: ${f.kind} at ${f.where}`),
      ...library.credentials.map((c) => `It asks for the credential ${c.name} (${c.need}): ${c.purpose}`),
      ...plan.map((p) => `${p.item}: ${p.outcome}${p.reason === undefined ? '' : ` (${p.reason})`}`),
    ].join('\n');
    // Everything the approval covers must be shown in full; a view that would be cut is refused.
    if (view.length > MAX_VIEW || view.split('\n').length > MAX_VIEW_LINES) refuse('it is too large to show in full in one approval; split it into smaller libraries');
    addRequest(o.db, {
      id: requestId, projectId: root.projectId, subject: { ask: 'install library', library: library.name, revision: library.revision, fileSha256, root: root.id, fingerprint, ...(trustMaker === undefined ? {} : { trustMaker }) },
      view: cleanView(view), requestedBy: { human: true }, requestedAt: o.now(), preset: (root as { preset?: 'observe' | 'supervised' | 'autonomous' }).preset ?? 'supervised',
    });
  }
  return { library, fileSha256, source, ...(endorsedBy === undefined ? {} : { endorsedBy }), ...(trustMaker === undefined ? {} : { trustMaker }), personal, plan, authority, requestId, root: root.id, fingerprint };
}

/**
 * Installs a library once the human has approved it with a passkey. Everything is worked out again from
 * the file and the project as they are now: if anything differs from what was approved (the root grant,
 * the plan, the authority), the fingerprint differs and so does the request, which nobody has approved.
 */
export function completeInstall(o: InstallOptions, text: string, source: Source): { readonly install: string; readonly root: string } {
  const write = o.leaderWrite ?? (<T>(f: () => T): T => f());
  return write(() => {
    const p = prepareInstall(o, text, source);
    if (decision(o.db, p.requestId)?.decision !== 'approve') throw new AasFailure('needs_approval.human_required', 'Installing a library needs your passkey approval of exactly this install (invariant 13).', { request: p.requestId });
    return fit(o, p);
  });
}

function fit(o: InstallOptions, p: Prepared): { readonly install: string; readonly root: string } {
  const at = o.now();
  const key = o.custody.verifyKeys('contract.award');
  const install = `li-${p.library.name}-${p.fingerprint.slice(0, 16)}`;
  // currentRoot only ever names a root grant.
  const previous = loadContract(o.db, p.root, key) as { contract: Extract<Contract, { kind: 'root' }>; terms: Json };
  // An install only adds to the root grant, never takes away.
  if (!authorityWithin(effectiveAuthority(previous.contract), p.authority)) throw new AasFailure('denied.outside_authority', 'An install may only add to the root grant.', {});
  const next: Contract = { ...previous.contract, id: `root-${p.fingerprint.slice(0, 16)}`, issuedAt: at, supersedes: previous.contract.id, approval: p.requestId, authority: p.authority };
  const changes = (id: string): StatusChange[] => o.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(id) as StatusChange[];
  checkSupersession(next, previous.contract, undefined, { projectRoot: o.projectRoot, now: at, statusOf: (id) => contractStatus(previous.contract, changes(id), at), forCause: new Set() });
  const results: Json[] = p.plan.map((x) => ({ item: x.item, outcome: x.outcome, ...(x.lineage === undefined ? {} : { lineage: x.lineage }), ...(x.reason === undefined ? {} : { reason: x.reason }) }));
  audited(o.db, at, { event: 'library.installed', library: p.library.name, install, root: next.id }, () => {
    if (p.trustMaker !== undefined) o.db.prepare('INSERT INTO trusted_makers (key, request, at) VALUES (?, ?, ?)').run(p.trustMaker, p.requestId, at);
    // The record first: the database lets library tools in only under a recorded, approved install.
    o.db.prepare('INSERT INTO library_installs (id, library, revision, release_version, file_sha256, source, endorsed_by, approval, root_contract, results, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(install, p.library.name, p.library.revision, p.library.releaseVersion ?? null, p.fileSha256, JSON.stringify(p.source), p.endorsedBy ?? null, p.requestId, next.id, JSON.stringify(results), at);
    issueContract(o.db, o.custody, next, previous.terms, at);
    o.db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'superseded', ?, ?)").run(previous.contract.id, at, `library ${p.library.name} installed`);
    const added: string[] = [];
    for (const m of p.library.manifests) {
      const planned = p.plan.find((x) => x.item === `${m.kind} ${m.name}@${String(m.version)}`);
      if (planned?.outcome !== 'alongside' || m.kind !== 'tool') continue;
      const lineage = `lib:${p.library.name}:${m.name}`;
      registerTool(o.db, toolOf(m, lineage, o.projectRoot), at, { origin: 'library', install });
      added.push(lineage);
    }
    for (const m of p.library.manifests) {
      if (m.kind !== 'guardrail' || added.length === 0) continue;
      for (const target of added) attachGuardrail(o.db, { guardrail: guardrailOf(m, `lib:${p.library.name}:${m.name}`), target }, undefined, at);
    }
  });
  return { install, root: next.id };
}
