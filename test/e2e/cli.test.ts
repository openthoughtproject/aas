import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The built CLI as a separate process, the way a user or script runs it (docs/security/quality-gates.md).
// This suite is mandatory: if the build is missing it fails rather than skipping.
const bin = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));

function aas(...args: string[]) {
  return spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } });
}

describe('the packaged aas CLI', () => {
  it('has been built', () => {
    expect(existsSync(bin), `missing ${bin}: run pnpm build first`).toBe(true);
  });

  it('prints its version as JSON with exit code 0 and nothing on stderr', () => {
    const result = aas('--version', '--json');
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, data: { name: 'aas', version: '0.1.3' } });
  });

  it('exits 2 for an unknown command and explains on stderr', () => {
    const result = aas('launch');
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('usage.unknown_command');
  });

  it('runs with stdout discarded', () => {
    const result = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('prints no stack trace when the reader closes the pipe early', () => {
    // `true` exits without reading; whether the write races the close or not, there must be no stack.
    for (let i = 0; i < 5; i += 1) {
      const result = spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${bin}" --help | true`], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stderr).not.toMatch(/\n\s+at /);
    }
  });
});
