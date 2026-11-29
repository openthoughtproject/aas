// A stand-in for a supervised process (Laya, or a node) in tests: `node fake-engine.mjs <behaviour> [marker]`.
/* global process, setTimeout, setInterval */
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

// As a node it is given --node and --node-id <id>; as Laya, --dir <bundle>, whose folder name is the behaviour.
const raw = process.argv.slice(2);
const flags = {};
const args = [];
for (let i = 0; i < raw.length; i += 1) {
  if (raw[i] === '--node') continue;
  if (raw[i].startsWith('--')) {
    flags[raw[i].slice(2)] = raw[i + 1];
    i += 1;
  } else args.push(raw[i]);
}
const [behaviour, marker] = flags.dir === undefined ? args : [basename(flags.dir)];
const send = (m) => process.send?.(m);
// The id the service gave this start of a node.
const id = flags['node-id'] ?? 'host-00000000';
const ready = () => send({ type: 'ready', build: 'fake', calibration: 'c' });
const alive = () => setInterval(() => send({ type: 'alive' }), 20);
const firstRun = () => {
  if (existsSync(marker)) return false;
  writeFileSync(marker, '1');
  return true;
};

if (behaviour === 'ready') {
  ready();
  alive();
} else if (behaviour === 'fail') {
  send({ type: 'failed', message: 'The bundle does not match its pinned hash.' });
  setTimeout(() => process.exit(78), 20);
} else if (behaviour === 'exit') {
  process.exit(3);
} else if (behaviour === 'never') {
  setInterval(() => undefined, 1000);
} else if (behaviour === 'silent') {
  // Ready, then never a sign of life: the watchdog ends it, and the second run behaves.
  ready();
  if (firstRun()) setInterval(() => undefined, 1000);
  else alive();
} else if (behaviour === 'die-once') {
  ready();
  if (firstRun()) setTimeout(() => process.exit(1), 50);
  else alive();
} else if (behaviour === 'die-then-fail') {
  if (firstRun()) {
    ready();
    setTimeout(() => process.exit(1), 50);
  } else process.exit(2);
} else if (behaviour === 'stubborn') {
  process.on('SIGTERM', () => undefined);
  ready();
  alive();
}
else if (behaviour === 'node') {
  send({ type: 'ready', node: id });
  alive();
} else if (behaviour === 'node-die-once') {
  // Ends without closing the first time, leaving its agents socket in the folder named by `marker`.
  const first = !existsSync(join(marker, '.started'));
  if (first) {
    writeFileSync(join(marker, '.started'), '');
    writeFileSync(join(marker, `${id}.sock`), '');
  }
  send({ type: 'ready', node: id });
  if (first) setTimeout(() => process.exit(1), 50);
  else alive();
}
else if (behaviour === 'odd') {
  // Messages that are not what a supervised process says are ignored; then it is ready, twice.
  send('hello');
  send(null);
  send({ type: 'failed', message: 5 });
  send({ type: 'other' });
  ready();
  ready();
  alive();
}
else if (behaviour === 'flap') {
  // Ready, then ends soon after, every time.
  ready();
  setTimeout(() => process.exit(1), 20);
}
