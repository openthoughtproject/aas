import { spawn } from 'node:child_process';
import { readFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath } from '@aas/core';
import { canonicalPath, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, migrate, open } from '@aas/store';
import { GATEWAY, Sentinel } from '@aas/sentinel';
import type { AttemptHost } from '../src/index.js';
import { claudeCode, codex, cursor, openCodeConfig, startBoxed, startOpenCode } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-boxed-')));
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
mkdirSync(join(dir, 'state'), { mode: 0o700 });
const T = timestamp('2026-11-13T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
// A stand-in for OpenCode: prints the configuration it was given, its arguments and its home.
const fake = join(dir, 'fake-opencode', 'bin', 'opencode');
mkdirSync(join(dir, 'fake-opencode', 'bin'), { recursive: true });
writeFileSync(fake, '#!/bin/sh\ncat "$OPENCODE_CONFIG"\necho\necho "args=$*"\necho "home=$HOME"\n');
chmodSync(fake, 0o755);

const policy: SandboxPolicy = {
  projectRoot: canonicalPath(project), read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath],
  system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: {},
  limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY],
};

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function sentinel(preset?: 'observe') {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project, now: T, attempts: ['a1'], ...(preset === undefined ? {} : { preset }) });
  return new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform, now: () => T });
}

/** The agent's folders, as the hands would make them. */
function folders(id: string, tmp: string): Promise<{ dir: string; home: string }> {
  mkdirSync(join(dir, 'agents', id), { recursive: true });
  mkdirSync(join(tmp, 'home'), { recursive: true });
  return Promise.resolve({ dir: join(dir, 'agents', id), home: join(tmp, 'home') });
}

function writeAll(files: Readonly<Record<string, string>>): Promise<void> {
  for (const [p, t] of Object.entries(files)) writeOne(p, t);
  return Promise.resolve();
}

/** Writes a configuration file as the hands would: its folders made, owner-only. */
function writeOne(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
}

