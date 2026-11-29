import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/**
 * Reads a file that something untrusted may have placed (an agent's writable folder, a project folder): opened without
 * following a link and without waiting (a FIFO never blocks), then checked and read through the same descriptor, so
 * what is checked is what is read. Only a plain file of at most `maxBytes` is read; with `oneLink`, only one with no
 * other hard link. Anything else comes back as the reason, never as a hang or a read of something else.
 */
export type PlainRead = { readonly data: Buffer } | { readonly why: 'missing' | 'not a plain file' | 'too large' };

export function readPlainFile(path: string, maxBytes: number, oneLink = false): PlainRead {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    return { why: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'not a plain file' };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || (oneLink && st.nlink !== 1)) return { why: 'not a plain file' };
    if (st.size > maxBytes) return { why: 'too large' };
    const data = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, data, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    return { data: data.subarray(0, got) };
  } finally {
    closeSync(fd);
  }
}
