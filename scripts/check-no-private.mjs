// Fails if anything from the private fixture store has leaked into this repository
// (docs/security/private-fixtures.md). Markers are read from the private store at check time, so this
// public-bound repository never names them itself.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', 'target', '.git', '.stryker-tmp', 'reports']);
const MIN_MARKER = 12;

/** Case ids and distinctive text from the private store's JSONL files. */
export function privateMarkers(privateRoot) {
  const markers = new Set();
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (entry.name.endsWith('.jsonl')) {
        for (const line of readFileSync(file, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          let row;
          try {
            row = JSON.parse(line);
          } catch {
            continue;
          }
          for (const key of ['id', 'source']) if (typeof row[key] === 'string' && row[key].length >= MIN_MARKER) markers.add(row[key]);
          if (typeof row.state === 'string') {
            const first = row.state.split('\n').find((l) => l.length >= 40);
            if (first) markers.add(first.slice(0, 80));
          }
        }
      }
    }
  };
  visit(privateRoot);
  return [...markers];
}

export function scanRepository(root, markers, privateRoot) {
  const hits = [];
  const skip = privateRoot ? path.resolve(privateRoot) : undefined;
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const file = path.join(dir, entry.name);
      if (file === skip) continue; // CI checks the private store out inside the workspace
      if (entry.isDirectory()) visit(file);
      else if (statSync(file).size <= 5_000_000) {
        const text = readFileSync(file, 'utf8');
        for (const marker of markers) if (text.includes(marker)) hits.push(`${path.relative(root, file)}: ${marker.slice(0, 24)}…`);
      }
    }
  };
  visit(root);
  return hits;
}

export function main(root, env, io) {
  const privateRoot = env.AAS_PRIVATE_FIXTURES ?? path.join(root, '..', 'aas-private');
  if (!existsSync(privateRoot)) {
    io.stderr.write(`The private fixture store is not at ${privateRoot}; set AAS_PRIVATE_FIXTURES. This check never skips.\n`);
    return 1;
  }
  const markers = privateMarkers(privateRoot);
  if (markers.length === 0) {
    io.stderr.write('The private fixture store has no markers; refusing to pass an empty check.\n');
    return 1;
  }
  const hits = scanRepository(root, markers, privateRoot);
  if (hits.length > 0) {
    io.stderr.write(`Private fixture content found in this repository:\n${hits.join('\n')}\n`);
    return 1;
  }
  io.stdout.write(`No private fixture content found (${String(markers.length)} markers checked).\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.cwd(), process.env, process);
}
