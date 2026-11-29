import { afterEach, describe, expect, it, vi } from 'vitest';

describe('the bin entry point', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('runs the CLI with the process arguments and sets the exit code', async () => {
    const argv = process.argv;
    process.argv = ['node', 'aas', 'launch'];
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await import('../src/bin.js');
    } finally {
      process.argv = argv;
    }
    expect(stderr).toHaveBeenCalledWith('aas: Unknown command: launch (usage.unknown_command)\n');
    expect(process.exitCode).toBe(2);
  });
});
