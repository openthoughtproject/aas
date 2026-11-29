import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Supervised } from '../src/index.js';

const program = join(import.meta.dirname, 'fixtures', 'fake-engine.mjs');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-engine-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const until = async (ok: () => boolean, ms = 5000): Promise<void> => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe('the machine\'s Laya process', () => {
  it('starts, says which build it runs, and ends when closed', async () => {
    const p = new Supervised({ program, args: ['ready'] });
    expect(await p.start()).toEqual({ build: 'fake', calibration: 'c' });
    expect(p.said).toEqual({ build: 'fake', calibration: 'c' });
    const pid = p.pid ?? 0;
    expect(gone(pid)).toBe(false);
    await p.close();
    await until(() => gone(pid));
    expect(p.pid).toBeNull();
    await p.close();
    const odd = new Supervised({ program, args: ['odd'] });
    expect(await odd.start()).toEqual({ build: 'fake', calibration: 'c' });
    await odd.close();
  });

  it('reports a bundle that does not load, a process that ends or takes too long, and a Node that is not there', async () => {
    await expect(new Supervised({ program, args: ['fail'] }).start()).rejects.toThrow('pinned hash');
    await expect(new Supervised({ program, args: ['exit'] }).start()).rejects.toThrow('ended before it was ready (3)');
    await expect(new Supervised({ program, args: ['never'], startMs: 100 }).start()).rejects.toThrow('took too long');
    await expect(new Supervised({ program, args: ['ready'], node: join(dir, 'no-node') }).start()).rejects.toThrow('ENOENT');
  });

  it('starts it again when it ends or stops answering, and gives up nothing while a restart fails', async () => {
    const lines: string[] = [];
    const log = (l: string): void => {
      lines.push(l);
    };
    const endedSaid: unknown[] = [];
    const died = new Supervised({ name: 'Node 1', program, args: ['die-once', join(dir, 'm1')], restartMs: 10, log, ended: (said) => endedSaid.push(said) });
    await died.start();
    const first = died.pid;
    await until(() => died.restarts === 1 && died.pid !== null && died.pid !== first);
    expect(lines.some((l) => l.startsWith('Node 1 ended') && l.includes('starting it again'))).toBe(true);
    expect(endedSaid).toEqual([{ build: 'fake', calibration: 'c' }]);
    await died.close();

    const silent = new Supervised({ program, args: ['silent', join(dir, 'm2')], aliveMs: 150, restartMs: 10, log });
    await silent.start();
    await until(() => silent.restarts === 1);
    expect(lines.some((l) => l.includes('stopped answering'))).toBe(true);
    await silent.close();

    const failing = new Supervised({ program, args: ['die-then-fail', join(dir, 'm3')], restartMs: 10, log });
    await failing.start();
    await until(() => failing.restarts >= 2);
    expect(lines.some((l) => l.includes('did not start again'))).toBe(true);
    await failing.close();
    const restarts = failing.restarts;
    await new Promise((r) => setTimeout(r, 100));
    expect(failing.restarts).toBe(restarts);
  });

  it('starts counting afresh after the machine sleeps, rather than ending a process that slept too', async () => {
    const lines: string[] = [];
    let clock = 0;
    const p = new Supervised({ program, args: ['silent', join(dir, 'm-sleep')], aliveMs: 300, restartMs: 10, now: () => clock, log: (l) => lines.push(l) });
    await p.start();
    await new Promise((r) => setTimeout(r, 150));
    // A long sleep: the watchdog's next tick comes far later than it should, by the clock.
    clock = 60_000;
    await new Promise((r) => setTimeout(r, 400));
    expect([p.restarts, lines]).toEqual([0, []]);
    // Then real silence, counted from the wake, still ends it.
    for (const t of [60_150, 60_300, 60_450]) {
      clock = t;
      await new Promise((r) => setTimeout(r, 120));
    }
    await until(() => p.restarts === 1);
    expect(lines.some((l) => l.includes('stopped answering'))).toBe(true);
    await p.close();
  });

  it('waits longer each time a start fails soon after it is ready, and goes back to the first delay after a stable run', async () => {
    const flapping = new Supervised({ program, args: ['flap'], restartMs: 10, stableMs: 60_000 });
    await flapping.start();
    await until(() => flapping.restarts >= 3);
    expect(flapping.backoff).toBeGreaterThanOrEqual(80);
    await flapping.close();
    // Arguments made afresh for each start; every run counts as stable here.
    let made = 0;
    const stable = new Supervised({ program, args: () => {
      made += 1;
      return ['flap'];
    }, restartMs: 10, stableMs: 0 });
    await stable.start();
    await until(() => stable.restarts >= 3);
    expect(stable.backoff).toBe(20);
    expect(made).toBeGreaterThanOrEqual(4);
    await stable.close();
  });

  it('kills a process that ignores the request to end', { timeout: 15_000 }, async () => {
    const p = new Supervised({ program, args: ['stubborn'], graceMs: 300 });
    await p.start();
    const pid = p.pid ?? 0;
    await p.close();
    expect(gone(pid)).toBe(true);
  });
});
