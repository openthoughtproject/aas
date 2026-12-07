/**
 * How numbers, money, times and ids read across the console: one place, so the same thing never reads two ways.
 */
export const ts = (t: string | null | undefined): number => (t ? Date.parse(t) : Number.NaN);

/** An amount the Sentinel sent ("0.14") with its currency: "$0.14", or "0.14 EUR" for a currency without a symbol here. */
export function money(amount: string | number | null | undefined, currency = 'USD'): string {
  const v = Number(amount ?? 0) || 0;
  const digits = v !== 0 && Math.abs(v) < 0.01 ? 4 : 2;
  const text = v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: digits });
  return currency === 'USD' ? `$${text}` : `${text} ${currency}`;
}

/** A length of time, short: "45s", "12m", "3h 05m", "2d 4h". */
export function duration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${String(m)}m ${String(s % 60).padStart(2, '0')}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${String(h)}h ${String(m % 60).padStart(2, '0')}m`;
  return `${String(Math.floor(h / 24))}d ${String(h % 24)}h`;
}

/** A length of time for an axis: whole minutes once past a minute ("25m", "1h 05m"). */
export function span(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${String(m)}m`;
  return `${String(Math.floor(m / 60))}h ${String(m % 60).padStart(2, '0')}m`;
}

/** How long ago (or how long until), short: "just now", "4m ago", "3h ago", "Nov 28". */
export function ago(t: string | null | undefined, now = Date.now()): string {
  const ms = ts(t);
  if (!Number.isFinite(ms)) return '—';
  const d = (now - ms) / 1000;
  if (d < -45) {
    const f = -d;
    if (f < 3600) return `in ${String(Math.round(f / 60))}m`;
    if (f < 86400) return `in ${String(Math.round(f / 3600))}h`;
    return `in ${String(Math.round(f / 86400))}d`;
  }
  const s = Math.max(0, d);
  if (s < 45) return 'just now';
  if (s < 3600) return `${String(Math.round(s / 60))}m ago`;
  if (s < 86400) return `${String(Math.round(s / 3600))}h ago`;
  if (s < 7 * 86400) return `${String(Math.round(s / 86400))}d ago`;
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** A moment in full, for tooltips and the record: "Nov 30, 2026, 11:37:40". */
export function full(t: string | null | undefined): string {
  const ms = ts(t);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleString('en-US', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** A clock time for logs: "11:37:40". */
export function clock(t: string | null | undefined): string {
  const ms = ts(t);
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

export const pct = (part: number, whole: number): number => (whole > 0 ? Math.max(0, Math.min(100, (part / whole) * 100)) : 0);

export const plural = (n: number, one: string, many = `${one}s`): string => `${String(n)} ${n === 1 ? one : many}`;

export const firstLine = (t: string): string => t.split('\n').find((l) => l.trim() !== '') ?? '';

// Ids name their group: tasks "<group>.<name>", planning "plan-<group>", checks "check-<group>...", attempts "<task>.<n>".
export function groupOfId(id: string): string | null {
  if (id.startsWith('plan-') || id.startsWith('check-')) return id.slice(id.indexOf('-') + 1).replace(/(\.again)?(\.\d+)?$/, '');
  return id.split('.')[0] ?? null;
}

export function taskName(id: string): string {
  if (id.startsWith('plan-')) return /\.again(\.\d+)?$/.test(id) ? 'Plan (second try)' : 'Plan';
  const g = groupOfId(id);
  return g !== null && id.startsWith(`${g}.`) ? id.slice(g.length + 1) : id;
}

export function attemptName(id: string): string {
  const i = id.lastIndexOf('.');
  return i > 0 ? `${taskName(id.slice(0, i))} #${id.slice(i + 1)}` : id;
}

export const isPlanning = (taskId: string): boolean => taskId.startsWith('plan-');
export const isCheck = (taskId: string): boolean => taskId.startsWith('check-');
