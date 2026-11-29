import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { EXIT_CODES } from '@aas/core';

// The Rust helper and the TypeScript side must agree on exit codes (docs/specs/errors.md).
describe('exit codes', () => {
  it('match between the sandbox helper and @aas/core', () => {
    const lib = readFileSync(new URL('../../crates/sandbox-helper/src/lib.rs', import.meta.url), 'utf8');
    const rust: Record<string, number> = {};
    for (const m of lib.matchAll(/pub const EXIT_([A-Z_]+): i32 = (\d+);/g)) rust[(m[1] ?? '').toLowerCase()] = Number(m[2]);
    expect(Object.keys(rust).length).toBeGreaterThan(0);
    for (const [name, code] of Object.entries(rust)) expect(EXIT_CODES[name as keyof typeof EXIT_CODES]).toBe(code);
  });
});
