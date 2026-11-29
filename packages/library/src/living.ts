import { createHash, randomBytes } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Authority, CanonicalPath, KeyCustody, Timestamp } from '@aas/core';
import { fingerprint, within } from '@aas/core';
import { audited, projectGuardrails, projectTools, readPlainFile } from '@aas/store';
import type { CredentialRequest, EmbeddedManifest, LibraryBody, PortableAuthority } from './model.js';
import { FORMAT, bodyJson, libraryJson, signLibrary } from './model.js';
import { screenLibrary } from './screen.js';
import { MAX_LIBRARY_BYTES, writeYaml } from './yaml.js';

/**
 * The living library file (decision log §31, §59 ruling 7): `<project>/<name>.library.yaml`, a view of the
 * project's own manifests in use, kept up to date after every change and changing only what changed. It
 * is written atomically (a temporary file, then rename) by the leader only (run it from the leader's
 * tick), screened on every update (one holding a credential is withheld, never written) and re-signed by
 * the Sentinel. Agents cannot write it: `.library.yaml` is a protected path.
 */
export type LivingOptions = {
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly projectRoot: CanonicalPath;
  readonly name: string;
  readonly requiresAas: string;
  readonly now: () => Timestamp;
  /** The project's licence; UNLICENSED (all rights reserved) until the human sets one (§59 ruling 8). */
  readonly licence?: string;
  readonly credentials?: readonly CredentialRequest[];
  /**
   * How the file is read and written: directly by default. In Standard mode the Sentinel cannot enter the project
   * folder, so the agent host does it (service.ts).
   */
  readonly files?: LivingFiles;
};

/** The living file on disk: its SHA-256 (undefined if absent) and a whole-file write. */
export type LivingFiles = { readonly sha256: (path: string) => string | undefined; readonly write: (path: string, text: string) => void };

const localFiles: LivingFiles = {
  // Read safely (never through a link, never blocking): anything but a plain file counts as absent, so it is rewritten.
  sha256: (path) => {
    const r = readPlainFile(path, MAX_LIBRARY_BYTES);
    return 'data' in r ? createHash('sha256').update(r.data).digest('hex') : undefined;
  },
  write: (path, text) => {
    const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(temp, text, { mode: 0o644, flag: 'wx' });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  },
};

export type Skipped = { readonly item: string; readonly why: string };

/** A path in the project, relative to it ('.' for the root); undefined if it lies outside. */
function rel(root: CanonicalPath, p: CanonicalPath): string | undefined {
  if (!within(p, root)) return undefined;
  const r = relative(root, p);
  return r === '' ? '.' : r.split(sep).join('/');
}

function portable(a: Authority, root: CanonicalPath): PortableAuthority | string {
  if (a.flows.length > 0) return 'it declares data flows, which a v1 library does not carry';
  const read = a.files.read.map((p) => rel(root, p));
  const write = a.files.write.map((p) => rel(root, p));
  if ([...read, ...write].some((p) => p === undefined)) return 'it reaches files outside the project';
  return {
    files: { read: read as string[], write: write as string[] },
    network: a.network.mode === 'allowlist' ? { mode: 'allowlist', hosts: a.network.hosts.map(String) } : { mode: a.network.mode },
    commands: a.commands.map(String), credentials: [...a.credentials],
  };
}

