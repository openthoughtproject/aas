import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { initProject, writeProject } from '@aas/library';
import { addPasskey, open } from '@aas/store';
import { custodyFor, rotateKeys, startHost, writeAgentSetup } from '../src/index.js';
import { ask } from '../../../test/support/e2e.js';
import { NO_MODE_FILE } from '../../../test/support/mode.js';

const dir = realpathSync(mkdtempSync('/tmp/aas-rot-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const approve = (db: DatabaseSync, request: string): void => {
  const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(request) as { request_hash: string }).request_hash;
  db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(request, h, new Date().toISOString());
};
const until = async (what: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> => {
  for (let i = 0; i < ms / 50 && !(await what()); i += 1) await new Promise((r) => setTimeout(r, 50));
};

describe('rotating the Sentinel\'s keys', () => {
  it('signs with new keys from then on, on every node, while everything the old ones signed still verifies', { timeout: 60_000 }, async () => {
    const state = join(dir, 'state');
    const keys = join(dir, 'keys');
    const host = await startHost({ stateDir: state, keyDir: keys, helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50 });
    try {
      const project = join(dir, 'p');
      mkdirSync(join(project, 'src'), { recursive: true });
      const p = initProject(project, { name: 'p', commitLibrary: true });
      writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, agent: { name: 'codex', model: 'gpt-5.6-sol' }, groups: [{ id: 'g', purpose: 'Do it', completion: 'terminal', hours: 1, budget: '1 USD', goals: [{ id: 'done', statement: 'Done' }], tasks: [{ id: 't', purpose: 'Do it', criteria: ['done'] }] }] }));
      expect(await ask(host.control, { id: '1', op: 'add', root: project })).toMatchObject({ ok: true });
      const svc = host.services.get(p.id);
      if (svc === undefined) throw new Error('not served');
      const control = join(state, 'p', '1', 'control.sock');
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      const granted = await ask(control, { id: '1', op: 'grant' });
      if (granted.ok !== true) throw new Error(JSON.stringify(granted));
      approve(svc.db, (granted as { data: { request: string } }).data.request);
      await until(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
      const keyOf = (kind: string) => (JSON.parse((svc.db.prepare('SELECT body FROM contracts WHERE kind = ? ORDER BY issued_at DESC LIMIT 1').get(kind) as { body: string }).body) as { signature: { keyId: string } }).signature.keyId;
      const before = keyOf('root');
      await until(() => svc.db.prepare('SELECT 1 FROM audit_checkpoints').get() !== undefined);

      const rotated = (await ask(host.control, { id: '2', op: 'rotate-keys' })) as { ok: boolean; data: { rotated: { key: string; retired: string; current: string }[] } };
      expect(rotated.ok).toBe(true);
      expect(rotated.data.rotated.map((r) => r.key).sort()).toEqual(['audit', 'contract', 'decision', 'interface', 'library', 'token']);
      expect(rotated.data.rotated.find((r) => r.key === 'contract')?.retired).toBe(before);
      expect(readdirSync(keys).filter((f) => f.endsWith('.pub')).length).toBe(6);

      // Within a quarter of a second, new work is signed with the new contract key; the old root grant still loads and
      // verifies under it.
      await new Promise((r) => setTimeout(r, 300));
      // Its agent set up, in a folder of its own, so the work can be started.
      mkdirSync(join(dir, 'agent', 'bin'), { recursive: true });
      writeFileSync(join(dir, 'agent', 'bin', 'codex'), '#!/bin/sh\n', { mode: 0o755 });
      writeAgentSetup(keys, 'codex', join(dir, 'agent', 'bin', 'codex'), 'https://api.example.com/v1', 'sk-never-seen');
      approve(svc.db, ((await ask(control, { id: '3', op: 'start', group: 'g' })) as { data: { request: string } }).data.request);
      await until(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'supervision'").get() !== undefined);
      expect(keyOf('supervision')).toBe(rotated.data.rotated.find((r) => r.key === 'contract')?.current);
      // The audit log, across the rotation: old checkpoints by the old audit key, new ones by the new.
      const at = (svc.db.prepare('SELECT COUNT(*) AS n FROM audit_checkpoints').get() as { n: number }).n;
      await until(() => (svc.db.prepare('SELECT COUNT(*) AS n FROM audit_checkpoints').get() as { n: number }).n > at);
      expect(await ask(control, { id: '4', op: 'audit-verify' })).toMatchObject({ ok: true });
      const exported = (await ask(control, { id: '5', op: 'audit-export' })) as { data: { auditKeys: string[] } };
      expect(exported.data.auditKeys.length).toBe(2);
      const events = (svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { event: string }).event);
      expect(events).toContain('keys.rotated');
      const machine = open(join(state, 'machine.db'));
      expect((machine.prepare('SELECT keys FROM key_rotations').all() as { keys: string }[]).length).toBe(1);
      machine.close();
      // Not again within ten minutes; after that, a second rotation keeps both earlier contract keys.
      expect(() => rotateKeys(keys)).toThrow('less than ten minutes ago');
      rotateKeys(keys, () => Date.now() + 11 * 60_000);
      expect(custodyFor(keys).verifyKeys('contract.award').length).toBe(3);
    } finally {
      await host.close();
    }
  });

  it('refuses to rotate a state with the single key of an older AAS, and never trusts a retired key that is not one', async () => {
    const old = join(dir, 'old-keys');
    mkdirSync(old, { mode: 0o700 });
    writeFileSync(join(old, 'sentinel.key'), 'a'.repeat(64), { mode: 0o600 });
    expect(() => rotateKeys(old)).toThrow('cannot be rotated');
    const bad = join(dir, 'bad-keys');
    custodyFor(bad);
    const quiet = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      // Malformed, not a point, readable by others, a link, or of an unknown kind: each is left out.
      writeFileSync(join(bad, 'sentinel-contract-retired-0000000000001.pub'), 'nonsense\n', { mode: 0o600 });
      writeFileSync(join(bad, 'sentinel-contract-retired-0000000000002.pub'), `${'f'.repeat(64)}\n`, { mode: 0o600 });
      writeFileSync(join(bad, 'sentinel-contract-retired-0000000000003.pub'), `${Buffer.from(custodyFor(join(dir, 'other-keys')).publicKey('contract.award')).toString('hex')}\n`, { mode: 0o644 });
      symlinkSync(join(bad, 'sentinel-audit.key'), join(bad, 'sentinel-contract-retired-0000000000004.pub'));
      writeFileSync(join(bad, 'sentinel-other-retired-0000000000005.pub'), 'b'.repeat(64), { mode: 0o600 });
      expect(custodyFor(bad).verifyKeys('contract.award').length).toBe(1);
      // One retired properly is trusted, for as long as its kind allows.
      const genuine = custodyFor(join(dir, 'genuine-keys'));
      writeFileSync(join(bad, 'sentinel-contract-retired-0000000000006.pub'), `${Buffer.from(genuine.publicKey('contract.award')).toString('hex')}\n`, { mode: 0o600 });
      writeFileSync(join(bad, 'sentinel-token-retired-0000000000006.pub'), `${Buffer.from(genuine.publicKey('token')).toString('hex')}\n`, { mode: 0o600 });
      await new Promise((r) => setTimeout(r, 300));
      expect(custodyFor(bad).verifyKeys('contract.award').length).toBe(2);
      expect(custodyFor(bad).verifyKeys('token').length).toBe(1);
    } finally {
      quiet.mockRestore();
    }
    // A key that went missing is said plainly.
    rmSync(join(bad, 'sentinel-audit.key'));
    expect(existsSync(join(bad, 'sentinel-audit.key'))).toBe(false);
    expect(() => custodyFor(bad)).toThrow('incomplete');
  });
});
