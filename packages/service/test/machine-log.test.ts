import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { seedCustody, timestamp } from '@aas/core';
import { initProject } from '@aas/library';
import { MACHINE_MIGRATIONS, PROJECT_MIGRATIONS, ensureKeyDirectory, migrate, open, projectAnchor, projectRevocations, recordRevocation, writeKey } from '@aas/store';
import { startHost } from '../src/index.js';
import { ask } from '../../../test/support/e2e.js';
import { NO_MODE_FILE } from '../../../test/support/mode.js';
import { seedSigned } from '../../../test/support/contracts.js';

// /tmp, not the platform's deep temporary folder: socket paths have a small limit.
const dir = realpathSync(mkdtempSync('/tmp/aas-mlog-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const T = timestamp('2026-11-18T09:00:00.000Z');
const opts = { stateDir: join(dir, 's'), keyDir: join(dir, 'k'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50 };
const machine = <R>(f: (db: ReturnType<typeof open>) => R): R => {
  const db = open(join(dir, 's', 'machine.db'));
  try {
    migrate(db, MACHINE_MIGRATIONS, { now: T });
    return f(db);
  } finally {
    db.close();
  }
};
async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !f(); i += 1) await new Promise((r) => setTimeout(r, 25));
  expect(f()).toBe(true);
}

describe('the machine-level log', () => {
  it('keeps the newest checkpoint and every revocation outside the project, and refuses a project restored from an older copy', { timeout: 30_000 }, async () => {
    // A project with signed contracts, one of them revoked, before the Sentinel ever serves it.
    const novel = join(dir, 'novel');
    mkdirSync(novel);
    const id = initProject(novel, { name: 'novel', commitLibrary: true }).id;
    const seed = Buffer.alloc(32, 7);
    ensureKeyDirectory(opts.keyDir);
    writeKey(opts.keyDir, 'sentinel', seed);
    mkdirSync(join(novel, '.aas'), { mode: 0o700 });
    const pre = open(join(novel, '.aas', 'state.db'));
    migrate(pre, PROJECT_MIGRATIONS, { now: T });
    seedSigned(pre, seedCustody(seed), { project: realpathSync(novel), now: T, attempts: ['a1'] });
    pre.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES ('task-a1', 'revoked', ?, 'withdrawn')").run(T);
    pre.close();

    let host = await startHost(opts);
    expect(await ask(host.control, { id: '1', op: 'add', root: novel })).toMatchObject({ ok: true, data: { running: true } });
    await until(() => machine((db) => projectAnchor(db, id) !== undefined && projectRevocations(db, id).length === 1));
    expect(machine((db) => projectRevocations(db, id))).toEqual(['task-a1']);
    await host.close();
    cpSync(join(novel, '.aas'), join(dir, 'older'), { recursive: true });
    const first = machine((db) => projectAnchor(db, id)?.headSeq ?? 0);

    // Served again, its log moves on (each start is recorded), and so does the checkpoint kept outside it.
    host = await startHost(opts);
    await until(() => machine((db) => (projectAnchor(db, id)?.headSeq ?? 0) > first));
    await host.close();

    // The older copy put back is refused, so no revocation it lacks can be undone that way.
    rmSync(join(novel, '.aas'), { recursive: true, force: true });
    cpSync(join(dir, 'older'), join(novel, '.aas'), { recursive: true });
    host = await startHost(opts);
    expect(await ask(host.control, { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { projects: [
      { id, running: false, problem: `The project's state in ${realpathSync(novel)}/.aas is not the one this Sentinel last recorded (its audit log does not hold the newest checkpoint): it was restored from an older copy or replaced, so it is not served.` },
    ] } });
    await host.close();
  });

  it('refuses a project whose state lacks a revocation the machine-level log recorded', { timeout: 30_000 }, async () => {
    const play = join(dir, 'play');
    mkdirSync(play);
    const id = initProject(play, { name: 'play', commitLibrary: true }).id;
    machine((db) => {
      recordRevocation(db, id, 'task-gone', T);
    });
    const host = await startHost(opts);
    expect(await ask(host.control, { id: '1', op: 'add', root: play })).toMatchObject({ ok: true, data: { running: false, problem: expect.stringContaining('(it is missing 1 revocation(s))') as unknown } });
    await host.close();
  });
});
