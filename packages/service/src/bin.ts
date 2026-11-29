#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { runProgram } from './main.js';

// aas-sentinel: the service and its nodes, or with --node one node (arguments: main.ts).
await runProgram(process.argv.slice(2), process, fileURLToPath(import.meta.url));
