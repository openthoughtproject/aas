/* global process, Buffer, setInterval */
// One Sentinel node in its own process, for the two-node tests (run from the built packages).
// Arguments: stateDir machineDb projectDb nodeId helper seedHex [policyJson]
import { readFileSync } from 'node:fs';
import { seedCustody } from '../../../packages/core/dist/index.js';
import { currentPlatform } from '../../../packages/sandbox/dist/index.js';
import { Sentinel } from '../../../packages/sentinel/dist/index.js';
import { open } from '../../../packages/store/dist/index.js';

const [stateDir, machinePath, projectPath, node, helper, seedHex] = process.argv.slice(2);
const sentinel = new Sentinel({
  stateDir,
  db: open(projectPath),
  custody: seedCustody(Buffer.from(seedHex, 'hex')),
  helper,
  platform: currentPlatform(),
  cluster: { machine: open(machinePath), node, tickMs: 50, leaseTtlMs: 400 },
});
await sentinel.listen();
process.stdout.write(`ready ${node}\n`);
// Optionally start one attempt (a long sleep) from a policy file, and report its process id.
const [policyPath] = process.argv.slice(8);
if (policyPath !== undefined) {
  const policy = JSON.parse(readFileSync(policyPath, 'utf8'));
  const child = sentinel.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: '/bin/sh', args: ['-c', 'sleep 60'], cwd: policy.projectRoot });
  process.stdout.write(`attempt ${String(child.pid)}\n`);
}
setInterval(() => undefined, 60_000);
