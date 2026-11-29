import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Json } from '@aas/core';
import { KNOWN_AGENTS, codexModel, findOnPath, hiddenLine, setup } from '../src/setup.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-setup-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('aas setup', () => {
  it('sets up each agent it finds with the key typed for it, skips those left blank, and says what is missing', async () => {
    const out: string[] = [];
    const calls: { op: string; args?: Record<string, Json> }[] = [];
    const answers = ['sk-ant-secret-1', ''];
    const asked: string[] = [];
    const done = await setup({
      write: (t) => out.push(t),
      secret: (q) => { asked.push(q); return Promise.resolve(answers.shift() ?? ''); },
      host: (op, args) => { calls.push({ op, ...(args === undefined ? {} : { args }) }); return Promise.resolve(op === 'setup' ? { agents: [], passkeys: 0 } : { agent: 'x' }); },
      find: (c) => (c === 'claude' ? '/opt/claude/bin/claude' : c === 'codex' ? '/opt/codex/bin/codex' : undefined),
      agents: [...KNOWN_AGENTS, { name: 'opencode', label: 'OpenCode', command: 'opencode', provider: 'any', url: 'https://x.example/v1', model: () => 'm' }],
    });
    expect(done).toEqual({ set: ['claude-code'], skipped: ['codex'], missing: ['OpenCode'] });
    expect(asked).toEqual(['Paste your Anthropic API key for it (it is not shown), or press Enter to skip: ', 'Paste your OpenAI API key for it (it is not shown), or press Enter to skip: ']);
    expect(calls[1]).toEqual({ op: 'agent', args: { name: 'claude-code', binary: '/opt/claude/bin/claude', url: 'https://api.anthropic.com/v1', key: 'sk-ant-secret-1', model: 'claude-sonnet-5-5' } });
    const text = out.join('');
    expect(text).toContain('Claude Code is set up, using claude-sonnet-5-5 by default.');
    expect(text).toContain('Skipped Codex.');
    expect(text).toContain('Not found on your PATH: OpenCode.');
    expect(text).toContain('aas init');
    // The key is never printed.
    expect(text).not.toContain('sk-ant-secret-1');
  });

  it('leaves agents already set up as they are, and says the passkey is registered', async () => {
    const out: string[] = [];
    const done = await setup({
      write: (t) => out.push(t), secret: () => Promise.reject(new Error('not asked')),
      host: () => Promise.resolve({ agents: [{ name: 'claude-code' }, { name: 'codex' }], passkeys: 1 }), find: () => '/x',
    });
    expect(done).toEqual({ set: [], skipped: [], missing: [] });
    expect(out.join('')).toBe('Claude Code is set up.\nCodex is set up.\nYour passkey is registered for this machine.\n');
  });

  it('reads the model a Codex install is configured to use, and finds commands on the PATH', () => {
    const home = join(dir, 'home');
    expect(codexModel(home)).toBeUndefined();
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), 'approval = "never"\nmodel = "gpt-5.6-terra"\n');
    expect(codexModel(home)).toBe('gpt-5.6-terra');
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "bad model"\n');
    expect(codexModel(home)).toBeUndefined();
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'tool'), '#!/bin/sh\n');
    chmodSync(join(bin, 'tool'), 0o755);
    writeFileSync(join(bin, 'plain'), 'x');
    expect(findOnPath('tool', `::${join(dir, 'none')}:${bin}`)).toBe(join(bin, 'tool'));
    // A relative entry is never searched: it would be whatever folder aas setup runs in.
    expect(findOnPath('tool', 'bin')).toBeUndefined();
    expect(findOnPath('plain', bin)).toBeUndefined();
    expect(findOnPath('aas-no-such-tool')).toBeUndefined();
    expect(KNOWN_AGENTS.find((a) => a.name === 'codex')?.model()).toEqual(expect.any(String));
  });
});

describe('reading a key with nothing shown', () => {
  const terminal = () => {
    const input = Object.assign(new EventEmitter(), { isTTY: true, raw: [] as boolean[], setRawMode(on: boolean) { this.raw.push(on); }, resume() {}, pause() {}, setEncoding() {} });
    const written: string[] = [];
    return { input, output: { write: (t: string) => written.push(t) }, written };
  };

  it('reads up to Enter, honours backspace, ignores control characters, and echoes nothing', async () => {
    const t = terminal();
    const line = hiddenLine('Key: ', t.input as unknown as NodeJS.ReadStream, t.output as unknown as NodeJS.WriteStream);
    t.input.emit('data', 'sk-x\u007fy\u0001z');
    t.input.emit('data', '\r');
    expect(await line).toBe('sk-yz');
    expect(t.written).toEqual(['Key: ', '\n']);
    expect(t.input.raw).toEqual([true, false]);
    const nl = terminal();
    const second = hiddenLine('Key: ', nl.input as unknown as NodeJS.ReadStream, nl.output as unknown as NodeJS.WriteStream);
    nl.input.emit('data', 'ab\bc\n');
    expect(await second).toBe('ac');
    // A key pasted inside the terminal's bracketed-paste markers is read without them.
    const pasted = terminal();
    const third = hiddenLine('Key: ', pasted.input as unknown as NodeJS.ReadStream, pasted.output as unknown as NodeJS.WriteStream);
    pasted.input.emit('data', '\u001b[200~sk-pasted\u001b[201~\r');
    expect(await third).toBe('sk-pasted');
  });

  it('stops on Ctrl-C, and refuses without a terminal', async () => {
    const t = terminal();
    const line = hiddenLine('Key: ', t.input as unknown as NodeJS.ReadStream, t.output as unknown as NodeJS.WriteStream);
    t.input.emit('data', 'ab\u0003');
    await expect(line).rejects.toThrow('Stopped.');
    await expect(hiddenLine('Key: ', Object.assign(new EventEmitter(), { isTTY: false }) as unknown as NodeJS.ReadStream)).rejects.toThrow('in a terminal');
  });
});

describe('opening a link in the browser', () => {
  it('runs the platform\'s opener, detached, and never fails the command when it cannot', async () => {
    const { openInBrowser } = await import('../src/main.js');
    const runs: { cmd: string; args: readonly string[] }[] = [];
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    const fake = ((cmd: string, args: readonly string[]) => { runs.push({ cmd, args }); return child; }) as unknown as typeof import('node:child_process').spawn;
    openInBrowser('http://localhost:1/approve?t=x', 'darwin', fake);
    openInBrowser('http://localhost:1/approve?t=x', 'linux', fake);
    expect(runs).toEqual([{ cmd: '/usr/bin/open', args: ['http://localhost:1/approve?t=x'] }, { cmd: 'xdg-open', args: ['http://localhost:1/approve?t=x'] }]);
    child.emit('error', new Error('no opener'));
    expect(() => openInBrowser('u', 'linux', () => { throw new Error('spawn failed'); })).not.toThrow();
  });
});

describe('the feed, as printed', () => {
  it('lists the groups that ended in the last day and why, in words', async () => {
    const { human } = await import('../src/main.js');
    expect(human('feed', { pending: [], ended: [] })).toBe('Nothing is waiting for you.\n');
    expect(human('feed', { pending: [], ended: [{ group: 'goal-1', how: 'failed', reason: 'futility', at: 'T' }, { group: 'g', how: 'ended', reason: 'something-new', at: 'T' }] }))
      .toBe('Nothing is waiting for you.\nEnded in the last day:\n  goal-1  failed: its plan could not be finished  T\n  g  ended: something-new  T\n');
  });
});
