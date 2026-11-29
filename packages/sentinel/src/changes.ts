import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * What an attempt changed in the folders it may write (aas docs/console-plan.md, "Diffs"), so the console can show
 * it: a record of each file before the attempt, compared with the same files after. Text files up to `MAX_TEXT` keep
 * their text on both sides; others only their hash. Nothing here is trusted: it is a picture of what happened, for a
 * person to read. The folders are the agent's, so they are read defensively (security review of the console): never
 * through a link, never blocking on a FIFO, within a budget of bytes, and a folder swapped while being read is left
 * out. Whatever is left out is counted, and the count is shown, so nothing is hidden silently.
 */
export type FileChange = { readonly path: string; readonly change: 'added' | 'modified' | 'removed' | 'unexamined'; readonly before: string | null; readonly after: string | null };
export type Snapshot = { readonly files: ReadonlyMap<string, { readonly sha: string; readonly text: string | null }>; readonly unexamined: number };

/** The largest file whose text is kept, the most text kept in all, and the most files looked at. */
export const MAX_TEXT = 256 * 1024;
export const MAX_TOTAL = 16 * 1024 * 1024;
export const MAX_FILES = 5000;
/** The largest file hashed, and the most bytes hashed in all; past them a file is known by its size and time. */
export const MAX_HASH_FILE = 32 * 1024 * 1024;
export const MAX_HASHED = 256 * 1024 * 1024;
/** AAS's own folder and installed packages are never part of what an agent changed. */
const SKIP = new Set(['.aas', 'node_modules']);
/** Of version control, only what can run or redirect later: its hooks and its configuration. */
const GIT_KEPT = ['config', 'hooks'];

function textOf(data: Buffer): string | null {
  if (data.length > MAX_TEXT || data.includes(0)) return null;
  const text = data.toString('utf8');
  return Buffer.from(text, 'utf8').equals(data) ? text : null;
}

/** Each regular file under the roots, by path relative to `base`, with its hash and (when small text) its text. */
export function snapshot(roots: readonly string[], base: string): Snapshot {
  const out = new Map<string, { sha: string; text: string | null }>();
  let kept = 0;
  let hashed = 0;
  let unexamined = 0;
  const file = (path: string): void => {
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      // Gone, swapped for a link, or unreadable: never a reason to fail the attempt.
      unexamined += 1;
      return;
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        unexamined += 1;
        return;
      }
      if (st.size > MAX_HASH_FILE || hashed + st.size > MAX_HASHED) {
        // Too much to read: known by its size and time, so a change to either still shows.
        out.set(relative(base, path), { sha: `unread:${String(st.size)}:${String(st.mtimeMs)}`, text: null });
        return;
      }
      const data = Buffer.alloc(st.size);
      let got = 0;
      while (got < st.size) {
        const n = readSync(fd, data, got, st.size - got, got);
        if (n === 0) break;
        got += n;
      }
      hashed += got;
      const read = data.subarray(0, got);
      const text = kept + got <= MAX_TOTAL ? textOf(read) : null;
      if (text !== null) kept += got;
      out.set(relative(base, path), { sha: createHash('sha256').update(read).digest('hex'), text });
    } finally {
      closeSync(fd);
    }
  };
  const walk = (dir: string, only?: readonly string[]): void => {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st === undefined || !st.isDirectory()) return;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    // A folder swapped (for a link elsewhere, say) while it was listed is left out, never followed.
    const again = lstatSync(dir, { throwIfNoEntry: false });
    if (again === undefined || !again.isDirectory() || again.ino !== st.ino || again.dev !== st.dev) {
      unexamined += names.length;
      return;
    }
    for (const name of names.sort()) {
      if (only !== undefined && !only.includes(name)) continue;
      if (SKIP.has(name)) continue;
      if (out.size + unexamined >= MAX_FILES) {
        unexamined += 1;
        continue;
      }
      const path = join(dir, name);
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (entry === undefined) continue;
      if (entry.isDirectory()) walk(path, name === '.git' ? GIT_KEPT : undefined);
      else if (entry.isFile()) file(path);
    }
  };
  for (const root of roots) walk(root);
  return { files: out, unexamined };
}

/**
 * What differs between two pictures of the same folders, in path order; then, if either left files out, one entry
 * saying how many (its `after` is the count), so the person reading knows the picture is not whole.
 */
export function compare(before: Snapshot, after: Snapshot): FileChange[] {
  const changes: FileChange[] = [];
  for (const path of [...new Set([...before.files.keys(), ...after.files.keys()])].sort()) {
    const b = before.files.get(path);
    const a = after.files.get(path);
    if (b !== undefined && a !== undefined && b.sha === a.sha) continue;
    changes.push({ path, change: b === undefined ? 'added' : a === undefined ? 'removed' : 'modified', before: b?.text ?? null, after: a?.text ?? null });
  }
  const left = Math.max(before.unexamined, after.unexamined);
  if (left > 0) changes.push({ path: '', change: 'unexamined', before: null, after: String(left) });
  return changes;
}
