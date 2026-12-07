#!/usr/bin/env node
/* global process */
import { fileURLToPath } from 'node:url';
import { runProgram } from '../../packages/service/dist/main.js';

// aas-sentinel for tests (packages/service/src/bin.ts), except that it never reads this machine's Standard-mode record
// (test/support/mode.ts). The service starts its nodes by running this same program, so they do not either.
await runProgram(process.argv.slice(2), process, fileURLToPath(import.meta.url), { modeFile: '/nonexistent/aas-test/mode' });
