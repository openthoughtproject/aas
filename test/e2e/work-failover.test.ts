import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { initProject, writeProject } from '@aas/library';
import { addPasskey, approvePrice, open } from '@aas/store';
import { money } from '@aas/core';
import { startHost } from '@aas/service';
import { ask } from '../support/e2e.js';
import { inGroup, killGroups } from '../support/groups.ts';
import { NO_MODE_FILE } from '../support/mode.ts';

/**
 * Phase 11's proof: work started from aas.yaml survives the leader being killed mid-task. The leader runs in its own
 * process and is killed while its agent is working; another node takes over, stops what the dead one left, closes
 * its attempt as lost with the node, and runs the task again, to the group's success, with nothing recorded lost.
 */
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const dir = realpathSync(mkdtempSync('/tmp/aas-wf-'));
afterAll(() => {
  killGroups();
  rmSync(dir, { recursive: true, force: true });
});
const until = async (check: () => boolean | Promise<boolean>, ms = 30_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting');
};
const approve = (db: DatabaseSync, request: string): void => {
  const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(request) as { request_hash: string }).request_hash;
  db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(request, h, new Date().toISOString());
};

describe('work across a leader change', () => {
  it('finishes a task on the new leader after the old one is killed mid-task', { timeout: 120_000 }, async () => {
    const state = join(dir, 'state');
    const keys = join(dir, 'keys');
    // The first attempt marks that it started, then works for a long time; the next one finishes at once.
    const script = 'if [ -f src/started ]; then echo again > src/done.txt; else : > src/started; sleep 61; fi';
    const leader = inGroup(spawn(process.execPath, ['--no-warnings', join(import.meta.dirname, 'fixtures', 'work-node.mjs'), state, keys, helper, 'na', script], { stdio: ['ignore', 'pipe', 'inherit'], detached: true }));
    await new Promise<void>((resolve) => leader.stdout.once('data', () => resolve()));
    const standIn = { name: 'stand-in', api: 'openai-chat' as const, installRoots: () => [], configure: () => ({ args: ['-c', script], env: {} }) };
    const follower = await startHost({ stateDir: state, keyDir: keys, helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, node: 'nb', tickMs: 50, leaseTtlMs: 400, supervised: true,
      work: { adapters: { opencode: standIn }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api: 'openai-chat' } }) } });
    try {
      const project = join(dir, 'slow');
      mkdirSync(join(project, 'src'), { recursive: true });
      const p = initProject(project, { name: 'slow', commitLibrary: true });
      writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, agent: { name: 'opencode', model: 'm' },
        groups: [{ id: 'slow', purpose: 'Do it slowly', completion: 'terminal', hours: 1, budget: '1 USD',
          goals: [{ id: 'done', statement: 'It is done', check: { program: '/bin/sh', args: ['-c', 'test -f src/done.txt'] } }], tasks: [{ id: 'work', purpose: 'Do the work', criteria: ['done'] }] }] }));
      expect(await ask(join(state, 'host.sock'), { id: '1', op: 'add', root: project })).toMatchObject({ ok: true, data: { running: true } });
      const control = join(state, 'p', '1', 'control.sock');
      const db = open(join(project, '.aas', 'state.db'));
      addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      approvePrice(db, { model: 'm', inputPerMTok: money(0n, 'USD'), outputPerMTok: money(0n, 'USD') }, 'test', new Date().toISOString() as never);
      approve(db, ((await ask(control, { id: '1', op: 'grant' })) as { data: { request: string } }).data.request);
      await until(() => db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
      // Started at once, with no passkey: the grant and the price are in place.
      expect(await ask(control, { id: '2', op: 'start', group: 'slow' })).toMatchObject({ ok: true, data: { started: true } });
      // The leader's agent is at work: kill the leader.
      await until(() => existsSync(join(project, 'src', 'started')));
      expect(spawnSync('pgrep', ['-f', 'sleep 61']).stdout.toString().trim()).not.toBe('');
      leader.kill('SIGKILL');
      await new Promise<void>((resolve) => leader.on('close', () => resolve()));
      // The follower leads, closes the lost attempt, and runs the task again to the end.
      await until(() => existsSync(join(project, 'src', 'done.txt')), 60_000);
      expect(readFileSync(join(project, 'src', 'done.txt'), 'utf8')).toBe('again\n');
      const attempts = db.prepare("SELECT id, outcome FROM attempts WHERE task = 'slow-1.work' ORDER BY number").all() as { id: string; outcome: string | null }[];
      expect(attempts.length).toBe(2);
      expect(attempts[0]?.outcome).toBe('reaped');
      const events = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; attempt?: string });
      expect(events.some((e) => e.event === 'attempt.lost_with_node' && e.attempt === attempts[0]?.id)).toBe(true);
      // Nothing of the first attempt runs on: its long sleep was stopped with its node's group.
      // (On Linux the agent's keeper dies with its node and the sleep outlives it, reparented: the group is still stopped.)
      await until(() => spawnSync('pgrep', ['-f', 'sleep 61']).stdout.toString().trim() === '');
      // The goal is checked and judged; the group succeeds on the new leader.
      await until(() => db.prepare("SELECT 1 FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() !== undefined, 60_000);
      // Judged by the person, with no passkey.
      const judge = (db.prepare("SELECT id FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() as { id: string }).id;
      expect(await ask(control, { id: '4', op: 'answer', request: judge, decision: 'approve', ask: 'judge' })).toMatchObject({ ok: true, data: { request: judge, decided: 'approve' } });
      await until(() => (db.prepare("SELECT state FROM task_groups WHERE id = 'slow-1'").get() as { state: string }).state === 'succeeded');
      expect(await ask(control, { id: '3', op: 'status' })).toMatchObject({ ok: true, data: { node: 'nb', leader: true } });
      db.close();
    } finally {
      leader.kill('SIGKILL');
      await follower.close();
    }
  });
});