describe('the boxed OpenCode launcher', () => {
  it('writes a configuration naming only the relay and AAS\'s MCP endpoint, and closes the relay when the agent exits', async () => {
    const s = sentinel('observe');
    const { child, relay } = await startOpenCode(s, { attempt: { id: 'a1', contract: 'task-a1' }, policy, upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-secret' }, model: 'gpt-x', binary: fake, prompt: 'do it', stateDir: join(dir, 'state') });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    const port = relay.listening;
    await new Promise((resolve) => child.on('close', resolve));
    const config = JSON.parse(out.slice(0, out.indexOf('\nargs='))) as Record<string, unknown>;
    expect(config).toEqual(openCodeConfig({ baseUrl: `http://127.0.0.1:${String(port)}${relay.prefix}/v1`, mcpUrl: `http://127.0.0.1:${String(port)}${relay.prefix}/mcp`, model: 'gpt-x', observe: true, key: relay.agentKey }));
    expect(JSON.stringify(config)).not.toContain('sk-secret');
    expect(config.permission).toEqual({ edit: 'deny', bash: 'deny', webfetch: 'deny' });
    expect(out).toContain('args=run do it\n');
    expect(out).toContain(`home=${join(dir, 'tmp', 'home')}\n`);
    await s.settled();
    const closed = () => fetch(relay.mcpUrl, { method: 'POST', body: '{}' }).then(() => false, () => true);
    for (let i = 0; i < 50 && !(await closed()); i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(await closed()).toBe(true);
  });

  it('leaves the agent its own commands outside observe, refuses an odd model name, and closes the relay if the attempt cannot start', async () => {
    expect(openCodeConfig({ baseUrl: 'b', mcpUrl: 'm', model: 'x', observe: false, key: 'k' })).toMatchObject({ permission: { edit: 'allow', bash: 'allow', external_directory: 'allow', webfetch: 'deny' } });
    const s = sentinel();
    const base = { policy, upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, binary: fake, prompt: 'p', stateDir: join(dir, 'state') };
    await expect(startOpenCode(s, { ...base, attempt: { id: 'a1', contract: 'task-a1' }, model: 'x"; rm -rf /' })).rejects.toThrow('plain letters');
    const options = { transport: () => Promise.resolve(200) };
    await expect(startOpenCode(s, { ...base, ...options, attempt: { id: 'zz', contract: 'task-a1' }, model: 'x' })).rejects.toThrow('not a task contract bound to this attempt');
  });
});

describe('the launcher against any attempt host', () => {
  it('records each model request with the host, closes the relay through the host\'s end hook, and refuses an odd attempt id', async () => {
    const records: { id: string; status: number }[] = [];
    const cleanups: (() => void)[] = [];
    const host: AttemptHost = {
      startAttempt: () => spawn('sleep', ['5']),
      toolBridge: () => ({ list: () => [], call: () => Promise.resolve({ isError: true, text: '' }) }),
      hookBridge: () => ({ check: () => Promise.resolve({ allow: false, reason: '' }) }),
      onEnd: (_id, c) => cleanups.push(c),
      recordModelRequest: (id, r) => records.push({ id, status: r.status }),
      admitModelRequest: () => undefined,
      presetFor: () => 'supervised',
      agentFolders: folders,
      writeAgentFiles: writeAll,
    };
    const base = { policy, upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, binary: fake, prompt: 'p', stateDir: join(dir, 'state'), model: 'm' };
    await expect(startOpenCode(host, { ...base, attempt: { id: '../x', contract: 'c' } })).rejects.toThrow('attempt id');
    const { child, relay } = await startOpenCode(host, { ...base, attempt: { id: 'h1', contract: 'c' }, transport: (_u, _h, _b, res) => (res.writeHead(201).end(), Promise.resolve(201)) });
    // Only with the attempt's own key: knowing the address (as anything reading the process list may) is not enough.
    expect((await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(401);
    expect((await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{}', headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
    expect((await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{}', headers: { authorization: `Bearer ${relay.agentKey}` } })).status).toBe(201);
    expect((await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{}', headers: { 'x-api-key': relay.agentKey } })).status).toBe(201);
    expect(records).toEqual([{ id: 'h1', status: 201 }, { id: 'h1', status: 201 }]);
    child.kill();
    for (const c of cleanups) c();
    await expect(fetch(relay.mcpUrl, { method: 'POST', body: '{}' })).rejects.toThrow();
  });
});

describe('the Claude Code and Codex adapters', () => {
  const setup = (name: string, observe: boolean) => {
    const d = join(dir, name);
    mkdirSync(join(d, 'home'), { recursive: true });
    return { dir: d, home: join(d, 'home'), tmp: join(d, 'tmp'), relay: { rootUrl: 'http://127.0.0.1:1/p', baseUrl: 'http://127.0.0.1:1/p/v1', mcpUrl: 'http://127.0.0.1:1/p/mcp', hookUrl: 'http://127.0.0.1:1/p/hook', proxyUrl: 'http://127.0.0.1:1', key: 'attempt-key' }, model: 'm', observe, prompt: 'go', write: writeOne };
  };

  it('points Claude Code at the relay, AAS\'s MCP endpoint and its hook, with only the launcher\'s settings', () => {
    const s = setup('cc', true);
    const { args, env } = claudeCode.configure(s);
    expect(claudeCode.installRoots('/x/claude')).toEqual(['/x/claude']);
    expect(args.slice(0, 2)).toEqual(['-p', 'go']);
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--setting-sources', 'user', '--disallowedTools', 'WebFetch', 'WebSearch', 'Bash', 'Edit', 'Write', '--allowedTools', 'mcp__aas']));
    expect(env).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/p', ANTHROPIC_API_KEY: 'attempt-key', CLAUDE_CONFIG_DIR: join(s.home, '.claude'), CLAUDE_CODE_TMPDIR: s.tmp });
    expect(JSON.parse(readFileSync(join(s.dir, 'mcp.json'), 'utf8'))).toEqual({ mcpServers: { aas: { type: 'http', url: 'http://127.0.0.1:1/p/mcp', headers: { authorization: 'Bearer attempt-key' } } } });
    expect(readFileSync(join(s.dir, 'settings.json'), 'utf8')).toContain(`-H @'${join(s.dir, 'relay-auth.h')}' --data-binary @- 'http://127.0.0.1:1/p/hook/claude' || { echo 'AAS could not be asked' >&2; exit 2; }`);
    expect(readFileSync(join(s.dir, 'settings.json'), 'utf8')).not.toContain('attempt-key');
    expect(readFileSync(join(s.dir, 'relay-auth.h'), 'utf8')).toBe('authorization: Bearer attempt-key\n');
    // The key is never on the command line, which any local process can read.
    expect(args.join(' ')).not.toContain('attempt-key');
    const open = claudeCode.configure(setup('cc2', false)).args;
    expect(open).toContain('--dangerously-skip-permissions');
    expect(open).not.toContain('Bash');
  });

  it('gives Codex a provider for the relay, AAS\'s MCP endpoint, its hook, and no tools that act outside the box', () => {
    const s = setup('cx', true);
    const { args, env } = codex.configure(s);
    expect(codex.installRoots('/x/bin/codex')).toEqual(['/x']);
    expect(args.slice(0, 6)).toEqual(['exec', '--skip-git-repo-check', '--ignore-user-config', '--dangerously-bypass-approvals-and-sandbox', '--dangerously-bypass-hook-trust', '-c']);
    expect(args).toEqual(expect.arrayContaining(['model_providers.aas.base_url="http://127.0.0.1:1/p/v1"', 'model_providers.aas.wire_api="responses"', 'mcp_servers.aas.url="http://127.0.0.1:1/p/mcp"', 'features.computer_use=false', 'features.shell_tool=false']));
    expect(args.at(-1)).toBe('go');
    expect(args).toContain('mcp_servers.aas.bearer_token_env_var="AAS_RELAY_KEY"');
    expect(args.join(' ')).not.toContain('attempt-key');
    expect(env).toEqual({ CODEX_HOME: join(s.home, '.codex'), AAS_RELAY_KEY: 'attempt-key' });
    expect(readFileSync(join(s.home, '.codex', 'hooks.json'), 'utf8')).toContain(`-H @'${join(s.home, '.codex', 'relay-auth.h')}' --data-binary @- 'http://127.0.0.1:1/p/hook/codex'`);
    expect(readFileSync(join(s.home, '.codex', 'hooks.json'), 'utf8')).not.toContain('attempt-key');
    expect(codex.configure(setup('cx2', false)).args).not.toContain('features.shell_tool=false');
  });

  it('points Cursor at the relay as its endpoint and proxy, with AAS\'s MCP server and observe permissions', () => {
    const s = setup('cu', true);
    const { args, env } = cursor.configure(s);
    expect(cursor.installRoots('/x/v1/cursor-agent')).toEqual(['/x/v1']);
    expect(cursor.tunnelHosts).toContain('api2.cursor.sh');
    expect(args).toEqual(['-p', '--trust', '--approve-mcps', '--endpoint', 'http://127.0.0.1:1/p', '--model', 'm', 'go']);
    expect(env).toMatchObject({ HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1,localhost', CURSOR_API_KEY: 'relay-holds-the-key', CURSOR_CONFIG_DIR: join(s.home, '.cursor') });
    expect(JSON.parse(readFileSync(join(s.home, '.cursor', 'mcp.json'), 'utf8'))).toEqual({ mcpServers: { aas: { url: 'http://127.0.0.1:1/p/mcp' } } });
    expect(JSON.parse(readFileSync(join(s.home, '.cursor', 'cli-config.json'), 'utf8'))).toMatchObject({ permissions: { deny: ['Shell(*)', 'Write(*)'] } });
    const open = cursor.configure({ ...setup('cu2', false), model: 'auto' }).args;
    expect(open).toContain('--force');
    expect(open).not.toContain('--model');
  });

  it('opens tunnels only for an adapter that names its hosts', async () => {
    const host = { startAttempt: () => spawn('sleep', ['5']), toolBridge: () => ({ list: () => [], call: () => Promise.resolve({ isError: true, text: '' }) }), hookBridge: () => ({ check: () => Promise.resolve({ allow: false, reason: '' }) }), onEnd: () => undefined, recordModelRequest: () => undefined, admitModelRequest: () => undefined, presetFor: () => 'supervised' as const, agentFolders: folders, writeAgentFiles: writeAll };
    const asked: string[] = [];
    const { child, relay } = await startBoxed(host, cursor, { attempt: { id: 'tc1', contract: 'c' }, policy, upstream: { baseUrl: 'https://api2.cursor.sh', key: 'k', api: 'cursor' }, binary: fake, prompt: 'p', stateDir: join(dir, 'state'), model: 'auto', tunnelConnect: (h) => (asked.push(h), Promise.reject(new Error('offline'))) });
    const { connect } = await import('node:net');
    const line = await new Promise<string>((resolve) => {
      // With the proxy credentials the adapter's configuration carries.
      const u = new URL(relay.proxyUrl);
      const s = connect(relay.listening, '127.0.0.1', () => s.write(`CONNECT api2.cursor.sh:443 HTTP/1.1\r\nProxy-Authorization: Basic ${Buffer.from(`${u.username}:${u.password}`).toString('base64')}\r\n\r\n`));
      s.once('data', (d: Buffer) => resolve(d.toString().split('\r\n')[0] ?? ''));
    });
    expect(line).toBe('HTTP/1.1 502 Bad Gateway');
    expect(asked).toEqual(['api2.cursor.sh']);
    child.kill();
    await relay.close();
  });

  it('refuses an upstream that speaks another API than the agent', async () => {
    const host = { startAttempt: () => spawn('true'), toolBridge: () => ({ list: () => [], call: () => Promise.resolve({ isError: true, text: '' }) }), hookBridge: () => ({ check: () => Promise.resolve({ allow: false, reason: '' }) }), onEnd: () => undefined, recordModelRequest: () => undefined, admitModelRequest: () => undefined, presetFor: () => 'supervised' as const, agentFolders: folders, writeAgentFiles: writeAll };
    await expect(startBoxed(host, claudeCode, { attempt: { id: 'q1', contract: 'c' }, policy, upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, binary: fake, prompt: 'p', stateDir: join(dir, 'state'), model: 'm' })).rejects.toThrow('claude-code speaks anthropic-messages');
  });
});