const PLAIN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** The project's manifests in use, as a library body, with what could not be carried and why. */
export function projectBody(o: Omit<LivingOptions, 'custody' | 'now'>, revision: number): { body: LibraryBody; skipped: Skipped[] } {
  const skipped: Skipped[] = [];
  const manifests: EmbeddedManifest[] = [];
  for (const t of projectTools(o.db)) {
    if (!PLAIN.test(t.lineage)) {
      skipped.push({ item: `tool ${t.lineage}`, why: 'its name is not a plain lowercase name' });
      continue;
    }
    const declared = portable(t.spec.declared, o.projectRoot);
    if (typeof declared === 'string') {
      skipped.push({ item: `tool ${t.lineage}`, why: declared });
      continue;
    }
    manifests.push({ kind: 'tool', name: t.lineage, version: t.version, need: 'required', why: t.spec.description, description: t.spec.description, declared, source: { language: 'node', entrypoint: t.spec.source.entrypoint, files: { ...t.spec.source.files } } });
  }
  // The project's own guardrails only: installed ones (lib:…) are another maker's, under their licence.
  for (const g of projectGuardrails(o.db).filter((x) => !x.id.startsWith('lib:'))) {
    const { budget, ...rest } = g.limits;
    if (!PLAIN.test(g.id) || Object.keys(rest).length > 0) {
      skipped.push({ item: `guardrail ${g.id}`, why: 'a v1 library carries guardrails with plain names that limit only the budget' });
      continue;
    }
    manifests.push({ kind: 'guardrail', name: g.id, version: g.version, need: 'required', why: `The ${g.id} guardrail`, protection: g.protection, ...(budget === undefined ? {} : { budget: { microUnits: budget.microUnits.toString(), currency: budget.currency } }) });
  }
  return { body: { format: FORMAT, name: o.name, revision, licence: o.licence ?? 'UNLICENSED', requiresAas: o.requiresAas, credentials: [...(o.credentials ?? [])], manifests, dependencies: [] }, skipped };
}

export type Refresh = { readonly revision: number; readonly written: boolean; readonly skipped: readonly Skipped[]; readonly withheld?: string };

export class LivingLibrary {
  readonly path: string;

  constructor(private readonly o: LivingOptions) {
    if (!PLAIN.test(o.name)) throw new Error('A library name is a plain lowercase name.');
    this.path = join(o.projectRoot, `${o.name}.library.yaml`);
  }

  /**
   * Keeps the file up to date from the leader's tick (only the leader writes it, under its fencing term):
   * `attach(sentinel)`. Returns what stops it.
   */
  attach(host: { readonly onLeaderTick: (listen: () => void) => () => void }): () => void {
    return host.onLeaderTick(() => {
      this.refresh();
    });
  }

  /** Brings the file up to date if the project's manifests changed since the last revision. */
  refresh(): Refresh {
    const db = this.o.db;
    const last = db.prepare('SELECT revision, content, file_sha256 FROM library_revisions ORDER BY revision DESC LIMIT 1').get() as { revision: number; content: string; file_sha256: string } | undefined;
    const { body, skipped } = projectBody(this.o, (last?.revision ?? 0) + 1);
    const content = fingerprint('record/library_view', bodyJson({ ...body, revision: 1 }));
    const files = this.o.files ?? localFiles;
    const onDisk = files.sha256(this.path);
    if (last !== undefined && last.content === content && onDisk === last.file_sha256) return { revision: last.revision, written: false, skipped };
    const at = this.o.now();
    try {
      screenLibrary(body);
    } catch (e) {
      const why = e instanceof Error ? e.message : 'it did not pass screening';
      audited(db, at, { event: 'library.withheld', revision: body.revision, why }, () => undefined);
      return { revision: last?.revision ?? 0, written: false, skipped, withheld: why };
    }
    // The same content rewritten (the file was changed or removed by hand) keeps its revision.
    const revision = last !== undefined && last.content === content ? last.revision : body.revision;
    const text = writeYaml(libraryJson(signLibrary({ ...body, revision }, this.o.custody)));
    const sha = createHash('sha256').update(text).digest('hex');
    files.write(this.path, text);
    audited(db, at, { event: 'library.written', revision, sha256: sha }, () => {
      if (revision === body.revision) db.prepare('INSERT INTO library_revisions (revision, content, file_sha256, at) VALUES (?, ?, ?, ?)').run(revision, content, sha, at);
    });
    return { revision, written: true, skipped };
  }
}
