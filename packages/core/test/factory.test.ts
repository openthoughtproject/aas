import { describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, ToolManifest } from '../src/index.js';
import { NO_AUTHORITY, canonicalPath, checkParties, isDraftable, reachOf, validateDraft } from '../src/index.js';

const p = canonicalPath('/p');
const ceiling: Authority = { ...NO_AUTHORITY, files: { read: [p], write: [canonicalPath('/p/src') as AgentWritablePath] } };
const tool = (code: string, declared: Authority = NO_AUTHORITY): ToolManifest => ({ lineage: 'x', version: 1, spec: { description: 'd', declared, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': code } } } });

describe('factory validation', () => {
  it('never drafts a protected kind', () => {
    for (const k of ['sentinel', 'project', 'factory', '']) expect(isDraftable(k)).toBe(false);
    for (const k of ['tool', 'agent', 'guardrail']) expect(isDraftable(k)).toBe(true);
  });

  it('reads what a tool\'s code reaches and refuses what it does not declare', () => {
    expect(reachOf(tool("const n = require('node:net'); import('child_process'); require('fs')"))).toEqual({ network: true, commands: true, files: true });
    expect(() => validateDraft(tool("require('https')"), ceiling)).toThrow('reaches the network');
    expect(() => validateDraft(tool("require('child_process')"), ceiling)).toThrow('starts processes');
    expect(() => validateDraft(tool("require('fs')"), ceiling)).toThrow('reads or writes files');
    expect(() => validateDraft(tool('require(name)'), ceiling)).toThrow('does not name');
    expect(() => validateDraft(tool('eval("1")'), ceiling)).toThrow('does not name');
    expect(() => validateDraft(tool('new Function("x")'), ceiling)).toThrow('does not name');
  });

  it('refuses a draft that declares more than the ceiling, and accepts one within it', () => {
    const wide = { ...NO_AUTHORITY, files: { read: [p], write: [p as AgentWritablePath] } };
    expect(() => validateDraft(tool("require('fs')", wide), ceiling)).toThrow('more than the request');
    expect(() => validateDraft(tool("require('fs')", ceiling), ceiling)).not.toThrow();
    expect(() => validateDraft(tool('process.stdout.write("hi")'), ceiling)).not.toThrow();
  });

  it('keeps requester, drafter and approver distinct (invariant 4)', () => {
    expect(() => checkParties('a', 'a')).toThrow('requester drafted');
    expect(() => checkParties('a', 'b', 'a')).toThrow('approver also');
    expect(() => checkParties('a', 'b', 'b')).toThrow('approver also');
    expect(() => checkParties('a', 'b', 'c')).not.toThrow();
  });
});
