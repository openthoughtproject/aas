// Fails unless the coverage report covers every owned source file and every file meets the gates.
// Guards against the ways a green run can lie: an empty source inventory, a file missing from the
// report, a skipped metric, or a threshold that silently stopped applying (docs/security/quality-gates.md).
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const METRICS = ['lines', 'statements', 'functions', 'branches'];
const GATE = 90;

export function sourceInventory(root) {
  const files = [];
  const visit = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (file.endsWith('.ts') && !file.endsWith('.d.ts')) files.push(file);
    }
  };
  for (const entry of readdirSync(path.join(root, 'packages'), { withFileTypes: true })) {
    if (entry.isDirectory()) visit(path.join(root, 'packages', entry.name, 'src'));
  }
  for (const entry of readdirSync(path.join(root, 'scripts'), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(path.join(root, 'scripts', entry.name));
  }
  return files.filter((f) => !BROWSER_BOUND.includes(path.relative(root, f).split(path.sep).join('/')));
}

/**
 * The console's modules that need a browser (its API client, data hooks and clock): proven by the browser test
 * (test/e2e/machine-console-browser.test.ts), not here. Its pure logic is counted like every other source file.
 */
export const BROWSER_BOUND = ['packages/console/src/lib/api.ts', 'packages/console/src/lib/data.ts', 'packages/console/src/lib/actions.ts', 'packages/console/src/lib/decide.ts', 'packages/console/src/lib/setup.ts', 'packages/console/src/hooks/use-mobile.ts', 'packages/console/src/hooks/use-now.ts'];

export function verifyCoverage(report, files) {
  if (files.length === 0) throw new Error('The owned source inventory is empty.');
  for (const metric of METRICS) {
    const total = report.total?.[metric];
    if (!total || !Number.isFinite(total.pct) || total.total <= 0 || total.pct < GATE || total.skipped !== 0) {
      throw new Error(`Aggregate ${metric} coverage is missing, skipped or below ${GATE}%.`);
    }
  }
  for (const file of files) {
    const entry = report[file];
    if (!entry) throw new Error(`The coverage report omits owned source: ${file}`);
    for (const metric of METRICS) {
      const value = entry[metric];
      // A file with nothing to count for a metric (for example, no branches) reports total 0: allowed.
      if (!value || (value.total > 0 && (value.pct < GATE || value.skipped !== 0))) {
        throw new Error(`${file}: ${metric} coverage is missing, skipped or below ${GATE}%.`);
      }
    }
  }
}

export function checkWorkspace(root) {
  const summary = path.join(root, 'coverage', 'coverage-summary.json');
  if (!existsSync(summary)) throw new Error('No coverage summary: run the suite with --coverage.');
  verifyCoverage(JSON.parse(readFileSync(summary, 'utf8')), sourceInventory(root));
}

export function main(root, io) {
  try {
    checkWorkspace(root);
    io.stdout.write('Coverage covers every owned source file and meets the gates.\n');
    return 0;
  } catch (error) {
    io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.cwd(), process);
}
