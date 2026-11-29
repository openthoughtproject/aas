import { describe, expect, it } from 'vitest';
import { checkPreset, classifyCommand, needsHuman } from '../src/index.js';

describe('autonomy presets', () => {
  it('follows the approvals table, with a new host asking in every preset', () => {
    expect(['observe', 'supervised', 'autonomous'].map((p) => needsHuman('any', p as 'observe'))).toEqual(['ask', 'allow', 'allow']);
    expect(['observe', 'supervised', 'autonomous'].map((p) => needsHuman('external_write', p as 'observe'))).toEqual(['ask', 'ask', 'notify']);
    for (const kind of ['loosen_permissions', 'install_package', 'exceed_budget', 'promote_learning', 'new_network_host', 'group_beyond_ceiling'] as const) {
      expect(needsHuman(kind, 'autonomous'), kind).toBe('ask');
    }
    expect(needsHuman('delete_outside_scratch', 'autonomous')).toBe('notify');
    expect(needsHuman('replace_supervisor', 'supervised')).toBe('ask');
    // A tampered preset or kind fails closed.
    expect(needsHuman('any', 'reckless' as 'observe')).toBe('ask');
    expect(needsHuman('mystery' as 'any', 'autonomous')).toBe('ask');
  });

  it('refuses autonomous work without Standard isolation, and anything at all without a usable sandbox', () => {
    expect(() => checkPreset('autonomous', 'basic')).toThrow('needs Standard isolation');
    expect(() => checkPreset('autonomous', 'standard')).not.toThrow();
    expect(() => checkPreset('supervised', 'basic')).not.toThrow();
    expect(() => checkPreset('observe', 'propose_only')).toThrow('only be proposed');
  });

  it('classifies shell commands by their words', () => {
    expect(classifyCommand('npm install left-pad')).toBe('install_package');
    expect(classifyCommand('cd x && pip install requests')).toBe('install_package');
    expect(classifyCommand('git push origin main')).toBe('external_write');
    expect(classifyCommand('gh pr create --fill')).toBe('external_write');
    expect(classifyCommand('rm -rf /etc')).toBe('delete_outside_scratch');
    expect(classifyCommand('rm -rf build')).toBe('any');
    expect(classifyCommand('curl https://x')).toBe('new_network_host');
    expect(classifyCommand('ls -la')).toBe('any');
  });
});
