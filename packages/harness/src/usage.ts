import type { ModelApi } from './relay.js';

/**
 * The token usage a provider reports for one model request (decision log §53): spend is this times the
 * price the human approved. Read from the JSON reply or the event stream of each API; `undefined` when it
 * cannot be read, which stops the work rather than letting it run uncounted.
 */
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined);

/**
 * Tokens a request used. `input` is uncached input only; `cacheWrite` and `cacheRead` are input written to and read
 * from the provider's prompt cache, which providers price differently and Claude Code uses on nearly every request.
 * `estimated` marks an upper bound charged for a reply that was cut short.
 */
export type Usage = { readonly input: number; readonly output: number; readonly cacheWrite?: number; readonly cacheRead?: number; readonly estimated?: true };

/** Output tokens assumed for a cut request that named no limit of its own. */
export const DEFAULT_OUTPUT_BOUND = 32_000;

/**
 * The most a request could have cost when its reply was cut short and the provider's count never arrived:
 * every byte of the request as a token, and the request's own output limit (or `DEFAULT_OUTPUT_BOUND`).
 */
export function usageBound(body: Buffer): Usage {
  let output = DEFAULT_OUTPUT_BOUND;
  try {
    const b = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    for (const k of ['max_tokens', 'max_output_tokens', 'max_completion_tokens']) {
      const v = count(b[k]);
      if (v !== undefined) output = v;
    }
  } catch {
    // Not JSON: the default bound stands.
  }
  return { input: body.length, output, estimated: true };
}


function events(text: string): unknown[] {
  const out: unknown[] = [];
  const parse = (s: string): void => {
    try {
      out.push(JSON.parse(s));
    } catch {
      // Not JSON (`[DONE]`, a comment): skipped.
    }
  };
  if (!text.includes('data:')) parse(text);
  else for (const line of text.split('\n')) if (line.startsWith('data:')) parse(line.slice(5).trim());
  return out;
}

const get = (o: unknown, ...path: string[]): unknown => path.reduce<unknown>((v, k) => (v !== null && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), o);

/**
 * The usage of a reply that reached its end: its final event arrived (Anthropic's `message_stop`, OpenAI's
 * `response.completed`, a chat stream's `[DONE]`), or it was one whole JSON reply. An agent may hang up the moment it
 * has read that event, before the stream formally closes; its usage is then exactly known, and charged as reported,
 * not at the most it could have cost. A reply without its end reads as nothing.
 */
export function readFinishedUsage(api: ModelApi, body: string): Usage | undefined {
  const streamed = body.includes('data:');
  const finished = !streamed
    ? body.trim().startsWith('{') && body.trim().endsWith('}')
    : api === 'anthropic-messages' ? /"type"\s*:\s*"message_stop"/.test(body)
      : api === 'openai-responses' ? /"type"\s*:\s*"response\.completed"/.test(body)
        : api === 'openai-chat' ? /^data:\s*\[DONE\]/m.test(body) : false;
  return finished ? readUsage(api, body) : undefined;
}

/**
 * The usage in a reply, the latest count of each kind winning (an event stream repeats them as it goes). Anthropic
 * reports cache writes and reads beside its uncached input; OpenAI counts cached input inside its input and says how
 * much of it was cached, which is taken out of `input` here so no token is counted twice.
 */
export function readUsage(api: ModelApi, body: string): Usage | undefined {
  let input: number | undefined;
  let output: number | undefined;
  let cacheWrite: number | undefined;
  let cacheRead: number | undefined;
  const either = (e: unknown, outer: string, k: string): number | undefined => count(get(e, 'usage', k)) ?? count(get(e, outer, 'usage', k));
  for (const e of events(body)) {
    if (api === 'openai-chat') {
      input = count(get(e, 'usage', 'prompt_tokens')) ?? input;
      output = count(get(e, 'usage', 'completion_tokens')) ?? output;
      cacheRead = count(get(e, 'usage', 'prompt_tokens_details', 'cached_tokens')) ?? cacheRead;
    } else if (api === 'openai-responses') {
      input = either(e, 'response', 'input_tokens') ?? input;
      output = either(e, 'response', 'output_tokens') ?? output;
      cacheRead = count(get(e, 'usage', 'input_tokens_details', 'cached_tokens')) ?? count(get(e, 'response', 'usage', 'input_tokens_details', 'cached_tokens')) ?? cacheRead;
    } else if (api === 'anthropic-messages') {
      input = either(e, 'message', 'input_tokens') ?? input;
      output = either(e, 'message', 'output_tokens') ?? output;
      cacheWrite = either(e, 'message', 'cache_creation_input_tokens') ?? cacheWrite;
      cacheRead = either(e, 'message', 'cache_read_input_tokens') ?? cacheRead;
    }
  }
  if (input === undefined || output === undefined) return undefined;
  // OpenAI's cached tokens are part of its input; a count larger than the input cannot be read honestly.
  if (api !== 'anthropic-messages' && cacheRead !== undefined) {
    if (cacheRead > input) return undefined;
    input -= cacheRead;
  }
  return { input, output, ...(cacheWrite === undefined || cacheWrite === 0 ? {} : { cacheWrite }), ...(cacheRead === undefined || cacheRead === 0 ? {} : { cacheRead }) };
}
