import { describe, expect, it } from 'vitest';
import type { AgentWritablePath } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, createGroup, migrate, moveGroup, open, pendingRequests } from '@aas/store';
import { Leases, riskOf } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const custody = seedCustody(generateKeyPair().privateKey);
const project = '/p';
const src = canonicalPath('/p/src');
const H = 60 * 60_000;
const at = (ms: number) => timestamp(new Date(Date.parse('2026-11-16T09:00:00.000Z') + ms).toISOString());

function world(scratch: string[]) {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: at(0) });
  seedSigned(db, custody, { project, now: at(0), attempts: [], expiresAt: at(24 * H) });
  createGroup(db, { id: 's', supervisionContract: 'sup', supervisor: 's1', completion: 'standing', leaseExpiresAt: at(24 * H) }, at(0));
  moveGroup(db, 's', 'active', at(0));
  let clock = 0;
  const leases = new Leases({ db, custody, projectRoot: canonicalPath(project), now: () => at(clock), leaseMs: 24 * H, scratch: scratch.map((p) => canonicalPath(p)) });
  const lease = () => (db.prepare("SELECT supervision_contract AS c, lease_expires_at AS until, state FROM task_groups WHERE id = 's'").get() as { c: string; until: string; state: string });
  return { db, leases, lease, set: (ms: number) => (clock = ms) };
}

describe('risk', () => {
  it('is high with network, credentials or writes outside the scratch area', () => {
    const writes = { ...NO_AUTHORITY, files: { read: [], write: [src as AgentWritablePath] } };
    expect(riskOf(writes, [src])).toBe('low');
    expect(riskOf(writes, [])).toBe('high');
    expect(riskOf({ ...NO_AUTHORITY, credentials: ['k'] }, [])).toBe('high');
    expect(riskOf({ ...NO_AUTHORITY, network: { mode: 'open' } }, [])).toBe('high');
    expect(riskOf(NO_AUTHORITY, [])).toBe('low');
  });
});

describe('leases', () => {
  it('renews a low-risk group near the end of its lease, seven times in a row, then asks the human', () => {
    const { db, leases, lease, set } = world(['/p/src']);
    set(12 * H);
    expect(leases.tick()).toEqual({ ended: [], renewed: [], asked: [], failed: [] });
    let t = 22 * H;
    for (let i = 1; i <= 7; i += 1) {
      set(t);
      const before = lease().c;
      expect(leases.tick().renewed).toEqual(['s']);
      expect(lease().c).not.toBe(before);
      expect(db.prepare('SELECT status FROM contract_status_changes WHERE contract = ?').get(before)).toEqual({ status: 'superseded' });
      expect(Date.parse(lease().until)).toBe(Date.parse(at(t + 24 * H)));
      t += 23 * H;
    }
    set(t);
    expect(leases.tick()).toEqual({ ended: [], renewed: [], asked: ['s'], failed: [] });
    expect(lease().state).toBe('needs_you');
    expect(pendingRequests(db)[0]?.view).toContain('as many times in a row as it may');
    // Asked once: the next round does not ask again.
    expect(leases.tick().asked).toEqual([]);
    // The human renews it; the run of automatic renewals starts again.
    leases.renew('s', 'human');
    expect(leases.autoRenewable('s')).toEqual({ ok: true });
  });

  it('uses a day-long lease, a tenth of it to renew in, and seven renewals by default; asks for a proposed group without moving it', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: at(0) });
    seedSigned(db, custody, { project, now: at(0), attempts: [], expiresAt: at(24 * H) });
    createGroup(db, { id: 'p', supervisionContract: 'sup', supervisor: 's1', completion: 'standing', leaseExpiresAt: at(24 * H) }, at(0));
    let clock = 21 * H;
    const leases = new Leases({ db, custody, projectRoot: canonicalPath(project), now: () => at(clock) });
    expect(leases.tick().asked).toEqual([]);
    clock = 22 * H;
    expect(leases.tick().asked).toEqual(['p']);
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'p'").get()).toEqual({ state: 'proposed' });
  });

  it('asks the human for a high-risk group, ends a lapsed one, and never renews an expired lease', () => {
    const { leases, lease, set } = world([]);
    set(23 * H);
    expect(leases.tick().asked).toEqual(['s']);
    expect(leases.autoRenewable('s')).toMatchObject({ ok: false, why: expect.stringContaining('network, credentials or writes') as string });
    set(25 * H);
    expect(() => leases.renew('s', 'human')).toThrow('expired contract cannot be superseded');
    expect(leases.tick().ended).toEqual(['s']);
    expect(lease().state).toBe('ended');
    expect(() => leases.renew('nope', 'human')).toThrow('no such standing group');
  });
});
