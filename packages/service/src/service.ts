import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Json, KeyCustody, KeyName, Timestamp } from '@aas/core';
import { AasFailure, KEY_NAMES, KEY_OF, canonicalPath, cleanView, diagnosticLine, keyIdOf, parseToolRef, publicKeyFromSeed, roleCustody, timestamp } from '@aas/core';
import type { Source } from '@aas/library';
import type { LivingFiles, ProjectFile } from '@aas/library';
import { LivingLibrary, PROJECT_FILE, completeInstall, prepareInstall, publishRelease, publishWithPasskey, readProject, releaseChallenge, releasePrep, releaseText } from '@aas/library';
import { currentPlatform } from '@aas/sandbox';
import type { Engine } from '@aas/decisions';
import type { SentinelOptions } from '@aas/sentinel';
import { GroupRuntime, Leases, Sentinel } from '@aas/sentinel';
import { completeGrants, requestGrant } from './grant.js';
import { completePrices, requestPrice } from './price.js';
import { PRICE_LIST, PRICE_LIST_DATE } from './prices.js';
import { consoleDiff, consoleProject } from './console-data.js';
import { requestStart } from './start.js';
import type { AgentSetup } from './work.js';
import { Work, readAgentSetup } from './work.js';
import type { AgentAdapter, Transport } from '@aas/harness';
import type { Channel } from '@aas/store';
import { decideAsPerson, endGroup, PROJECT_MIGRATIONS, passkeys, pendingRequests, priceOf, addRequest, audited, checkpoint, ensureKeyDirectory, fileCustody, migrate, readKey, open, projectAnchor, projectRevocations, recordAnchor, sharePasskeys, recordRevocation, verifyAudit, writeKey, readPublicKey, syncKeyDirectory, writePublicKey } from '@aas/store';

/**
 * The running service for one project (implementation plan Phase 8, milestone 1): it opens the project
 * named by its aas.yaml and runs what earlier phases built, together, on the Sentinel's leader:
 * - the group runtime (leases, renewals, the human's decisions),
 * - Laya (machine-wide, checked against its pinned hashes),
 * - the living library file,
 * - library installs, which wait for the human's passkey approval and complete on the leader's tick.
 * Project state lives in the project's `.aas/` folder (§32), owner-only.
 */
export type ServiceOptions = {
  readonly projectDir: string;
  readonly stateDir: string;
  /** Where the Sentinel's keys are kept (owner-only). A new key is made there on first start. */
  readonly keyDir: string;
  readonly helper: string;
  readonly layaDir?: string;
  /** A Laya engine shared by every project (the machine host's), or null when it has none; used instead of `layaDir`. */
  readonly engine?: Engine | null;
  /** Where the project's database is: its `.aas` folder by default; the Sentinel's own folder in Standard mode. */
  readonly stateFile?: string;
  /** AAS's hands in the human's account (the agent host's, in Standard mode). */
  readonly hands?: SentinelOptions['hands'];
  /** The control socket's folder and group (Standard mode). */
  readonly controlSocket?: SentinelOptions['controlSocket'];
  /** Tells the person a group ended (a desktop notice), so a run that stops is never silent; none by default. */
  readonly notify?: (title: string, text: string) => void;
  /** Folders no attempt may reach: the machine's state, keys and models (host.ts). */
  readonly protectedRoots?: readonly string[];
  /** Basic or Standard (mode.ts); Basic by default, which refuses autonomous work. */
  readonly isolation?: 'standard' | 'basic';
  /** The machine database and this node's id, when run by the machine host (host.ts). */
  readonly cluster?: SentinelOptions['cluster'];
  readonly requiresAas: string;
  readonly now?: () => Timestamp;
  /** The machine's setup for each agent (work.ts); by default read from beside the keys. */
  readonly agent?: (name: string) => AgentSetup | undefined;
  /** For tests: the model relay's transport, and when a retry is due. */
  readonly transport?: Transport;
  readonly schedule?: (ms: number, run: () => void) => void;
  readonly adapters?: Readonly<Record<string, AgentAdapter>>;
};

export type Service = { readonly sentinel: Sentinel; readonly db: DatabaseSync; readonly living: LivingLibrary; readonly control: string; readonly consoleData: () => Json; readonly consoleAct: (op: ConsoleAct, args: { readonly [k: string]: Json }) => Json; readonly consoleLibrary: (op: 'prep' | 'challenge' | 'publish', args: { readonly [k: string]: Json }, origin: string) => Json; readonly consoleDiff: (attempt: string, path: string) => Json; close(): Promise<void> };

