import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ModelApi, Transport } from '@aas/harness';
import { scripted } from './scripted.ts';

/**
 * The real agents the leader-change proof runs, each with its API and its own shell tool, and the scripted model they
 * work with. The model decides from the project itself: the first attempt marks that it started, then waits as if at
 * work (its node is killed meanwhile); the next one writes its result and says it is done.
 */
export const WORK_AGENTS: readonly { readonly name: string; readonly env: string; readonly api: ModelApi; readonly tool: string; readonly args: (command: string) => object }[] = [
  { name: 'claude-code', env: 'AAS_CLAUDE_CODE', api: 'anthropic-messages', tool: 'Bash', args: (command) => ({ command, description: 'work' }) },
  { name: 'codex', env: 'AAS_CODEX', api: 'openai-responses', tool: 'exec_command', args: (cmd) => ({ cmd }) },
  { name: 'opencode', env: 'AAS_OPENCODE', api: 'openai-chat', tool: 'bash', args: (command) => ({ command, description: 'work' }) },
];

export function agentModel(name: string, project: string): { readonly api: ModelApi; readonly transport: Transport } {
  const agent = WORK_AGENTS.find((a) => a.name === name);
  if (agent === undefined) throw new Error(`no such agent: ${name}`);
  const started = join(project, 'src', 'started');
  const done = join(project, 'src', 'done.txt');
  const transport = scripted(agent.api, [], ({ tools, toolResult }) => {
    if (!tools.includes(agent.tool)) return { text: 'I have no shell.' };
    if (toolResult === undefined) return { call: { name: agent.tool, args: agent.args(existsSync(started) ? 'echo again > src/done.txt' : ': > src/started') } };
    return existsSync(done) ? { text: 'Done.' } : { wait: 120_000 };
  });
  return { api: agent.api, transport };
}
