import type { ServerResponse } from 'node:http';
import type { ModelApi, Transport } from '@aas/harness';

/**
 * A scripted model behind the relay, speaking each agent's API (OpenAI chat and responses, Anthropic messages): each
 * turn is decided from the tools offered and the last tool result. Shared by the real-agent tests, and loaded by the
 * work fixture with Node's type stripping, so it uses types only from other modules.
 */
export type Seen = { tools: string[]; toolResult: string | undefined };
export type Turn = { readonly call: { readonly name: string; readonly args: object } } | { readonly text: string } | { readonly wait: number };

const text = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? (c as { text?: unknown }[]).map((b) => (typeof b.text === 'string' ? b.text : JSON.stringify(b))).join('') : JSON.stringify(c));

const namespaced = (name: string): { name: string; namespace?: string } => {
  const at = name.indexOf('/');
  return at < 0 ? { name } : { namespace: name.slice(0, at), name: name.slice(at + 1) };
};

/** A scripted model speaking `api`: each turn is decided from the tools offered and the last tool result. */
export function scripted(api: ModelApi, seen: Seen[], decide: (s: Seen) => Turn): Transport {
  return (url, _headers, body, res: ServerResponse) => {
    if (url.pathname.endsWith('/count_tokens')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
      return Promise.resolve(200);
    }
    const req = JSON.parse(body.toString()) as { stream?: boolean; tools?: { type?: string; name?: string; function?: { name: string }; tools?: { name: string }[] }[]; messages?: { role: string; content: unknown }[]; input?: { type?: string; output?: unknown }[] };
    // Codex groups MCP tools in a namespace: such a tool is listed as `namespace/name`.
    const tools = (req.tools ?? []).flatMap((t) => (t.type === 'namespace' ? (t.tools ?? []).map((x) => `${t.name ?? ''}/${x.name}`) : [t.function?.name ?? t.name ?? '']));
    let toolResult: string | undefined;
    for (const m of req.messages ?? []) {
      if (m.role === 'tool') toolResult = text(m.content);
      if (m.role === 'user' && Array.isArray(m.content)) for (const b of m.content as { type?: string; content?: unknown }[]) if (b.type === 'tool_result') toolResult = text(b.content);
    }
    for (const item of req.input ?? []) if (item.type === 'function_call_output') toolResult = text(item.output);
    const s = { tools, toolResult };
    seen.push(s);
    const turn = decide(s);
    // A model that keeps the agent waiting (it is at work), and never answers before its node is gone.
    if ('wait' in turn) return new Promise<number>((resolve) => setTimeout(() => resolve(504), turn.wait));
    if (api === 'openai-chat') {
      const chunk = (delta: object, finish: string | null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'scripted', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if ('call' in turn) {
        chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: turn.call.name, arguments: JSON.stringify(turn.call.args) } }] }, null);
        chunk({}, 'tool_calls');
      } else {
        chunk({ role: 'assistant', content: turn.text }, null);
        chunk({}, 'stop');
      }
      // The usage the relay charges for (an OpenAI-compatible stream sends it in a final chunk).
      res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'scripted', choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return Promise.resolve(200);
    }
    if (api === 'openai-responses') {
      const n = String(seen.length);
      const item = 'call' in turn
        ? { type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, ...namespaced(turn.call.name), arguments: JSON.stringify(turn.call.args), status: 'completed' }
        : { type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: turn.text, annotations: [] }] };
      const response = { id: `resp_${n}`, object: 'response', created_at: 0, model: 'scripted', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
      let sequence = 0;
      const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: (sequence += 1), ...data })}\n\n`);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      event('response.created', { response: { ...response, status: 'in_progress', output: [] } });
      event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', ...('call' in turn ? { arguments: '' } : { content: [] }) } });
      if ('call' in turn) event('response.function_call_arguments.delta', { item_id: item.id, output_index: 0, delta: JSON.stringify(turn.call.args) });
      else event('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: turn.text });
      event('response.output_item.done', { output_index: 0, item });
      event('response.completed', { response });
      res.end();
      return Promise.resolve(200);
    }
    // Anthropic Messages.
    const block = 'call' in turn ? { type: 'tool_use', id: `toolu_${String(seen.length)}`, name: turn.call.name, input: turn.call.args } : { type: 'text', text: turn.text };
    const stop = 'call' in turn ? 'tool_use' : 'end_turn';
    const message = { id: `msg_${String(seen.length)}`, type: 'message', role: 'assistant', model: 'scripted', stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } };
    if (req.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
      return Promise.resolve(200);
    }
    const event = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    event('message_start', { message: { ...message, content: [], stop_reason: null } });
    if ('call' in turn) {
      event('content_block_start', { index: 0, content_block: { ...block, input: {} } });
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(turn.call.args) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: turn.text } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
    event('message_stop', {});
    res.end();
    return Promise.resolve(200);
  };
}