/**
 * The Sentinel's keys, one for each purpose (contract, token, audit, decision, interface, library), each made on first
 * use (ASVS V11.1.1, V13.3.2). A state made before Phase 10 keeps its one `sentinel.key` for every role, since its
 * records are signed with it; nothing has been released, so no installed state is of that kind.
 *
 * Keys can be rotated (`rotateKeys`): each key's public half from before is kept beside it as
 * `sentinel-<key>-retired-<when>.pub`, so what it signed still verifies. The custody reads the keys again whenever the
 * folder changes, so every node of the Sentinel signs with the new keys as soon as they are made.
 */
export function custodyFor(keyDir: string): KeyCustody {
  ensureKeyDirectory(keyDir);
  if (existsSync(join(keyDir, 'sentinel.key'))) return fileCustody(keyDir, 'sentinel');
  // All six are made together, the first time; a folder holding some but not all lost a key, which is never replaced
  // silently (what it signed would no longer verify).
  const present = KEY_NAMES.filter((k) => existsSync(join(keyDir, `sentinel-${k}.key`)));
  if (present.length > 0 && present.length < KEY_NAMES.length) throw new AasFailure('integrity.hash_mismatch', `The Sentinel's keys in ${keyDir} are incomplete: ${KEY_NAMES.filter((k) => !present.includes(k)).join(', ')} missing. Restore them from a backup, or start the state afresh.`, { keyDir });
  if (present.length === 0) for (const k of KEY_NAMES) writeKey(keyDir, `sentinel-${k}`, randomBytes(32));
  let loaded: { stamp: string; checked: number; custody: KeyCustody; retired: Partial<Record<KeyName, { key: Uint8Array; at: number }[]>> } | undefined;
  const current = (): NonNullable<typeof loaded> => {
    // The folder is looked at again at most four times a second: enough to follow a rotation on every node.
    const now = Date.now();
    if (loaded !== undefined && now - loaded.checked < 250) return loaded;
    const stamp = keyStamp(keyDir);
    if (loaded?.stamp !== stamp) loaded = { stamp, checked: now, custody: roleCustody(Object.fromEntries(KEY_NAMES.map((k) => [k, readKey(keyDir, `sentinel-${k}`)])) as unknown as Record<KeyName, Uint8Array>), retired: retiredKeys(keyDir) };
    else loaded.checked = now;
    return loaded;
  };
  current();
  return {
    publicKey: (role) => current().custody.publicKey(role),
    // Records that last (contracts, the audit log, libraries) verify with every retired key; what lives a minute (a
    // token, a decision, the listener's answer) only with one retired in the last two minutes, so rotating away a
    // leaked key stops it minting new ones.
    verifyKeys: (role) => {
      const c = current();
      const name = KEY_OF[role];
      const recent = Date.now() - SHORT_LIVED_GRACE_MS;
      return [c.custody.publicKey(role), ...(c.retired[name] ?? []).filter((r) => !SHORT_LIVED.has(name) || r.at >= recent).map((r) => Uint8Array.from(r.key))];
    },
    sign: (role, value) => current().custody.sign(role, value),
  };
}

const RETIRED = /^sentinel-([a-z]+)-retired-([0-9]{13})\.pub$/;
/** The keys whose signatures live a minute or so; a retired one is trusted only this long after it was retired. */
const SHORT_LIVED: ReadonlySet<KeyName> = new Set<KeyName>(['token', 'decision', 'interface']);
const SHORT_LIVED_GRACE_MS = 2 * 60_000;
/** Rotations are at least this far apart, so no caller can grow the keyring without bound. */
export const ROTATION_INTERVAL_MS = 10 * 60_000;

/** What the key folder holds now: changes whenever a key is made, rotated or retired. */
function keyStamp(keyDir: string): string {
  try {
    return [...KEY_NAMES.map((k) => String(statSync(join(keyDir, `sentinel-${k}.key`)).mtimeMs)), ...readdirSync(keyDir).filter((f) => RETIRED.test(f)).sort()].join('|');
  } catch {
    throw new AasFailure('integrity.hash_mismatch', `The Sentinel's keys in ${keyDir} cannot be read: restore them from a backup, or start the state afresh.`, { keyDir });
  }
}

/**
 * Each key's retired public halves, newest first, with when each was retired. A file that is not a retired key, under
 * every check a key file gets, is never trusted: it is left out and said in the diagnostic log.
 */
