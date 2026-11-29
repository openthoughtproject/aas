import { describe, expect, it } from 'vitest';
import type { AgentWritablePath, Contract } from '@aas/core';
import { NO_AUTHORITY, bind, canonicalPath, canonicalise, encodeMoney, generateKeyPair, money, seedCustody, signAward, signedToJson, timestamp } from '@aas/core';
import { migrate, open } from '../src/database.js';
import { PROJECT_MIGRATIONS } from '../src/migrations/project.js';
import { loadContract, saveContract } from '../src/contracts.js';

const T = timestamp('2026-11-13T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const key = custody.publicKey('contract.award');

const root: Contract = {
  id: 'root', projectId: 'pr', purpose: 'The project', issuedAt: T, authority: { ...NO_AUTHORITY, files: { read: [canonicalPath('/p')], write: [canonicalPath('/p/src') as AgentWritablePath] } }, limits: {},
  kind: 'root', awarder: { human: 'h' }, awardee: { sentinel: true }, parent: null, expiresAt: null, approval: 'ap',
};
const task: Contract = {
  id: 'tc', projectId: 'pr', purpose: 'Fix it', issuedAt: T, parent: 'root', expiresAt: timestamp('2026-11-13T11:00:00.000Z'),
  authority: NO_AUTHORITY, limits: { budget: money(5n, 'USD') }, kind: 'task', awarder: { supervisor: 's1' }, awardee: { attempt: 'a1' },
};
const signed = (c: Contract) => bind(signAward(c, { budget: encodeMoney(money(5n, 'USD')) }, custody), custody);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return 'no failure';
}

describe('signed contracts at rest', () => {
  it('stores a verified contract with its audit entry and loads it back, money and all', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    saveContract(db, signed(root), key, T);
    saveContract(db, signed(task), key, T);
    const back = loadContract(db, 'tc', key);
    expect(back.contract).toEqual(task);
    expect(back.binding).toEqual({ attempt: 'a1' });
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE body LIKE '%contract.awarded%'").get() as { n: number }).n).toBe(2);
  });

  it('refuses to store a contract whose signatures do not verify, and to load one that was altered', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    expect(code(() => saveContract(db, { ...signed(root), contract: { ...root, purpose: 'Something else' } }, key, T))).toBe('integrity.signature_invalid');
    expect(code(() => saveContract(db, signed(root), generateKeyPair().publicKey, T))).toBe('integrity.signature_invalid');
    // A row written behind the store's back, with a widened budget.
    const altered = { ...signedToJson(signed(root)) as Record<string, unknown> };
    (altered.contract as Record<string, unknown>).purpose = 'Do anything';
    db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('root', 'root', NULL, ?, NULL, ?, ?)").run(T, signed(root).termsHash, canonicalise(altered as never));
    expect(code(() => loadContract(db, 'root', key))).toBe('integrity.signature_invalid');
    expect(code(() => loadContract(db, 'none', key))).toBe('denied.no_contract');
    db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('junk', 'root', NULL, ?, NULL, ?, '[]')").run(T, 'a'.repeat(64));
    expect(code(() => loadContract(db, 'junk', key))).toBe('integrity.hash_mismatch');
  });
});
