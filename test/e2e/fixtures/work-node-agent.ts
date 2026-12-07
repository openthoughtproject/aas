// One node of the machine's Sentinel in its own process, running work with a real boxed agent behind a scripted model
// (Phase 11's proof with real agents). Run with Node's type stripping, from the built packages.
// Arguments: stateDir keyDir helper nodeId agent binary project
import { startHost } from '../../../packages/service/dist/index.js';
import { agentModel } from '../../support/work-agents.ts';

const [stateDir, keyDir, helper, node, agent, binary, project] = process.argv.slice(2) as [string, string, string, string, string, string, string];
const { api, transport } = agentModel(agent, project);
await startHost({
  stateDir, keyDir, helper, requiresAas: '0.1.0', modeFile: '/nonexistent/aas-test/mode', node, tickMs: 50, leaseTtlMs: 400, supervised: true,
  work: { transport, agent: () => ({ binary, upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api } }) },
});
process.stdout.write(`ready ${node}\n`);
setInterval(() => undefined, 60_000);
