#!/usr/bin/env node
import { guardPipes } from './pipes.js';
import { run } from './main.js';

guardPipes(process);
process.exitCode = await run(process.argv.slice(2), { stdout: process.stdout, stderr: process.stderr });
