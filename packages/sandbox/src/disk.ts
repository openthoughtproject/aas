import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { AasFailure } from '@aas/core';
import { MAX_ENTRIES } from './linux.js';

/**
 * Bytes stored beneath some paths, counted without following symlinks (decision log §22; the Phase 2 disk
 * check). Neither kernel offers a per-sandbox quota without root, so the Sentinel measures each attempt's
 * writable trees and stops it past its allowance. A tree too large to measure is refused, never guessed.
 */
export function diskBytes(paths: readonly string[], maxEntries: number = MAX_ENTRIES): number {
  let total = 0;
  let seen = 0;
  const walk = (path: string): void => {
    let st;
    try {
      st = lstatSync(path);
    } catch {
      return;
    }
    seen += 1;
    if (seen > maxEntries) throw new AasFailure('unavailable.sandbox', 'The tree is too large to measure.', { limit: maxEntries });
    total += st.size;
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(path);
      } catch {
        return;
      }
      for (const name of names) walk(join(path, name));
    }
  };
  for (const p of paths) walk(p);
  return total;
}
