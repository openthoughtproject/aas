#!/usr/bin/env node
import { agentHostOptions, startAgentHost } from './agent-host.js';

// aas-agent-host: AAS's hands in this account for a Standard-mode Sentinel, until SIGTERM or SIGINT.
const host = startAgentHost(agentHostOptions(process.env, { platform: process.platform, execPath: process.execPath }));
const stop = (): void => {
  host.close();
  process.exitCode = 0;
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
