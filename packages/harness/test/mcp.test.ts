import { describe, expect, it } from 'vitest';
import type { Json } from '@aas/core';
import type { ToolBridge } from '../src/index.js';
import { MAX_TOOL_CALLS, MCP_VERSIONS, ModelRelay, mcpRespond } from '../src/index.js';

const bridge: ToolBridge = {
  list: () => [{ name: 'fmt_v1', description: 'formats' }],
  call: (name, args) => Promise.resolve({ isError: name !== 'fmt_v1', text: JSON.stringify(args) }),
};
const rpc = (method: string, params?: Json, id: Json = 1): Json => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });

describe('the MCP endpoint\'s messages', () => {
  it('negotiates a version it knows, and falls back to its newest', async () => {
    expect(await mcpRespond(rpc('initialize', { protocolVersion: '2025-03-26' }), bridge)).toEqual({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'aas', version: '0' } } });
    expect(await mcpRespond(rpc('initialize', { protocolVersion: '1999-01-01' }), bridge)).toMatchObject({ result: { protocolVersion: MCP_VERSIONS[0] } });
    expect(await mcpRespond(rpc('initialize'), bridge)).toMatchObject({ result: { protocolVersion: MCP_VERSIONS[0] } });
  });

  it('lists tools, calls them with object arguments, and answers pings', async () => {
    expect(await mcpRespond(rpc('tools/list', {}, 'a'), bridge)).toEqual({ jsonrpc: '2.0', id: 'a', result: { tools: [{ name: 'fmt_v1', description: 'formats', inputSchema: { type: 'object' } }] } });
    expect(await mcpRespond(rpc('tools/call', { name: 'fmt_v1', arguments: { x: 1 } }), bridge)).toEqual({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{"x":1}' }], isError: false } });
    expect(await mcpRespond(rpc('tools/call', { name: 'other' }), bridge)).toMatchObject({ result: { content: [{ text: '{}' }], isError: true } });
    expect(await mcpRespond(rpc('ping'), bridge)).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
  });

  it('answers notifications with nothing, and refuses malformed requests', async () => {
    expect(await mcpRespond({ jsonrpc: '2.0', method: 'notifications/initialized' }, bridge)).toBeUndefined();
    expect(await mcpRespond([rpc('ping')], bridge)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await mcpRespond('x', bridge)).toMatchObject({ error: { code: -32600 } });
    expect(await mcpRespond({ jsonrpc: '1.0', id: 1, method: 'ping' }, bridge)).toMatchObject({ id: 1, error: { code: -32600 } });
    expect(await mcpRespond({ jsonrpc: '2.0', id: null, method: 'ping' }, bridge)).toMatchObject({ id: null, error: { code: -32600 } });
    expect(await mcpRespond(rpc('tools/call', { arguments: {} }), bridge)).toMatchObject({ error: { code: -32602, message: 'Name the tool to call.' } });
    expect(await mcpRespond(rpc('tools/call', { name: 'fmt_v1', arguments: [1] }), bridge)).toMatchObject({ error: { code: -32602 } });
    expect(await mcpRespond(rpc('tools/call', [1]), bridge)).toMatchObject({ error: { code: -32602 } });
    expect(await mcpRespond(rpc('resources/list'), bridge)).toMatchObject({ error: { code: -32601 } });
  });
});

describe('the MCP endpoint on the relay', () => {
  const upstream = { baseUrl: 'https://api.example.com/v1', key: 'k' };
  const post = (url: string, body: string) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body });

  it('serves one JSON reply per POST under the secret prefix only, and nothing without tools', async () => {
    const relay = new ModelRelay({ upstream, tools: bridge });
    await relay.start();
    expect(relay.mcpUrl).toBe(`${relay.baseUrl.slice(0, -3)}/mcp`);
    const r = await post(relay.mcpUrl, JSON.stringify(rpc('tools/list')));
    expect(r.headers.get('content-type')).toBe('application/json');
    expect(await r.json()).toMatchObject({ result: { tools: [{ name: 'fmt_v1' }] } });
    expect((await post(relay.mcpUrl, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }))).status).toBe(202);
    expect((await post(relay.mcpUrl, '{not json')).status).toBe(400);
    expect((await fetch(relay.mcpUrl)).status).toBe(405);
    expect((await post(`http://127.0.0.1:${String(relay.listening)}/mcp`, JSON.stringify(rpc('tools/list')))).status).toBe(404);
    await relay.close();
    const bare = new ModelRelay({ upstream });
    await bare.start();
    expect((await post(bare.mcpUrl, JSON.stringify(rpc('tools/list')))).status).toBe(404);
    await bare.close();
  });

  it('handles only a few tool calls at once', async () => {
    const release: (() => void)[] = [];
    const slow: ToolBridge = { list: () => [], call: () => new Promise((resolve) => release.push(() => resolve({ isError: false, text: 'ok' }))) };
    const relay = new ModelRelay({ upstream, tools: slow });
    await relay.start();
    const call = () => post(relay.mcpUrl, JSON.stringify(rpc('tools/call', { name: 'x' })));
    const held = Array.from({ length: MAX_TOOL_CALLS }, call);
    while (release.length < MAX_TOOL_CALLS) await new Promise((r) => setTimeout(r, 10));
    expect((await call()).status).toBe(429);
    for (const r of release) r();
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array.from({ length: MAX_TOOL_CALLS }, () => 200));
    await relay.close();
  });
});