function retiredKeys(keyDir: string): Partial<Record<KeyName, { key: Uint8Array; at: number }[]>> {
  const out: Partial<Record<KeyName, { key: Uint8Array; at: number }[]>> = {};
  for (const f of readdirSync(keyDir).filter((x) => RETIRED.test(x)).sort().reverse()) {
    const [, name, at] = RETIRED.exec(f) as RegExpExecArray;
    if (!(KEY_NAMES as readonly string[]).includes(name as string)) continue;
    const key = readPublicKey(keyDir, f);
    if (key === undefined) {
      process.stderr.write(diagnosticLine('warn', 'key.retired_ignored', { file: f }));
      continue;
    }
    (out[name as KeyName] ??= []).push({ key, at: Number(at) });
  }
  return out;
}

/**
 * Rotates every one of the Sentinel's keys: each key's public half is kept (it still verifies what the key signed),
 * then a new key takes its place, written whole, made durable and renamed in. Returns each key's old and new id. A
 * state that still has the one `sentinel.key` of before Phase 10 cannot be rotated: start it afresh. Rotations are at
 * least ten minutes apart.
 */
export function rotateKeys(keyDir: string, now: () => number = Date.now): { readonly key: string; readonly retired: string; readonly current: string }[] {
  if (existsSync(join(keyDir, 'sentinel.key'))) throw new AasFailure('conflict.version_mismatch', 'This state has the single key of an older AAS, which cannot be rotated: start it afresh.', { keyDir });
  // The folder must hold a whole set of keys first (custodyFor refuses one that lost a key).
  custodyFor(keyDir);
  const when = now();
  const last = Math.max(0, ...readdirSync(keyDir).map((f) => RETIRED.exec(f)).filter((m) => m !== null).map((m) => Number(m[2])));
  if (when - last < ROTATION_INTERVAL_MS) throw new AasFailure('conflict.version_mismatch', 'The keys were rotated less than ten minutes ago: rotate again later.', { keyDir });
  // Every retired half is on the disk before any key is replaced.
  for (const k of KEY_NAMES) writePublicKey(keyDir, `sentinel-${k}-retired-${String(when).padStart(13, '0')}.pub`, publicKeyFromSeed(readKey(keyDir, `sentinel-${k}`)));
  syncKeyDirectory(keyDir);
  const out = KEY_NAMES.map((k) => {
    const oldPublic = publicKeyFromSeed(readKey(keyDir, `sentinel-${k}`));
    rmSync(join(keyDir, `sentinel-${k}-next.key`), { force: true });
    const seed = randomBytes(32);
    writeKey(keyDir, `sentinel-${k}-next`, seed);
    renameSync(join(keyDir, `sentinel-${k}-next.key`), join(keyDir, `sentinel-${k}.key`));
    return { key: k, retired: keyIdOf(oldPublic), current: keyIdOf(publicKeyFromSeed(seed)) };
  });
  syncKeyDirectory(keyDir);
  return out;
}

/** What the console may do in a project: start work, answer a routine request, or stop a group. */
export type ConsoleAct = 'start' | 'answer' | 'stop-group';

