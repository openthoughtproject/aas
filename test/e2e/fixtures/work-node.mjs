/* global process, setInterval */
// One node of the machine's Sentinel in its own process, running work (Phase 11's proof), from the built packages.
// Arguments: stateDir keyDir helper nodeId script. Its agent is a stand-in that runs `script` with /bin/sh.
import { startHost } from '../../../packages/service/dist/index.js';

const [stateDir, keyDir, helper, node, script] = process.argv.slice(2);
const standIn = { name: 'stand-in', api: 'openai-chat', installRoots: () => [], configure: () => ({ args: ['-c', script], env: {} }) };
await startHost({
  stateDir, keyDir, helper, requiresAas: '0.1.0', modeFile: '/nonexistent/aas-test/mode', node, tickMs: 50, leaseTtlMs: 400, supervised: true,
  work: { adapters: { opencode: standIn }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api: 'openai-chat' } }) },
});
process.stdout.write(`ready ${node}\n`);
setInterval(() => undefined, 60_000);
