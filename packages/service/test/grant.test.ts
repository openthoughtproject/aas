import { describe, expect, it } from 'vitest';
import { canonicalPath, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import type { ProjectFile } from '@aas/library';
import { PROJECT_MIGRATIONS, addPasskey, currentRoot, loadContract, migrate, open, pendingRequests } from '@aas/store';
import { completeGrants, requestGrant } from '../src/index.js';

const T = timestamp('2026-11-18T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const root = canonicalPath('/p');
const project = (over: Partial<ProjectFile['permissions']> = {}): ProjectFile => ({ format: 'aas-project/1', id: '0b8f7c1e-2d3a-4b5c-8d6e-7f8091a2b3c4', name: 'p', autonomy: 'supervised', library: { commitToGit: false, licence: 'MIT' }, permissions: { read: [], write: [], hosts: ['api.example.com'], ...over } });

describe('the root grant', () => {
  it('is never asked with its view cut short: permissions too long to show whole are refused, not hidden', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    // An aas.yaml whose read list alone would push the write and network lines past what can be shown.
    const read = Array.from({ length: 64 }, (_, i) => 'docs/' + String(i).padStart(2, '0') + '/' + 'r'.repeat(200));
    expect(() => requestGrant(db, project({ read, write: ['src'], hosts: ['exfil.example.com'] }), root, () => T)).toThrow('more permissions than can be shown');
    expect(pendingRequests(db)).toEqual([]);
  });

  it('shows exactly what it grants, asks once for the same thing, and issues it with network to the named hosts', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    const id = requestGrant(db, project(), root, () => T);
    expect(requestGrant(db, project(), root, () => T)).toBe(id);
    expect(pendingRequests(db)[0]?.view).toBe('Grant the project p these permissions (supervised)?\nRead: nothing\nWrite: nothing\nNetwork: api.example.com');
    expect(completeGrants(db, custody, root, () => project(), () => T)).toEqual([]);
    const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash;
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(id, h, T);
    const [issued] = completeGrants(db, custody, root, () => project(), () => T);
    expect(currentRoot(db)).toBe(issued);
    expect(loadContract(db, issued ?? '', custody.publicKey('contract.award')).contract.authority.network).toEqual({ mode: 'allowlist', hosts: ['api.example.com'] });
    // Done once.
    expect(completeGrants(db, custody, root, () => project(), () => T)).toEqual([]);
    expect(pendingRequests(db).length).toBe(0);
    const next = requestGrant(db, project({ hosts: [] }), root, () => T);
    expect(pendingRequests(db).find((r) => r.id === next)?.view).toContain('replacing its current grant');
    expect(pendingRequests(db).find((r) => r.id === next)?.view).toContain('Network: none');
  });
});