export async function startService(o: ServiceOptions): Promise<Service> {
  // In Standard mode (state in the Sentinel's folder, hands the agent host's) the Sentinel cannot enter the project
  // folder: it reads aas.yaml and writes the living file through the agent host, and keeps a copy refreshed each round.
  const hands = o.stateFile !== undefined ? o.hands : undefined;
  const real = hands === undefined ? realpathSync(o.projectDir) : await hands.realpath(o.projectDir);
  if (real === null) throw new AasFailure('usage.invalid_argument', 'There is no such folder.', {});
  const root = canonicalPath(real);
  const projectFile = join(root, PROJECT_FILE);
  let projectText = hands === undefined ? (existsSync(projectFile) ? readFileSync(projectFile, 'utf8') : null) : await hands.readFile(projectFile);
  if (projectText === null) throw new AasFailure('usage.invalid_argument', 'This folder is not a project: run aas init first.', {});
  const currentProject = (): ProjectFile => readProject(hands === undefined ? readFileSync(projectFile, 'utf8') : projectText ?? '');
  const project = readProject(projectText);
  const now = o.now ?? (() => timestamp(new Date().toISOString()));
  const stateFile = o.stateFile ?? join(root, '.aas', 'state.db');
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const db = open(stateFile);
  try {
    migrate(db, PROJECT_MIGRATIONS, { now: now() });
  } catch (e) {
    db.close();
    throw e;
  }
  const custody = custodyFor(o.keyDir);
  if (o.cluster !== undefined) {
    try {
      matchesMachineLog(db, o.cluster.machine, project.id, custody, root);
    } catch (e) {
      db.close();
      throw e;
    }
  }
  const installOptions = { db, custody, projectRoot: root, now };
  // Routine work needs no passkey (founder ruling, 2026-12-04): the person's decision is recorded at once, on the
  // leader, with the channel it came through. The channel is the entry point's: the control socket is the command
  // line's, the console's own path says console; nothing in a request can claim either.
  const decide = (id: string, decision: 'approve' | 'deny', channel: Channel): void => {
    sentinel.leaderWrite(() => {
      decideAsPerson(db, { request: id, decision, channel, at: now() });
    });
  };
  // A group from aas.yaml, or a goal for the agent to plan (decision log §73). With the project's grant and the model's
  // price in place it starts at once, as yours. A first start brings what it needs onto one page (decision log §84):
  // the grant, if there is none, and the model's price from this release's list, if none is approved; you approve
  // them all, the start with them, with one passkey.
  const start = (r: { readonly [k: string]: Json }, channel: Channel): Json => {
    const p = currentProject();
    // Work its agent could not do is refused here, with the fix, rather than started and failed at every attempt.
    if (p.agent !== undefined && (o.agent ?? ((name: string) => readAgentSetup(o.keyDir, name)))(p.agent.name) === undefined) {
      throw new AasFailure('usage.invalid_argument', `The agent ${p.agent.name} is not set up on this machine: connect it in the console’s setup (aas open), then start the work again.`, { agent: p.agent.name });
    }
    const needed: string[] = [];
    if (db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() === undefined) needed.push(requestGrant(db, p, root, now));
    const model = p.agent?.model;
    if (model !== undefined && priceOf(db, model) === undefined) {
      const asked = pendingRequests(db).find((x) => (x.subject as { ask?: string; model?: string }).ask === 'price' && (x.subject as { model?: string }).model === model);
      const listed = PRICE_LIST[model];
      if (asked !== undefined) needed.push(asked.id);
      else if (listed !== undefined) needed.push(requestPrice(db, p, { model, input: listed.input, output: listed.output, cacheWrite: listed.cacheWrite, cacheRead: listed.cacheRead, listed: PRICE_LIST_DATE }, now).request);
      else throw new AasFailure('usage.invalid_argument', `No price is approved for ${model}, and this release's price list does not have it: approve one first with aas price ${model} --input "…" --output "…".`, { model });
    }
    const started = requestStart(db, p, r.group, now, { ...(r.hours === undefined ? {} : { hours: r.hours }), ...(r.budget === undefined ? {} : { budget: r.budget }) });
    if (needed.length > 0) return { ...started, requests: [...needed, started.request], started: false };
    decide(started.request, 'approve', channel);
    return { ...started, requests: [started.request], started: true };
  };
  // Renewing or ending a group: ending only takes authority away, and a renewal with no new tools keeps the grants the
  // group has, so either is decided at once. A renewal that adds tools changes what the group may run: that is put to
  // you to approve with your passkey.
  const aboutGroup = (r: { readonly [k: string]: Json }, ask: 'renew' | 'end', channel: Channel): Json => {
    const id = askAboutGroup(db, project.id, r.group, ask, now, r.tools);
    if (ask === 'renew' && Array.isArray(r.tools) && r.tools.length > 0) return { request: id, group: r.group ?? null, decided: false };
    decide(id, 'approve', channel);
    return { request: id, group: r.group ?? null, decided: true };
  };
  // A routine request answered by the person (a goal's judgement, the agent's plan in an observe project): named whole
  // or by the start of its id. Only routine requests can be answered so; the database refuses any other.
  const answer = (r: { readonly [k: string]: Json }, channel: Channel): Json => {
    const decision = r.decision === 'approve' || r.decision === 'deny' ? r.decision : undefined;
    if (typeof r.request !== 'string' || r.request === '' || decision === undefined) throw new AasFailure('usage.invalid_argument', 'Name the request, and approve or deny it.', {});
    const named = r.request;
    const waiting = pendingRequests(db);
    // A start of an id must be long enough to mean one request the person has seen, never just its kind ("judge").
    if (!waiting.some((x) => x.id === named) && named.length < 12) throw new AasFailure('usage.invalid_argument', 'Give the request’s id, or at least its first 12 characters (aas feed lists them).', { request: named });
    const matches = waiting.some((x) => x.id === named) ? waiting.filter((x) => x.id === named) : waiting.filter((x) => x.id.startsWith(named));
    const [found] = matches;
    if (found === undefined) throw new AasFailure('usage.invalid_argument', `Nothing waiting starts with ${named}.`, { request: named });
    if (matches.length > 1) throw new AasFailure('usage.invalid_argument', `More than one request starts with ${named}: give more of its id.`, { request: named });
    // aas judge answers only a goal's judgement, so a plan or a start is never answered as one by mistake.
    if (r.ask !== undefined && (found.subject as { ask?: Json }).ask !== r.ask) throw new AasFailure('usage.invalid_argument', `${found.id} is not a goal waiting for your judgement: aas judge lists them.`, { request: found.id });
    decide(found.id, decision, channel);
    return { request: found.id, decided: decision };
  };
  const ops = {
    // A library file to install: verified and shown now, installed once you approve it (invariant 13).
    install: (r: { readonly [k: string]: Json }): Json => {
      if (typeof r.text !== 'string') throw new AasFailure('usage.invalid_argument', 'Give the library file\'s text.', {});
      const source = (r.source ?? { kind: 'file', path: 'stdin' }) as unknown as Source;
      const p = prepareInstall(installOptions, r.text, source);
      db.prepare('INSERT INTO pending_installs (request, text, source, at) VALUES (?, ?, ?, ?) ON CONFLICT(request) DO NOTHING').run(p.requestId, r.text, JSON.stringify(source), now());
      return { request: p.requestId, library: p.library.name, plan: p.plan as unknown as Json, endorsedBy: p.endorsedBy ?? null };
    },
    // aas.yaml's permissions, put to the human; the root grant is issued once approved.
    grant: (): Json => ({ request: requestGrant(db, currentProject(), root, now) }),
    // A model's price, put to the human; spend on the model is counted at it once approved (§80).
    price: (r: { readonly [k: string]: Json }): Json => requestPrice(db, currentProject(), r, now),
    // Starting work from the command line (start above).
    start: (r: { readonly [k: string]: Json }): Json => start(r, 'cli'),
    answer: (r: { readonly [k: string]: Json }): Json => answer(r, 'cli'),
    // The goals waiting for your judgement, each with Laya's second opinion on the same work, if it gave one (as a
    // whole percent: replies carry only integers).
    judge: (): Json => ({ waiting: pendingRequests(db).filter((r) => (r.subject as { ask?: string }).ask === 'judge').map((r) => {
      const sub = r.subject as { group: string; goal: string; work: string };
      const j = db.prepare("SELECT out_of_distribution AS ood, p_true_ppm AS ppm, engine_build AS build FROM judgements WHERE question = 'completion' AND json_extract(subject, '$.group') = ? AND json_extract(subject, '$.goal') = ? AND json_extract(subject, '$.work') = ? ORDER BY at DESC LIMIT 1")
        .get(sub.group, sub.goal, sub.work) as { ood: number; ppm: number | null; build: string } | undefined;
      return { request: r.id, group: sub.group, goal: sub.goal, view: r.view, laya: j === undefined ? null : j.ood === 1 ? { build: j.build, opinion: 'unsure' } : { build: j.build, opinion: 'met', percent: Math.round((j.ppm ?? 0) / 10_000) } };
    }) }),
    // Stops a group now, from the console or the command line: stopping only ever takes authority away, so it needs no
    // passkey (as aas stop does not). Its attempts are stopped at once.
    'stop-group': (r: { readonly [k: string]: Json }): Json => {
      const id = typeof r.group === 'string' ? r.group : '';
      const g = db.prepare('SELECT state FROM task_groups WHERE id = ?').get(id) as { state: string } | undefined;
      if (g === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such group.', { group: id });
      if (['succeeded', 'failed', 'ended', 'reaped'].includes(g.state)) throw new AasFailure('conflict.version_mismatch', 'That group has already ended.', { group: id });
      sentinel.leaderWrite(() => {
        endGroup(db, id, 'reaped', 'stopped_by_human', now());
      });
      return { stopped: id };
    },
    // Everything the console shows for this project, read only (docs/console-plan.md).
    'console-data': (): Json => consoleProject(db, currentProject()) as unknown as Json,
    groups: (): Json => ({ groups: db.prepare("SELECT id, parent, completion, state, deadline, lease_expires_at AS lease FROM task_groups ORDER BY id").all() as unknown as Json }),
    // Renewing or ending a group (aboutGroup above), acted on by the group runtime.
    renew: (r: { readonly [k: string]: Json }): Json => aboutGroup(r, 'renew', 'cli'),
    end: (r: { readonly [k: string]: Json }): Json => aboutGroup(r, 'end', 'cli'),
    doctor: (): Json => ({
      project: project.name, autonomy: project.autonomy, isolation: o.isolation ?? 'basic', engine: sentinel.engine?.build ?? null, helper: existsSync(o.helper),
      rootGrant: db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined, libraryFile: existsSync(living.path),
    }),
    'release-text': (r: { readonly [k: string]: Json }): Json => ({ text: releaseText(living.path, textOf(r.version)) }),
    publish: (r: { readonly [k: string]: Json }): Json => {
      const { path, personal } = publishRelease({ db, custody, now }, living.path, textOf(r.version), textOf(r.key), textOf(r.signature));
      return { path, personal: personal as unknown as Json };
    },
    library: (): Json => {
      const last = db.prepare('SELECT revision, at FROM library_revisions ORDER BY revision DESC LIMIT 1').get() as { revision: number; at: string } | undefined;
      return { path: living.path, revision: last?.revision ?? 0, at: last?.at ?? null };
    },
  };
  const sentinel = new Sentinel({ stateDir: o.stateDir, db, custody, helper: o.helper, platform: currentPlatform(), now, ops, projectName: project.name, projectId: project.id,
    ...(o.layaDir === undefined ? {} : { layaDir: o.layaDir }), ...(o.engine === undefined ? {} : { engine: o.engine }), ...(o.cluster === undefined ? {} : { cluster: o.cluster }), ...(o.isolation === undefined ? {} : { isolation: o.isolation }),
    ...(o.protectedRoots === undefined ? {} : { protectedRoots: o.protectedRoots }),
    ...(o.hands === undefined ? {} : { hands: o.hands }), ...(o.controlSocket === undefined ? {} : { controlSocket: o.controlSocket }) });
  const leases = new Leases({ db, custody, projectRoot: root, now, projectId: project.id });
  const work = new Work({
    sentinel, db, custody, projectRoot: root, platform: currentPlatform(), stateDir: o.stateDir, now, remote: hands !== undefined,
    agent: o.agent ?? ((name) => readAgentSetup(o.keyDir, name)),
    ...(o.engine === undefined || o.engine === null ? {} : { engine: o.engine }),
    ...(o.transport === undefined ? {} : { transport: o.transport }), ...(o.schedule === undefined ? {} : { schedule: o.schedule }),
    ...(o.adapters === undefined ? {} : { adapters: o.adapters }),
  });
  const runtime = new GroupRuntime({ sentinel, db, leases, supervisorOf: (g) => work.supervisorOf(g), now, projectRoot: root, custody });
  let livingSha: string | undefined;
  const files: LivingFiles | undefined = hands === undefined ? undefined : {
    sha256: () => livingSha,
    write: (path, text) => {
      livingSha = createHash('sha256').update(text).digest('hex');
      void writeThrough(path, text);
    },
  };
  // A write the agent host could not make leaves the file to be written again next round.
  async function writeThrough(path: string, text: string): Promise<void> {
    try {
      await hands?.writeFile(path, text);
    } catch {
      livingSha = undefined;
    }
  }
  const living = new LivingLibrary({ db, custody, projectRoot: root, name: project.name, requiresAas: o.requiresAas, licence: project.library.licence, now, ...(files === undefined ? {} : { files }) });
  const refresh = async (): Promise<void> => {
    if (hands === undefined) return;
    try {
      const [text, file] = await Promise.all([hands.readFile(projectFile), hands.readFile(living.path)]);
      if (text !== null) projectText = text;
      livingSha = file === null ? undefined : createHash('sha256').update(file).digest('hex');
    } catch {
      // Without the agent host the copies stay as they were; the next round tries again.
    }
  };
  await refresh();
  const stopRefresh = sentinel.onLeaderTick(() => {
    void refresh();
  });
  const stopLiving = living.attach(sentinel);
  // Each group that ends from now on is told to the person, once (decision log §84).
  let lastEnding = (db.prepare('SELECT COALESCE(MAX(rowid), 0) AS n FROM group_endings').get() as { n: number }).n;
  const stopNotices = o.notify === undefined ? () => undefined : sentinel.onLeaderTick(() => {
    for (const e of db.prepare('SELECT rowid AS n, group_id AS g, how FROM group_endings WHERE rowid > ? ORDER BY rowid').all(lastEnding) as { n: number; g: string; how: string }[]) {
      lastEnding = e.n;
      try {
        o.notify?.(`AAS: ${project.name}`, `${e.g} ${e.how === 'succeeded' ? 'succeeded' : e.how === 'failed' ? 'failed' : 'ended'}. aas feed says why.`);
      } catch {
        // A notice that cannot be shown changes nothing.
      }
    }
  });
  const stopInstalls = sentinel.onLeaderTick(() => {
    completeGrants(db, custody, root, () => currentProject(), now);
    completePrices(db, now);
    completeApproved(db, installOptions, (f) => sentinel.leaderWrite(f), now);
  });
  // The machine-level log: the newest signed audit checkpoint, whenever the log has moved on, and every revocation,
  // kept outside the project folder for the check above.
  const machine = o.cluster?.machine;
  const stopMachineLog = machine === undefined ? () => undefined : sentinel.onLeaderTick(() => {
    const head = db.prepare('SELECT seq FROM audit_entries ORDER BY seq DESC LIMIT 1').get() as { seq: number } | undefined;
    if (head !== undefined && head.seq > (projectAnchor(machine, project.id)?.headSeq ?? 0)) {
      recordAnchor(machine, project.id, checkpoint(db, custody, now()), now());
    }
    for (const r of db.prepare("SELECT contract, at FROM contract_status_changes WHERE status = 'revoked'").all() as { contract: string; at: string }[]) recordRevocation(machine, project.id, r.contract, r.at);
    // One passkey for the machine (§84): registered or revoked in any project, it reaches this one.
    sentinel.leaderWrite(() => sharePasskeys(machine, db, project.id, now()));
  });
  const close = async (): Promise<void> => {
    stopMachineLog();
    stopRefresh();
    stopInstalls();
    stopNotices();
    stopLiving();
    runtime.close();
    work.close();
    await sentinel.close();
    db.close();
  };
  let control: string;
  try {
    control = await sentinel.listen();
  } catch (e) {
    // A service that cannot listen (its socket taken by another node, say) leaves nothing open behind it.
    await close();
    throw e;
  }
  /**
   * Sharing the library from the machine's console (aas docs/console-plan.md, "Library"; lib1): what it holds and
   * the personal details found in it; the challenge for the exact release text; and the release endorsed with a
   * passkey, checked here against the console's origin, which the host gives (never the browser).
   */
  const consoleLibrary = (op: 'prep' | 'challenge' | 'publish', args: { readonly [k: string]: Json }, origin: string): Json => {
    if (op === 'prep') return releasePrep(living.path, custody) as unknown as Json;
    const version = textOf(args.version);
    if (op === 'challenge') return { ...releaseChallenge(living.path, version, custody), rpId: 'localhost', allow: passkeys(db).filter((p) => p.revokedAt === null).map((p) => p.id) };
    if (!/^http:\/\/localhost:\d{1,5}$/.test(origin)) throw new AasFailure('usage.invalid_argument', 'The console is on this machine.', {});
    const bytes = (x: Json | undefined, what: string): Buffer => {
      if (typeof x !== 'string' || !/^[A-Za-z0-9_-]{1,4096}$/.test(x)) throw new AasFailure('usage.invalid_argument', `The passkey's ${what} is missing or malformed.`, {});
      return Buffer.from(x, 'base64url');
    };
    const a = { credentialId: textOf(args.credentialId), authenticatorData: bytes(args.authenticatorData, 'authenticator data'), clientDataJSON: bytes(args.clientDataJSON, 'client data'), signature: bytes(args.signature, 'signature') };
    const { path, personal } = sentinel.leaderWrite(() => publishWithPasskey({ db, custody, now }, living.path, version, a, origin));
    return { path, personal: personal as unknown as Json };
  };
  // The console's own path, on the leader as the control socket's is: what it starts or answers is recorded as through
  // the console.
  const consoleAct = (op: ConsoleAct, args: { readonly [k: string]: Json }): Json => sentinel.leaderWrite(() => (op === 'start' ? start(args, 'console') : op === 'answer' ? answer(args, 'console') : ops['stop-group'](args)));
  return { sentinel, db, living, control, consoleData: () => consoleProject(db, currentProject()) as unknown as Json, consoleAct, consoleLibrary, consoleDiff: (attempt, path) => consoleDiff(db, attempt, path), close };
}

/**
 * The project's state must be the one the machine-level log last saw: its audit log must still hold the newest
 * checkpoint recorded outside the folder, and every revocation recorded there. A `.aas` restored from an older copy
 * (which would undo revocations) or replaced is not served (decision log §42 ruling 3).
 */
function matchesMachineLog(db: DatabaseSync, machine: DatabaseSync, project: string, custody: KeyCustody, root: string): void {
  const refuse = (what: string): never => {
    throw new AasFailure('integrity.hash_mismatch', `The project's state in ${root}/.aas is not the one this Sentinel last recorded (${what}): it was restored from an older copy or replaced, so it is not served.`, { project });
  };
  const anchor = projectAnchor(machine, project);
  if (anchor !== undefined) {
    try {
      verifyAudit(db, custody.verifyKeys('audit.checkpoint'), [anchor]);
    } catch {
      refuse('its audit log does not hold the newest checkpoint');
    }
  }
  const missing = projectRevocations(machine, project).filter((c) => db.prepare("SELECT 1 FROM contract_status_changes WHERE contract = ? AND status = 'revoked'").get(c) === undefined);
  if (missing.length > 0) refuse(`it is missing ${String(missing.length)} revocation(s)`);
}

const textOf = (v: Json | undefined): string => {
  if (typeof v !== 'string') throw new AasFailure('usage.invalid_argument', 'Expected text.', {});
  return v;
};

/**
 * A request to renew or end a group (the group runtime acts on the decision). A renewal may also let the group use
 * tools (an installed library's, say): renewal is the one moment its grants change (§26). Each is pinned by its content
 * hash now, so what you approve with your passkey is exactly the code the group may run.
 */
function askAboutGroup(db: DatabaseSync, projectId: string, group: Json | undefined, ask: 'renew' | 'end', now: () => Timestamp, tools: Json | undefined = []): string {
  if (typeof group !== 'string' || db.prepare("SELECT 1 FROM task_groups WHERE id = ? AND state NOT IN ('succeeded','failed','ended','reaped')").get(group) === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such group still going.', {});
  if (!Array.isArray(tools) || (ask === 'end' && tools.length > 0)) throw new AasFailure('usage.invalid_argument', 'Tools are added to a group when it renews.', {});
  const grants = tools.map((t) => {
    const ref = typeof t === 'string' ? parseToolRef(t) : undefined;
    const row = ref === undefined ? undefined : db.prepare("SELECT content_hash FROM manifest_versions WHERE kind = 'tool' AND lineage = ? AND version = ?").get(ref.lineage, ref.version) as { content_hash: string } | undefined;
    if (ref === undefined || row === undefined) throw new AasFailure('usage.invalid_argument', `There is no tool ${typeof t === 'string' ? t : 'by that name'} in this project (name it as lineage@version).`, {});
    return { lineage: ref.lineage, version: ref.version, contentHash: row.content_hash };
  });
  // Each tool is shown with the start of its code's hash, the code the approval pins.
  const adding = grants.length === 0 ? '' : `, and let it use ${grants.map((g) => `${g.lineage}@${String(g.version)} (code ${g.contentHash.slice(0, 12)})`).join(', ')}`;
  return addRequest(db, {
    id: `${ask}-${group}-${randomBytes(6).toString('hex')}`, projectId, subject: { group, ask, ...(grants.length === 0 ? {} : { grants }) },
    view: cleanView(`${ask === 'renew' ? 'Renew' : 'End'} the group ${group}${adding}?`), requestedBy: { human: true }, requestedAt: now(), preset: 'supervised',
  });
}

/** Installs each library you approved that is not installed yet; one whose project changed since is left, and said so. */
export function completeApproved(db: DatabaseSync, o: Parameters<typeof completeInstall>[0], leaderWrite: <T>(f: () => T) => T, now: () => Timestamp): string[] {
  const rows = db.prepare(`SELECT p.request, p.text, p.source FROM pending_installs p JOIN approvals a ON a.request = p.request
    WHERE a.decision = 'approve' AND NOT EXISTS (SELECT 1 FROM library_installs i WHERE i.approval = p.request)
      AND NOT EXISTS (SELECT 1 FROM handled_requests h WHERE h.request = p.request) ORDER BY p.at`).all() as { request: string; text: string; source: string }[];
  const done: string[] = [];
  for (const r of rows) {
    try {
      done.push(completeInstall({ ...o, leaderWrite }, r.text, JSON.parse(r.source) as Source).install);
    } catch (e) {
      // The project changed after you approved (another install, a narrowed grant): asked again, not installed.
      audited(db, now(), { event: 'library.install_stale', request: r.request, why: (e as Error).message }, () => {
        db.prepare('INSERT INTO handled_requests (request, at) VALUES (?, ?)').run(r.request, now());
      });
    }
  }
  return done;
}
