import { describe, expect, it } from 'vitest';
import { DEFAULT_OUTPUT_BOUND, readFinishedUsage, readUsage, usageBound } from '../src/index.js';

describe('reading the usage a provider reports', () => {
  it('reads each API, streamed or not, and nothing it cannot', () => {
    expect(readUsage('openai-chat', '{"usage":{"prompt_tokens":3,"completion_tokens":4}}')).toEqual({ input: 3, output: 4 });
    expect(readUsage('openai-chat', 'data: {"choices":[]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":6}}\n\ndata: [DONE]\n\n')).toEqual({ input: 5, output: 6 });
    expect(readUsage('openai-chat', 'data: {"choices":[]}\n\ndata: [DONE]\n\n')).toBeUndefined();
    expect(readUsage('anthropic-messages', 'event: message_start\ndata: {"message":{"usage":{"input_tokens":7,"output_tokens":1}}}\n\nevent: message_delta\ndata: {"usage":{"output_tokens":9}}\n\n')).toEqual({ input: 7, output: 9 });
    expect(readUsage('anthropic-messages', '{"usage":{"input_tokens":2,"output_tokens":2}}')).toEqual({ input: 2, output: 2 });
    expect(readUsage('openai-responses', 'event: response.completed\ndata: {"response":{"usage":{"input_tokens":8,"output_tokens":3}}}\n\n')).toEqual({ input: 8, output: 3 });
    expect(readUsage('openai-responses', '{"usage":{"input_tokens":1,"output_tokens":1}}')).toEqual({ input: 1, output: 1 });
    expect(readUsage('cursor', '{"usage":{"input_tokens":1,"output_tokens":1}}')).toBeUndefined();
    expect(readUsage('openai-chat', '{"usage":{"prompt_tokens":-1,"completion_tokens":1.5}}')).toBeUndefined();
    expect(readUsage('openai-chat', 'not json')).toBeUndefined();
  });

  it('reads prompt-cache tokens apart from uncached input, counting none twice', () => {
    // Anthropic: cache writes and reads beside the uncached input, as Claude Code's replies carry them.
    const start = '{"message":{"usage":{"input_tokens":2,"cache_creation_input_tokens":4000,"cache_read_input_tokens":15000,"output_tokens":1}}}';
    expect(readUsage('anthropic-messages', `event: message_start\ndata: ${start}\n\nevent: message_delta\ndata: {"usage":{"output_tokens":75}}\n\n`)).toEqual({ input: 2, output: 75, cacheWrite: 4000, cacheRead: 15000 });
    expect(readUsage('anthropic-messages', '{"usage":{"input_tokens":2,"output_tokens":2,"cache_creation_input_tokens":0,"cache_read_input_tokens":0}}')).toEqual({ input: 2, output: 2 });
    // OpenAI: cached tokens are inside the input, so they are taken out of it.
    expect(readUsage('openai-responses', 'data: {"response":{"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":60},"output_tokens":5}}}\n\n')).toEqual({ input: 40, output: 5, cacheRead: 60 });
    expect(readUsage('openai-responses', '{"usage":{"input_tokens":10,"input_tokens_details":{"cached_tokens":4},"output_tokens":1}}')).toEqual({ input: 6, output: 1, cacheRead: 4 });
    expect(readUsage('openai-chat', '{"usage":{"prompt_tokens":10,"prompt_tokens_details":{"cached_tokens":10},"completion_tokens":1}}')).toEqual({ input: 0, output: 1, cacheRead: 10 });
    // More cached than input cannot be read honestly.
    expect(readUsage('openai-chat', '{"usage":{"prompt_tokens":3,"prompt_tokens_details":{"cached_tokens":9},"completion_tokens":1}}')).toBeUndefined();
  });
});

describe('the usage of a reply that reached its end', () => {
  it('reads it only when the final event arrived, or the reply was one whole JSON document', () => {
    const responses = 'data: {"type":"response.created"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":9,"output_tokens":2}}}\n\n';
    expect(readFinishedUsage('openai-responses', responses)).toEqual({ input: 9, output: 2 });
    expect(readFinishedUsage('openai-responses', 'data: {"type":"response.created","response":{"usage":{"input_tokens":9,"output_tokens":0}}}\n\n')).toBeUndefined();
    const anthropic = 'data: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\ndata: {"type":"message_delta","usage":{"output_tokens":40}}\n\n';
    // Cut after message_start, its usage says one output token: not the end, so not believed.
    expect(readFinishedUsage('anthropic-messages', anthropic)).toBeUndefined();
    expect(readFinishedUsage('anthropic-messages', `${anthropic}data: {"type":"message_stop"}\n\n`)).toEqual({ input: 5, output: 40 });
    expect(readFinishedUsage('openai-chat', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\ndata: [DONE]\n\n')).toEqual({ input: 3, output: 4 });
    expect(readFinishedUsage('openai-chat', 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4}}\n\n')).toBeUndefined();
    expect(readFinishedUsage('openai-chat', '{"usage":{"prompt_tokens":3,"completion_tokens":4}}')).toEqual({ input: 3, output: 4 });
    expect(readFinishedUsage('openai-chat', '{"usage":{"prompt_tokens":3,')).toBeUndefined();
    expect(readFinishedUsage('cursor', 'data: {"x":1}\n\n')).toBeUndefined();
  });
});

describe('the bound on a cut request', () => {
  it('counts every byte as a token, and the request\'s own output limit or the default', () => {
    expect(usageBound(Buffer.from('{"max_output_tokens":9}'))).toEqual({ input: 23, output: 9, estimated: true });
    expect(usageBound(Buffer.from('{"max_completion_tokens":7}'))).toEqual({ input: 27, output: 7, estimated: true });
    expect(usageBound(Buffer.from('not json'))).toEqual({ input: 8, output: DEFAULT_OUTPUT_BOUND, estimated: true });
    expect(usageBound(Buffer.from('{"max_tokens":-1}')).output).toBe(DEFAULT_OUTPUT_BOUND);
  });
});
