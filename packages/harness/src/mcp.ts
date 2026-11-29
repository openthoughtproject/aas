import type { Json } from '@aas/core';

/**
 * AAS's governed tools offered to a boxed agent over MCP (decision log §30, §49). The endpoint lives on the
 * relay's loopback port under its secret prefix, the only connection the agent's sandbox allows, so no
 * second hole is opened. It speaks the Streamable HTTP transport's plain-JSON form: one JSON-RPC message
 * per POST, one JSON reply, no server-sent stream. Each call is handed to the Sentinel, which checks the
 * grant, mints and redeems a token, verifies the tool's code and runs it in its own sandbox.
 */

export type McpTool = { readonly name: string; readonly description: string };
export type ToolBridge = {
  readonly list: () => readonly McpTool[];
  readonly call: (name: string, args: Json) => Promise<{ readonly isError: boolean; readonly text: string }>;
};

/**
 * The hook bridge (§30): a boxed agent's own hook or plugin system reports each of its built-in actions
 * here before it runs, and runs it only if allowed. This is per-action governance where the agent offers
 * it; the sandbox still bounds whatever the agent does without asking.
 */
export type HookBridge = { readonly check: (action: Json) => Promise<{ readonly allow: boolean; readonly reason: string }> };

export const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

type Message = { readonly jsonrpc?: unknown; readonly id?: unknown; readonly method?: unknown; readonly params?: unknown };

const error = (id: Json, code: number, message: string): Json => ({ jsonrpc: '2.0', id, error: { code, message } });

/** The reply to one message, or `undefined` for a notification (answered with 202 and no body). */
export async function mcpRespond(message: Json, bridge: ToolBridge): Promise<Json | undefined> {
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return error(null, -32600, 'One JSON-RPC request per message.');
  const m = message as Message;
  const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return error(id, -32600, 'Not a JSON-RPC 2.0 request.');
  if (!('id' in m)) return undefined;
  if (id === null) return error(null, -32600, 'A request id is a string or a number.');
  const params = m.params !== null && typeof m.params === 'object' && !Array.isArray(m.params) ? (m.params as Record<string, Json>) : {};
  const result = (r: Json): Json => ({ jsonrpc: '2.0', id, result: r });
  switch (m.method) {
    case 'initialize': {
      const asked = params.protocolVersion;
      const version = MCP_VERSIONS.find((v) => v === asked) ?? MCP_VERSIONS[0];
      return result({ protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'aas', version: '0' } });
    }
    case 'ping':
      return result({});
    case 'tools/list':
      return result({ tools: bridge.list().map((t) => ({ name: t.name, description: t.description, inputSchema: { type: 'object' } })) });
    case 'tools/call': {
      if (typeof params.name !== 'string') return error(id, -32602, 'Name the tool to call.');
      const args = params.arguments ?? {};
      if (typeof args !== 'object' || Array.isArray(args)) return error(id, -32602, 'Tool arguments are an object.');
      const r = await bridge.call(params.name, args);
      return result({ content: [{ type: 'text', text: r.text }], isError: r.isError });
    }
    default:
      return error(id, -32601, 'Unknown method.');
  }
}
