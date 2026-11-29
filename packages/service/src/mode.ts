import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { AasFailure, standardPaths } from '@aas/core';

/**
 * Basic or Standard (decision log §42), from the record the installer writes as root when it sets up Standard mode.
 * Only root can make it, so a process in the human's account cannot fake Standard; and a record that is there but
 * does not hold up stops the Sentinel rather than letting it run as Basic (a tampered mode fails closed).
 */
export type Isolation = 'standard' | 'basic';

/** The record's place on this platform. */
export const modeFileFor = (platform: NodeJS.Platform): string => standardPaths(platform).mode;

/** The group a well-formed record names (the one the human reaches the Sentinel through), or undefined. */
export function modeGroup(path: string): number | undefined {
  try {
    const m = MODE_LINE.exec(readFileSync(path, 'utf8'));
    return m === null ? undefined : Number(m[2]);
  } catch {
    return undefined;
  }
}

/** The record's one line: the format, the mode, and the Sentinel's account. */
export const MODE_LINE = /^aas-mode\/1 standard uid=(\d{1,10}) gid=(\d{1,10})\n$/;

export type ModeCheck = {
  readonly path: string;
  /** The account this Sentinel runs as. */
  readonly uid: number;
  /** Who may own the record and every folder above it: root alone, except in tests. */
  readonly owners?: readonly number[];
};

function refuse(why: string, path: string): never {
  throw new AasFailure('denied.mode_not_permitted', `The Standard-mode record at ${path} ${why}; the Sentinel will not start until it is put right (reinstall AAS).`, { path });
}

/** Standard if the record is there and holds up; Basic if there is none; otherwise the Sentinel refuses to start. */
export function detectIsolation(o: ModeCheck): Isolation {
  const owners = o.owners ?? [0];
  let file;
  try {
    file = lstatSync(o.path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'basic';
    throw e;
  }
  if (!file.isFile()) refuse('is not a plain file', o.path);
  if (!owners.includes(file.uid) || (file.mode & 0o022) !== 0) refuse('is not owned by root alone', o.path);
  // Every folder above it, followed to where it really is, must be root's alone too, or the record could be swapped.
  for (let d = realpathSync(dirname(o.path)); ; d = dirname(d)) {
    const st = lstatSync(d);
    if (!owners.includes(st.uid) || (st.mode & 0o022) !== 0) refuse(`is in a folder (${d}) that others can change`, o.path);
    if (dirname(d) === d) break;
  }
  const m = MODE_LINE.exec(readFileSync(o.path, 'utf8'));
  if (m === null) refuse('is not a record AAS wrote', o.path);
  if (Number(m[1]) !== o.uid) {
    throw new AasFailure('denied.mode_not_permitted', `This machine runs AAS in Standard mode, where the Sentinel runs in its own account (uid ${String(m[1])}), not this one (uid ${String(o.uid)}); it will not start here.`, { path: o.path });
  }
  return 'standard';
}
