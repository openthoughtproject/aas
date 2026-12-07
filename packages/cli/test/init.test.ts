import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { startHost } from '@aas/service';
import { readStdin, run } from '../src/main.js';
import { libraryJson, readProject, signLibrary, writeProject, writeYaml } from '@aas/library';
import { generateKeyPair, seedCustody } from '@aas/core';
import { addPasskey } from '@aas/store';
import { Readable } from 'node:stream';
import { NO_MODE_FILE } from '../../../test/support/mode.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-cli-init-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } }, out, err };
}

describe('aas init', () => {
  it('makes a folder a project, saying what it did', async () => {
    const folder = join(dir, 'a');
    mkdirSync(folder);
    const { io, out } = capture();
    expect(await run(['init', '--name', 'novelist', '--commit-library', 'no', '--dir', folder, '--state-dir', join(dir, 'no-sentinel')], io)).toBe(0);
    expect(out.join('')).toBe('This folder is now the project novelist (supervised). Its living library file will be kept out of git.\nThe Sentinel is not running: start aas-sentinel, then run aas init here again so it serves this project.\n');
    expect(readFileSync(join(folder, 'aas.yaml'), 'utf8')).toContain('name: "novelist"');
  });

  it('answers in JSON, and refuses what it cannot do with a reason and an exit code', async () => {
    const folder = join(dir, 'b');
    mkdirSync(folder);
    const ok = capture();
    expect(await run(['init', '--name', 'b', '--commit-library', 'yes', '--autonomy', 'observe', '--licence', 'MIT', '--dir', folder, '--state-dir', join(dir, 'no-sentinel'), '--json'], ok.io)).toBe(0);
    expect(JSON.parse(ok.out.join(''))).toMatchObject({ ok: true, data: { name: 'b', autonomy: 'observe', library: { commitToGit: true, licence: 'MIT' } } });
    const again = capture();
    expect(await run(['init', '--name', 'b', '--commit-library', 'yes', '--dir', folder, '--state-dir', join(dir, 'no-sentinel'), '--json'], again.io)).not.toBe(0);
    expect(JSON.parse(again.out.join(''))).toMatchObject({ ok: false, error: { code: 'conflict.version_mismatch' } });
    // Without --name or --commit-library: named after its folder, its living library kept out of git.
    const plain = join(dir, 'My Notes!');
    mkdirSync(plain);
    const defaults = capture();
    expect(await run(['init', '--dir', plain, '--state-dir', join(dir, 'no-sentinel')], defaults.io)).toBe(0);
    expect(defaults.out.join('')).toContain('This folder is now the project my-notes (supervised). Its living library file will be kept out of git.');
    const odd = join(dir, '!!!');
    mkdirSync(odd);
    expect(await run(['init', '--dir', odd, '--state-dir', join(dir, 'no-sentinel')], capture().io)).toBe(2);
    for (const args of [['init', '--name', 'c', '--commit-library', 'maybe'], ['init', '--name', 'c', '--commit-library', 'no', '--autonomy', 'wild']]) {
      const bad = capture();
      expect(await run(args, bad.io)).toBe(2);
      expect(bad.err.join('')).toMatch(/^aas: .*\(usage\.invalid_argument\)\n$/);
    }
  });
});