describe('the hook endpoint on the relay', () => {
  const upstream = { baseUrl: 'https://api.example.com/v1', key: 'k' };
  it('passes each reported action to the Sentinel and returns its verdict, under the secret prefix only', async () => {
    const seen: Json[] = [];
    const relay = new ModelRelay({ upstream, hooks: { check: (a) => (seen.push(a), Promise.resolve({ allow: false, reason: 'no' })) } });
    await relay.start();
    expect(relay.hookUrl).toBe(`${relay.baseUrl.slice(0, -3)}/hook`);
    const r = await fetch(relay.hookUrl, { method: 'POST', body: '{"tool":"bash","input":{"command":"ls"}}' });
    expect(await r.json()).toEqual({ allow: false, reason: 'no' });
    expect(seen).toEqual([{ tool: 'bash', input: { command: 'ls' } }]);
    expect((await fetch(relay.hookUrl, { method: 'POST', body: 'nope' })).status).toBe(400);
    expect((await fetch(relay.hookUrl)).status).toBe(404);
    await relay.close();
  });

  it('handles only a few at once', async () => {
    const release: (() => void)[] = [];
    const relay = new ModelRelay({ upstream, hooks: { check: () => new Promise((resolve) => release.push(() => resolve({ allow: true, reason: 'ok' }))) } });
    await relay.start();
    const ask = () => fetch(relay.hookUrl, { method: 'POST', body: '{}' });
    const held = Array.from({ length: MAX_TOOL_CALLS }, ask);
    while (release.length < MAX_TOOL_CALLS) await new Promise((r) => setTimeout(r, 10));
    expect((await ask()).status).toBe(429);
    for (const r of release) r();
    await Promise.all(held);
    await relay.close();
  });
});

describe('Claude Code\'s hook on the relay', () => {
  const upstream = { baseUrl: 'https://api.example.com/v1', key: 'k' };
  it('reads Claude Code\'s PreToolUse event, answers in its format, and lets AAS\'s own tools pass', async () => {
    const seen: Json[] = [];
    const relay = new ModelRelay({ upstream, hooks: { check: (a) => (seen.push(a), Promise.resolve({ allow: (a as { tool: string }).tool === 'Read', reason: 'why' })) } });
    await relay.start();
    const post = (body: string) => fetch(`${relay.hookUrl}/claude`, { method: 'POST', body }).then((r) => r.json());
    const out = (allow: boolean, reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allow ? 'allow' : 'deny', permissionDecisionReason: reason } });
    expect(await post('{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"x"}}')).toEqual(out(true, 'why'));
    expect(await post('{"tool_name":"Bash"}')).toEqual(out(false, 'why'));
    expect(await post('{"tool_name":"mcp__aas__fmt_v1"}')).toEqual({});
    expect(await post('not json')).toEqual(out(false, 'AAS could not read this action.'));
    expect(await post('[1]')).toEqual(out(false, 'AAS could not read this action.'));
    expect(seen).toEqual([{ tool: 'Read', input: { file_path: 'x' } }, { tool: 'Bash', input: null }]);
    // Codex reads only refusals: an allowed action gets an empty answer.
    const codex = (body: string) => fetch(`${relay.hookUrl}/codex`, { method: 'POST', body }).then((r) => r.json());
    expect(await codex('{"tool_name":"Read"}')).toEqual({});
    expect(await codex('{"tool_name":"shell"}')).toEqual(out(false, 'why'));
    await relay.close();
  });

  it('handles only a few at once', async () => {
    const release: (() => void)[] = [];
    const relay = new ModelRelay({ upstream, hooks: { check: () => new Promise((resolve) => release.push(() => resolve({ allow: true, reason: 'ok' }))) } });
    await relay.start();
    const ask = () => fetch(`${relay.hookUrl}/claude`, { method: 'POST', body: '{"tool_name":"Bash"}' }).then((r) => r.json() as Promise<{ hookSpecificOutput: { permissionDecisionReason: string } }>);
    const held = Array.from({ length: MAX_TOOL_CALLS }, ask);
    while (release.length < MAX_TOOL_CALLS) await new Promise((r) => setTimeout(r, 10));
    expect((await ask()).hookSpecificOutput.permissionDecisionReason).toBe('Too many requests at once.');
    for (const r of release) r();
    await Promise.all(held);
    await relay.close();
  });
});
