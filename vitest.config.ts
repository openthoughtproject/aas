import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Coverage gates (docs/security/quality-gates.md): 90% lines, statements, functions and branches,
// overall and per file, with every owned source file counted whether or not a test imports it.
const perFile = { perFile: true, lines: 90, statements: 90, functions: 90, branches: 90 };

export default defineConfig({
  resolve: {
    alias: {
      '@aas/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@aas/store': fileURLToPath(new URL('./packages/store/src/index.ts', import.meta.url)),
      '@aas/sandbox': fileURLToPath(new URL('./packages/sandbox/src/index.ts', import.meta.url)),
      '@aas/sentinel': fileURLToPath(new URL('./packages/sentinel/src/index.ts', import.meta.url)),
      '@aas/harness': fileURLToPath(new URL('./packages/harness/src/index.ts', import.meta.url)),
      '@aas/decisions': fileURLToPath(new URL('./packages/decisions/src/index.ts', import.meta.url)),
      '@aas/library': fileURLToPath(new URL('./packages/library/src/index.ts', import.meta.url)),
      '@aas/service': fileURLToPath(new URL('./packages/service/src/index.ts', import.meta.url)),
    },
  },
  test: {
    // A test that names no state folder must never reach a Sentinel really installed on the machine running it: by
    // default the command line looks in a folder no Sentinel serves.
    env: { AAS_STATE_DIR: join(tmpdir(), `aas-test-no-sentinel-${String(process.pid)}`) },
    include: ['packages/*/test/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '.stryker-tmp/**'],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts', 'scripts/**/*.mjs'],
      // The console's browser-bound modules are proven by the browser test (scripts/check-coverage.mjs BROWSER_BOUND).
      exclude: ['packages/console/src/lib/{api,data,actions,decide,setup}.ts', 'packages/console/src/hooks/**'],
      reporter: ['text', 'json-summary', 'json'],
      thresholds: {
        lines: 90, statements: 90, functions: 90, branches: 90,
        'packages/*/src/**/*.ts': perFile,
        'scripts/**/*.mjs': perFile,
      },
    },
  },
});