describe('aas init with the machine\'s Sentinel running', () => {
  it('asks it to serve the project, only that when run again, and commands then find the project from any folder in it', { timeout: 30_000 }, async () => {
    // /tmp, not the platform's deep temporary folder: socket paths have a small limit.
    const short = realpathSync(mkdtempSync('/tmp/aas-cli-host-'));
    const state = join(short, 's');
    const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
    const host = await startHost({ stateDir: state, keyDir: join(short, 'k'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50 });
    try {
      const novel = join(short, 'novel');
      mkdirSync(novel);
      const made = capture();
      expect(await run(['init', '--name', 'novel', '--commit-library', 'yes', '--dir', novel, '--state-dir', state], made.io)).toBe(0);
      // A first project on a machine with no passkey yet gives the link to register one.
      expect(made.out.join('')).toMatch(/^This folder is now the project novel \(supervised\)\. Its living library file will be committed to git\.\nThe Sentinel serves this project\.\nRegister your passkey, once for this machine \(the link works once\):\nhttp:\/\/localhost:\d+\/register\?t=[A-Za-z0-9_-]{43}\nNext: run aas setup to set up your agent\.\n$/);
      const again = capture();
      expect(await run(['init', '--name', 'novel', '--commit-library', 'yes', '--dir', novel, '--state-dir', state, '--json'], again.io)).toBe(0);
      expect(JSON.parse(again.out.join(''))).toMatchObject({ ok: true, data: { created: false, served: { running: true, state: join(state, 'p', '1') } } });
      const quiet = capture();
      expect(await run(['init', '--name', 'novel', '--commit-library', 'yes', '--dir', novel, '--state-dir', state], quiet.io)).toBe(0);
      // Run again, it only asks the Sentinel to serve it (and offers the passkey link while there is still none).
      expect(quiet.out.join('')).toMatch(/^The Sentinel serves this project\.\nRegister your passkey/);

      mkdirSync(join(novel, 'src', 'ch1'), { recursive: true });
      const status = capture();
      expect(await run(['status', '--dir', join(novel, 'src', 'ch1'), '--state-dir', state, '--json'], status.io)).toBe(0);
      expect(JSON.parse(status.out.join(''))).toMatchObject({ ok: true, data: { attempts: [] } });
      const outside = capture();
      expect(await run(['status', '--dir', short, '--state-dir', state], outside.io)).toBe(2);
      expect(outside.err.join('')).toContain('not in a project this Sentinel serves');

      // A project whose state cannot be made is registered, and said not to be running.
      const broken = join(short, 'broken');
      mkdirSync(broken);
      writeFileSync(join(broken, '.aas'), 'in the way');
      const sick = capture();
      expect(await run(['init', '--name', 'broken', '--commit-library', 'no', '--dir', broken, '--state-dir', state], sick.io)).toBe(0);
      expect(sick.out.join('')).toMatch(/\nThe Sentinel could not start this project: .+\n$/);

      // Stop reaches every project the Sentinel serves.
      const other = join(short, 'other');
      mkdirSync(other);
      expect(await run(['init', '--name', 'other', '--commit-library', 'no', '--dir', other, '--state-dir', state], capture().io)).toBe(0);
      const stop = capture();
      expect(await run(['stop', '--state-dir', state, '--json'], stop.io)).toBe(0);
      expect(JSON.parse(stop.out.join(''))).toMatchObject({ ok: true, data: { stopped: 0, nodes: 1 } });
    } finally {
      await host.close();
      rmSync(short, { recursive: true, force: true });
    }
  });
});

describe('a project through its life', () => {
  it('is served again where it moved, started afresh with a new identity, and removed for good', { timeout: 60_000 }, async () => {
    const short = realpathSync(mkdtempSync('/tmp/aas-cli-life-'));
    const state = join(short, 's');
    const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
    const host = await startHost({ stateDir: state, keyDir: join(short, 'k'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50 });
    const at = (dir: string, ...args: string[]) => ['--dir', dir, '--state-dir', state, ...args];
    try {
      const first = join(short, 'first');
      mkdirSync(first);
      expect(await run(['init', '--name', 'life', '--commit-library', 'yes', ...at(first)], capture().io)).toBe(0);
      const id = (readFileSync(join(first, 'aas.yaml'), 'utf8').match(/id: "([^"]+)"/) ?? [])[1];

      // Moved: run where it now is, it is served from there, under the same identity.
      const moved = join(short, 'moved');
      renameSync(first, moved);
      const there = capture();
      expect(await run(['init', '--name', 'life', '--commit-library', 'yes', ...at(moved, '--json')], there.io)).toBe(0);
      expect(JSON.parse(there.out.join(''))).toMatchObject({ ok: true, data: { created: false, served: { id, root: moved, running: true } } });

      // Starting afresh needs the Basic-mode state out of the way, and the folder keeps its project when refused.
      const before = readFileSync(join(moved, 'aas.yaml'), 'utf8');
      const blocked = capture();
      expect(await run(['init', '--afresh', ...at(moved)], blocked.io)).toBe(6);
      expect(blocked.err.join('')).toContain('needs this folder\'s .aas gone');
      expect(readFileSync(join(moved, 'aas.yaml'), 'utf8')).toBe(before);
      renameSync(join(moved, '.aas'), join(short, 'old-state'));
      const fresh = capture();
      expect(await run(['init', '--afresh', ...at(moved)], fresh.io)).toBe(0);
      expect(fresh.out.join('')).toBe('This folder is now a new project; the old one is never served again.\nThe Sentinel serves this project.\n');
      expect(readFileSync(join(moved, 'aas.yaml'), 'utf8')).not.toContain(id ?? 'none');
      // The old identity is never served again, wherever its aas.yaml turns up.
      const ghost = join(short, 'ghost');
      mkdirSync(ghost);
      writeFileSync(join(ghost, 'aas.yaml'), before);
      const refused = capture();
      expect(await run(['init', '--name', 'life', '--commit-library', 'yes', ...at(ghost)], refused.io)).toBe(6);
      expect(refused.err.join('')).toContain('was started afresh');

      // Removed: only when asked plainly; then never served again.
      const unsure = capture();
      expect(await run(['remove', ...at(moved)], unsure.io)).toBe(2);
      expect(unsure.err.join('')).toContain('--yes');
      const removed = capture();
      expect(await run(['remove', '--yes', ...at(moved)], removed.io)).toBe(0);
      expect(removed.out.join('')).toBe(`The Sentinel no longer serves the project in ${moved}, and never will again under its identity. Its folder is as it was.\n`);
      const back = capture();
      expect(await run(['init', '--name', 'life', '--commit-library', 'yes', ...at(moved, '--json')], back.io)).toBe(6);
      expect(JSON.parse(back.out.join(''))).toMatchObject({ ok: false, error: { code: 'conflict.version_mismatch', message: expect.stringContaining('was removed') as unknown } });
    } finally {
      await host.close();
    }
    // Without the Sentinel nothing is started afresh, and aas.yaml is untouched.
    const alone = capture();
    expect(await run(['init', '--afresh', '--dir', join(short, 'moved'), '--state-dir', join(short, 'none')], alone.io)).toBe(5);
    expect(alone.err.join('')).toContain('The Sentinel is not running');
    rmSync(short, { recursive: true, force: true });
  });
});

describe('aas agent and aas start', () => {
  it('sets an agent up with its key from standard input, and asks to start a group only once there is one to start', { timeout: 30_000 }, async () => {
    const short = realpathSync(mkdtempSync('/tmp/aas-cli-start-'));
    const state = join(short, 's');
    const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
    const host = await startHost({ stateDir: state, keyDir: join(short, 'k'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50 });
    try {
      const set = capture();
      mkdirSync(join(short, 'codex', 'bin'), { recursive: true });
      writeFileSync(join(short, 'codex', 'bin', 'codex'), '#!/bin/sh\n', { mode: 0o755 });
      expect(await run(['agent', 'codex', '--binary', join(short, 'codex', 'bin', 'codex'), '--url', 'https://api.example.com/v1', '--state-dir', state], set.io, process.env, process.platform, () => Promise.resolve('sk-from-stdin\n'))).toBe(0);
      expect(set.out.join('')).toBe(`The agent codex is set up on this machine. Its install folder, ${join(short, 'codex')}, is readable to it in its sandbox.\n`);
      expect(readFileSync(join(short, 'k', 'agents', 'codex.json'), 'utf8')).toContain('sk-from-stdin');
      // A project made now names the agent, with the model aas setup would have given it.
      const unnamed = join(short, 'unnamed');
      mkdirSync(unnamed);
      expect(await run(['init', '--dir', unnamed, '--state-dir', state], capture().io)).toBe(0);
      expect(readFileSync(join(unnamed, 'aas.yaml'), 'utf8')).toContain('name: "codex"');
      // aas setup: the agent already set up is left alone, and nothing else is set up without a key typed for it.
      const setUp = capture();
      expect(await run(['setup', '--state-dir', state], setUp.io, process.env, process.platform, undefined, () => Promise.resolve(''))).toBe(0);
      expect(setUp.out.join('')).toContain('Codex is set up.');
      expect(setUp.out.join('')).toContain('aas init');
      const setUpJson = capture();
      expect(await run(['setup', '--json', '--state-dir', state], setUpJson.io, process.env, process.platform, undefined, () => Promise.resolve(''))).toBe(0);
      expect(setUpJson.out.join('')).toContain('"ok":true');
      expect(await run(['setup', '--state-dir', join(short, 'none')], capture().io)).toBe(5);
      // With a default model given, a new project names this agent and model in its aas.yaml.
      expect(await run(['agent', 'codex', '--binary', join(short, 'codex', 'bin', 'codex'), '--url', 'https://api.example.com/v1', '--model', 'gpt-5.6-sol', '--state-dir', state], capture().io, process.env, process.platform, () => Promise.resolve('sk-from-stdin\n'))).toBe(0);
      const named = join(short, 'named');
      mkdirSync(named);
      const madeNamed = capture();
      expect(await run(['init', '--dir', named, '--state-dir', state], madeNamed.io)).toBe(0);
      expect(madeNamed.out.join('')).toContain('Its agent is codex, using gpt-5.6-sol.');
      expect(readFileSync(join(named, 'aas.yaml'), 'utf8')).toContain('model: "gpt-5.6-sol"');
      // A first start there, with no grant and no price yet: all three on one page, and aas approve finds them all.
      const firstStart = capture();
      expect(await run(['start', 'Tidy the notes', '--dir', named, '--state-dir', state], firstStart.io)).toBe(0);
      expect(firstStart.out.join('')).toMatch(/^Asked to start goal-1, with the grant and prices it needs first\. Approve them together with your passkey/);
      const all = capture();
      expect(await run(['approve', '--dir', named, '--state-dir', state], all.io)).toBe(0);
      expect(all.out.join('')).toMatch(/^3 requests to decide together\. Open this link/);
      // At a terminal, the link is opened in the browser too; with --no-open, or in JSON, it is only printed.
      const { browser } = await import('../src/main.js');
      const opened: string[] = [];
      const real = browser.open;
      browser.open = (url) => { opened.push(url); };
      const tty = capture();
      const ttyIo = { stdout: Object.assign(tty.io.stdout, { isTTY: true }), stderr: tty.io.stderr };
      try {
        expect(await run(['approve', '--dir', named, '--state-dir', state], ttyIo, { ...process.env, AAS_NO_BROWSER: undefined })).toBe(0);
        expect(await run(['approve', '--no-open', '--dir', named, '--state-dir', state], ttyIo, { ...process.env, AAS_NO_BROWSER: undefined })).toBe(0);
      } finally {
        browser.open = real;
      }
      expect(opened).toHaveLength(1);
      expect(opened[0]).toMatch(/^http:\/\/localhost:\d+\/approve\?t=/);
      // aas open, from any folder: the console for the whole machine, showing each project with what waits in it.
      const machineConsole = capture();
      expect(await run(['open', '--json', '--state-dir', state], machineConsole.io)).toBe(0);
      const consoleUrl = (JSON.parse(machineConsole.out.join('')) as { data: { url: string } }).data.url;
      expect(consoleUrl).toMatch(/^http:\/\/localhost:\d+\/console\?t=/);
      const entry = await fetch(consoleUrl, { redirect: 'manual' });
      const consoleSession = (entry.headers.get('location') ?? '').split('#s=')[1] ?? '';
      const consoleData = await (await fetch(new URL('/data', consoleUrl), { headers: { 'x-aas-session': consoleSession } })).json() as { data: { machine: { agents: { name: string }[] }; projects: { project: { name: string }; pending: unknown[] }[] } };
      expect(consoleData.data.machine.agents.map((a) => a.name)).toContain('codex');
      expect(consoleData.data.projects.find((x) => x.project.name === 'named')?.pending).toHaveLength(3);
      expect((await fetch(new URL('/console', consoleUrl), { headers: { 'x-aas-session': consoleSession } })).status).toBe(200);
      // Deciding from the console: the project gives the challenge; an answer from no registered passkey is refused.
      const consoleOrigin = new URL(consoleUrl).origin;
      const namedProject = consoleData.data.projects.find((x) => x.project.name === 'named') as unknown as { project: { id: string }; pending: { id: string }[] };
      const ask2 = (path: string, body: object) => fetch(new URL(path, consoleUrl), { method: 'POST', headers: { 'x-aas-session': consoleSession, origin: consoleOrigin, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() as { ok: boolean; data?: { challenge: string }; error?: { message: string } } }));
      const pick = { project: namedProject.project.id, requestIds: namedProject.pending.map((x) => x.id), decision: 'approve' };
      expect((await ask2('/challenge', pick)).body.data?.challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect((await ask2('/decide', { ...pick, credentialId: 'nobody', authenticatorData: '', clientDataJSON: '', signature: '' })).body.ok).toBe(false);
      expect((await ask2('/challenge', { ...pick, project: 'no-such-project' })).body.error?.message).toContain('not running here');
      // At a terminal, aas open also opens the console in the browser.
      const { browser: opener } = await import('../src/main.js');
      const shown: string[] = [];
      const realOpen = opener.open;
      opener.open = (u) => { shown.push(u); };
      const term = capture();
      try {
        expect(await run(['open', '--state-dir', state], { stdout: Object.assign(term.io.stdout, { isTTY: true }), stderr: term.io.stderr }, { ...process.env, AAS_NO_BROWSER: undefined })).toBe(0);
      } finally {
        opener.open = realOpen;
      }
      expect(shown[0]).toMatch(/\/console\?t=/);
      const byPrefix = capture();
      expect(await run(['approve', 'grant-', '--dir', named, '--state-dir', state], byPrefix.io)).toBe(0);
      expect(byPrefix.out.join('')).toMatch(/^Open this link in your browser/);
      const missing = capture();
      expect(await run(['agent', 'codex', '--state-dir', state], missing.io, process.env, process.platform, () => Promise.resolve('x'))).toBe(2);
      expect(missing.err.join('')).toContain('--binary <path> --url <https url>');
      // Rotating the Sentinel's keys: only when said plainly.
      const unsure = capture();
      expect(await run(['rotate-keys', '--state-dir', state], unsure.io)).toBe(2);
      expect(unsure.err.join('')).toContain('--yes');
      const rotated = capture();
      expect(await run(['rotate-keys', '--yes', '--json', '--state-dir', state], rotated.io)).toBe(0);
      expect(JSON.parse(rotated.out.join(''))).toMatchObject({ ok: true, data: { rotated: expect.arrayContaining([expect.objectContaining({ key: 'contract' })]) as unknown } });
      const novel = join(short, 'novel');
      mkdirSync(novel);
      expect(await run(['init', '--name', 'novel', '--commit-library', 'yes', '--dir', novel, '--state-dir', state], capture().io)).toBe(0);
      const early = capture();
      expect(await run(['start', 'tidy', '--dir', novel, '--state-dir', state], early.io)).toBe(2);
      expect(early.err.join('')).toContain('aas.yaml has no group called tidy');
      // With a group written, a grant you approved and an agent named, it asks you to start it.
      const p = readProject(readFileSync(join(novel, 'aas.yaml'), 'utf8'));
      writeFileSync(join(novel, 'aas.yaml'), writeProject({ ...p, agent: { name: 'codex', model: 'gpt-5.6-sol' }, groups: [{ id: 'tidy', purpose: 'Tidy it', completion: 'terminal', hours: 1, budget: '1 USD', goals: [{ id: 'g', statement: 'Tidy' }], tasks: [{ id: 't', purpose: 'Tidy src', criteria: ['g'] }] }] }));
      const grant = capture();
      expect(await run(['grant', '--dir', novel, '--state-dir', state, '--json'], grant.io)).toBe(0);
      const request = (JSON.parse(grant.out.join('')) as { data: { request: string } }).data.request;
      const db = host.services.get(p.id)?.db;
      if (db === undefined) throw new Error('not served');
      addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(request) as { request_hash: string }).request_hash;
      db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(request, h, new Date().toISOString());
      for (let i = 0; i < 200 && db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() === undefined; i += 1) await new Promise((r) => setTimeout(r, 25));
      const asked = capture();
      expect(await run(['start', 'tidy', '--dir', novel, '--state-dir', state], asked.io)).toBe(0);
      // The model has no approved price: this release's price list suggests one, on the same page as the start.
      expect(asked.out.join('')).toMatch(/^Asked to start tidy-1, with what it needs first\. Approve them together with your passkey \(the link works once\):\nhttp:\/\/localhost:\d+\/approve\?t=[A-Za-z0-9_-]{43}\n$/);
      const suggested = db.prepare("SELECT json_extract(body, '$.view') AS v FROM approval_requests WHERE id LIKE 'price-%'").get() as { v: string };
      expect(suggested.v).toContain('Input: 4.00 USD per million tokens. Output: 20.00 USD per million tokens.');
      expect(suggested.v).toContain("Suggested by this release's price list of 2026-11-26");
      const goal = capture();
      expect(await run(['start', 'Tidy the whole thing', '--hours', '3', '--budget', '2 USD', '--dir', novel, '--state-dir', state, '--json'], goal.io)).toBe(0);
      expect(JSON.parse(goal.out.join(''))).toMatchObject({ ok: true, data: { group: 'goal-1' } });
    } finally {
      await host.close();
      rmSync(short, { recursive: true, force: true });
    }
  });
});

describe('aas unpack and aas pack', () => {
  it('lays a library out as files and packs it back byte for byte, never overwriting anything', async () => {
    const short = realpathSync(mkdtempSync(join(tmpdir(), 'aas-cli-pack-')));
    try {
      const custody = seedCustody(generateKeyPair().privateKey);
      const body = { format: 'aas-library/1' as const, name: 'novelist', revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [],
        manifests: [{ kind: 'tool' as const, name: 'fmt', version: 2, need: 'required' as const, why: 'Formats', description: 'Formats chapters', declared: { files: { read: ['.'], write: ['chapters'] }, network: { mode: 'off' as const }, commands: [], credentials: [] }, source: { language: 'node' as const, entrypoint: 'main.js', files: { 'main.js': 'console.log(1);\n' } } }] };
      const file = join(short, 'novelist.library.yaml');
      writeFileSync(file, writeYaml(libraryJson(signLibrary(body, custody))));
      const quiet = capture();
      expect(await run(['unpack', file, '--out', join(short, 'json-folder'), '--json'], quiet.io)).toBe(0);
      expect(JSON.parse(quiet.out.join(''))).toMatchObject({ ok: true, data: { files: 1 } });
      const unpacked = capture();
      expect(await run(['unpack', file, '--out', join(short, 'folder')], unpacked.io)).toBe(0);
      expect(unpacked.out.join('')).toBe(`Unpacked into ${join(short, 'folder')}: library.yaml and 1 tool file(s) under files/.\n`);
      expect(readFileSync(join(short, 'folder', 'files', 'fmt@2', 'main.js'), 'utf8')).toBe('console.log(1);\n');
      const packed = capture();
      expect(await run(['pack', join(short, 'folder'), '--out', join(short, 'again.library.yaml'), '--json'], packed.io)).toBe(0);
      expect(readFileSync(join(short, 'again.library.yaml'), 'utf8')).toBe(readFileSync(file, 'utf8'));
      const plain = capture();
      expect(await run(['pack', join(short, 'folder'), '--out', join(short, 'third.library.yaml')], plain.io)).toBe(0);
      expect(plain.out.join('')).toBe(`Packed into ${join(short, 'third.library.yaml')}, exactly as it was signed.\n`);
      for (const args of [['unpack', file], ['pack', join(short, 'folder')], ['pack', join(short, 'folder'), '--out', file], ['unpack', file, '--out', join(short, 'folder')]]) {
        const bad = capture();
        expect(await run(args, bad.io)).toBe(2);
      }
      // An edited file is refused, with how to change a library.
      writeFileSync(join(short, 'folder', 'files', 'fmt@2', 'main.js'), 'console.log(2);\n');
      const edited = capture();
      expect(await run(['pack', join(short, 'folder'), '--out', join(short, 'edited.library.yaml')], edited.io)).toBe(2);
      expect(edited.err.join('')).toContain('aas publish');
    } finally {
      rmSync(short, { recursive: true, force: true });
    }
  });
});

describe('a secret on standard input', () => {
  it('is read whole, whatever pieces it comes in', async () => {
    expect(await readStdin(Readable.from([Buffer.from('sk-'), 'abc', Buffer.from('\n')]))).toBe('sk-abc\n');
  });
});

describe('aas on Windows', () => {
  it('says the platform is unsupported, with a reason code, and still answers version and help', async () => {
    const no = capture();
    expect(await run(['status', '--json'], no.io, {}, 'win32')).toBe(5);
    expect(JSON.parse(no.out.join(''))).toMatchObject({ ok: false, error: { code: 'unavailable.sandbox', message: 'AAS is not supported on this platform: it has no sandbox for Windows yet.' } });
    const v = capture();
    expect(await run(['--version'], v.io, {}, 'win32')).toBe(0);
  });
});
