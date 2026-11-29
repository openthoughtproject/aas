#!/usr/bin/env node
import { engineMain, processDeps } from './remote.js';

// aas-laya: the machine's one Laya process, started and watched by the service (Phase 9 plan, ruling 3).
void engineMain(process.argv.slice(2), processDeps());
