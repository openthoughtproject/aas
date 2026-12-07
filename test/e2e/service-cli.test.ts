import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

// The built aas-sentinel and aas programs, as separate processes, the way a person runs them.
// The Sentinel, through the test launcher, which never reads this machine's Standard-mode record.
const sentinel = fileURLToPath(new URL('../support/sentinel-bin.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const dir = realpathSync(mkdtempSync('/tmp/aas-svc-cli-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const aas = (...a: string[]) => spawnSync(process.execPath, ['--no-warnings', cli, ...a], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });

describe('aas-sentinel with the aas command line', () => {
  it('serves the projects aas init gives it, answers the command line in them, and stops cleanly', { timeout: 60_000 }, async () => {
    const state = join(dir, 'state');
    const child = spawn(process.execPath, ['--no-warnings', sentinel, '--state-dir', state, '--helper', helper], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    // Generous waits: with the whole suite running at once, starting the nodes can take a while.
    for (let i = 0; i < 300 && !existsSync(join(state, 'host.sock')); i += 1) await new Promise((r) => setTimeout(r, 50));
    for (let i = 0; i < 600 && !err.includes('serving'); i += 1) await new Promise((r) => setTimeout(r, 25));
    // The service and its nodes: three on 4 or more cores, two on 2 or 3.
    expect(err).toContain(` nodes serving every project on ${join(state, 'host.sock')}, in Basic mode`);

    const project = join(dir, 'novel');
    mkdirSync(project);
    expect(aas('init', '--name', 'novelist', '--commit-library', 'yes', '--dir', project, '--state-dir', state).stdout).toContain('The Sentinel serves this project.');
    const at = ['--state-dir', state, '--dir', project];
    expect(JSON.parse(aas('status', ...at, '--json').stdout)).toMatchObject({ ok: true, data: { attempts: [] } });
    expect(aas('grant', ...at).stdout).toMatch(/^Asked\. Approve it with: aas approve grant-[0-9a-f]{16}\n$/);
    expect(aas('library', ...at).status).toBe(0);
    expect(JSON.parse(aas('install', join(dir, 'missing.library.yaml'), ...at, '--json').stdout)).toMatchObject({ ok: false });
    expect(aas('install', 'git+https://example.com/r.git', ...at).stderr).toContain('git+https://host/repo.git#ref:path');

    // A second one on the same machine refuses to start.
    const second = spawnSync(process.execPath, ['--no-warnings', sentinel, '--state-dir', state, '--helper', helper], { encoding: 'utf8' });
    expect(second.status).toBe(1);
    expect(JSON.parse(second.stderr)).toMatchObject({ level: 'error', event: 'start_failed', message: 'Another aas-sentinel is already serving this machine.' });

    const exited = new Promise<number | null>((r) => child.on('exit', r));
    child.kill('SIGTERM');
    expect(await exited).toBe(0);
  });
});
