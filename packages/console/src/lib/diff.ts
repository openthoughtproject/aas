/**
 * Line diff for what an attempt changed (the before and after the Sentinel kept): a longest-common-subsequence diff,
 * removed lines paired with the added lines that replaced them so the changed words can be marked, and unchanged
 * runs folded to three lines of context.
 */
export type Line = { readonly kind: 'same' | 'del' | 'add'; readonly text: string; readonly old: number | null; readonly new: number | null; pair?: string };
export type Hunk = { readonly kind: 'lines'; readonly lines: readonly Line[] } | { readonly kind: 'fold'; readonly count: number; readonly lines: readonly Line[] };

const LIMIT = 4_000_000;

export function diffLines(before: string | null, after: string | null): Line[] | null {
  const x = before === null ? [] : before.split('\n');
  const y = after === null ? [] : after.split('\n');
  if (x.length * y.length > LIMIT) return null;
  const L = Array.from({ length: x.length + 1 }, () => new Uint32Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i -= 1) {
    const row = L[i] as Uint32Array;
    const below = L[i + 1] as Uint32Array;
    for (let j = y.length - 1; j >= 0; j -= 1) row[j] = x[i] === y[j] ? (below[j + 1] as number) + 1 : Math.max(below[j] as number, row[j + 1] as number);
  }
  const out: Line[] = [];
  let i = 0;
  let j = 0;
  let o = 0;
  let n = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      o += 1;
      n += 1;
      out.push({ kind: 'same', text: x[i] as string, old: o, new: n });
      i += 1;
      j += 1;
    } else if (i < x.length && (j === y.length || ((L[i + 1] as Uint32Array)[j] as number) >= ((L[i] as Uint32Array)[j + 1] as number))) {
      o += 1;
      out.push({ kind: 'del', text: x[i] as string, old: o, new: null });
      i += 1;
    } else {
      n += 1;
      out.push({ kind: 'add', text: y[j] as string, old: null, new: n });
      j += 1;
    }
  }
  for (let s = 0; s < out.length; ) {
    if (out[s]?.kind !== 'del') {
      s += 1;
      continue;
    }
    let e = s;
    while (e < out.length && out[e]?.kind === 'del') e += 1;
    let f = e;
    while (f < out.length && out[f]?.kind === 'add') f += 1;
    for (let q = 0; q < Math.min(e - s, f - e); q += 1) {
      const a = out[s + q] as Line;
      const b = out[e + q] as Line;
      a.pair = b.text;
      b.pair = a.text;
    }
    s = Math.max(e, f);
  }
  return out;
}

/** Unchanged runs longer than twice the context are folded, keeping `context` lines either side of each change. */
export function hunks(lines: readonly Line[], context = 3): Hunk[] {
  const out: Hunk[] = [];
  let buf: Line[] = [];
  let same: Line[] = [];
  const flushSame = (atEnd: boolean, atStart: boolean): void => {
    if (same.length === 0) return;
    const keepHead = atStart ? 0 : context;
    const keepTail = atEnd ? 0 : context;
    if (same.length > keepHead + keepTail + 1) {
      buf.push(...same.slice(0, keepHead));
      if (buf.length > 0) out.push({ kind: 'lines', lines: buf });
      out.push({ kind: 'fold', count: same.length - keepHead - keepTail, lines: same.slice(keepHead, same.length - keepTail) });
      buf = same.slice(same.length - keepTail);
    } else buf.push(...same);
    same = [];
  };
  let started = false;
  for (const l of lines) {
    if (l.kind === 'same') same.push(l);
    else {
      flushSame(false, !started);
      started = true;
      buf.push(l);
    }
  }
  flushSame(true, !started);
  if (buf.length > 0) out.push({ kind: 'lines', lines: buf });
  return out;
}

/** The words of a changed line that differ from its pair: [text, changed] pieces. */
export function words(text: string, pair: string | undefined): [string, boolean][] {
  if (pair === undefined) return [[text, false]];
  const a = text.split(/(\s+|[^\w\s])/).filter((t) => t !== '');
  const b = pair.split(/(\s+|[^\w\s])/).filter((t) => t !== '');
  if (a.length * b.length > 40_000) return [[text, false]];
  const L = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) (L[i] as Uint16Array)[j] = a[i] === b[j] ? ((L[i + 1] as Uint16Array)[j + 1] as number) + 1 : Math.max((L[i + 1] as Uint16Array)[j] as number, (L[i] as Uint16Array)[j + 1] as number);
  const out: [string, boolean][] = [];
  let i = 0;
  let j = 0;
  while (i < a.length) {
    if (j < b.length && a[i] === b[j]) {
      out.push([a[i] as string, false]);
      i += 1;
      j += 1;
    } else if (j < b.length && ((L[i + 1] as Uint16Array)[j] as number) < ((L[i] as Uint16Array)[j + 1] as number)) j += 1;
    else {
      out.push([a[i] as string, true]);
      i += 1;
    }
  }
  return out;
}
