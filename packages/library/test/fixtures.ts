import type { LibraryBody } from '../src/index.js';

/** A small synthetic library: one tool, one guardrail, one credential request. */
export function sampleBody(over: Partial<LibraryBody> = {}): LibraryBody {
  return {
    format: 'aas-library/1', name: 'novelist', revision: 3, licence: 'MIT', requiresAas: '0.1.0',
    credentials: [{ name: 'npm', purpose: 'Publish the built site', need: 'optional' }],
    manifests: [
      { kind: 'guardrail', name: 'spend', version: 1, need: 'required', why: 'Keeps drafts cheap', protection: 'enforced', budget: { microUnits: '5000000', currency: 'USD' } },
      { kind: 'tool', name: 'fmt', version: 2, need: 'required', why: 'Formats chapters', description: 'Formats Markdown chapters', declared: { files: { read: ['.'], write: ['chapters'] }, network: { mode: 'off' }, commands: [], credentials: [] }, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': "const fs = require('fs');\nconsole.log('ok');\n", 'lib/util.js': 'module.exports = 1;\n' } } },
    ],
    dependencies: [],
    ...over,
  };
}
