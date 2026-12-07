import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { money, timestamp } from '@aas/core';
import { initProject, writeProject } from '@aas/library';
import { addPasskey, approvePrice, open } from '@aas/store';
import { startHost } from '@aas/service';
import { ask } from '../support/e2e.js';
import { inGroup, killGroups } from '../support/groups.ts';
import { NO_MODE_FILE } from '../support/mode.ts';
import { WORK_AGENTS, agentModel } from '../support/work-agents.ts';

/**
 * Phase 11's proof with real agents (each where its executable is named, as in the Linux VM): a task started from
 * aas.yaml runs as the real boxed agent on the leader, which is killed while the agent is at work; the new leader runs
 * the task again with the same agent, to the group's success.
 */
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
// Each test makes its own folder: every test here is skipped unless a real agent is named, and a skipped file never
// runs afterAll, so a folder made at load would be left behind on every run.
afterAll(() => {
  killGroups();
});
const until = async (check: () => boolean | Promise<boolean>, ms = 60_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting');
};
const approve = (db: DatabaseSync, request: string): void => {
  const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(request) as { request_hash: string }).request_hash;
  db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(request, h, new Date().toISOString());
};

for (const agent of WORK_AGENTS) {
  const binary = process.env[agent.env];
  describe.skipIf(binary === undefined)(`work across a leader change with a real ${agent.name}`, () => {
    it('finishes the task on the new leader after the old one is killed while the agent works', { timeout: 300_000 }, async () => {
      const root = realpathSync(mkdtempSync('/tmp/aas-wfa-'));
      onTestFinished(() => {
        rmSync(root, { recursive: true, force: true });
      });
      const state = join(root, 's');
      const keys = join(root, 'k');
      const project = join(root, 'p');
      mkdirSync(join(project, 'src'), { recursive: true });
      const fixture = join(import.meta.dirname, 'fixtures', 'work-node-agent.ts');
      const leader = inGroup(spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', fixture, state, keys, helper, 'na', agent.name, binary ?? '', project], { stdio: ['ignore', 'pipe', 'inherit'], detached: true }));
      await new Promise<void>((resolve) => leader.stdout.once('data', () => resolve()));
      const { api, transport } = agentModel(agent.name, project);
      const follower = await startHost({ stateDir: state, keyDir: keys, helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, node: 'nb', tickMs: 50, leaseTtlMs: 400, supervised: true,
        work: { transport, agent: () => ({ binary: binary ?? '', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api } }) } });
      try {
        const p = initProject(project, { name: 'slow', commitLibrary: true });
        writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, agent: { name: agent.name as 'codex', model: 'scripted' },
          groups: [{ id: 'slow', purpose: 'Do it', completion: 'terminal', hours: 1, budget: '1 USD',
            goals: [{ id: 'done', statement: 'It is done', check: { program: '/bin/sh', args: ['-c', 'test -f src/done.txt'] } }], tasks: [{ id: 'work', purpose: 'Do the work', criteria: ['done'] }] }] }));
        expect(await ask(join(state, 'host.sock'), { id: '1', op: 'add', root: project })).toMatchObject({ ok: true, data: { running: true } });
        const control = join(state, 'p', '1', 'control.sock');
        const db = open(join(project, '.aas', 'state.db'));
        addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, timestamp(new Date().toISOString()));
        // The scripted model costs nothing, at a price you approved.
        approvePrice(db, { model: 'scripted', inputPerMTok: money(0n, 'USD'), outputPerMTok: money(0n, 'USD') }, 'human', timestamp(new Date().toISOString()));
        approve(db, ((await ask(control, { id: '1', op: 'grant' })) as { data: { request: string } }).data.request);
        await until(() => db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
        // Started at once, with no passkey: the grant and the price are in place.
        expect(await ask(control, { id: '2', op: 'start', group: 'slow' })).toMatchObject({ ok: true, data: { started: true } });
        // The agent has begun on the leader: kill the leader.
        await until(() => existsSync(join(project, 'src', 'started')), 120_000);
        leader.kill('SIGKILL');
        await new Promise<void>((resolve) => leader.on('close', () => resolve()));
        await until(() => existsSync(join(project, 'src', 'done.txt')), 180_000);
        expect(readFileSync(join(project, 'src', 'done.txt'), 'utf8')).toBe('again\n');
        const attempts = db.prepare("SELECT outcome FROM attempts WHERE task = 'slow-1.work' ORDER BY number").all() as { outcome: string | null }[];
        expect(attempts[0]?.outcome).toBe('reaped');
        await until(() => db.prepare("SELECT 1 FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() !== undefined, 120_000);
        // Judged by the person, with no passkey.
        const judge = (db.prepare("SELECT id FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() as { id: string }).id;
        expect(await ask(control, { id: '4', op: 'answer', request: judge, decision: 'approve', ask: 'judge' })).toMatchObject({ ok: true, data: { request: judge, decided: 'approve' } });
        await until(() => (db.prepare("SELECT state FROM task_groups WHERE id = 'slow-1'").get() as { state: string }).state === 'succeeded');
        db.close();
      } finally {
        leader.kill('SIGKILL');
        await follower.close();
      }
    });
  });
}
