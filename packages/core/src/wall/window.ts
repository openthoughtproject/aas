import { AasFailure } from '../failure.js';

/** Time windows: `notBefore` inclusive, `notAfter` exclusive; timestamps RFC 3339 UTC with milliseconds. */
export type Timestamp = string & { readonly __brand: 'timestamp' };
export type Window = { readonly notBefore?: Timestamp; readonly notAfter?: Timestamp };

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export function isTimestamp(value: string): value is Timestamp {
  return TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
}

export function timestamp(value: string): Timestamp {
  if (!isTimestamp(value)) throw new AasFailure('usage.invalid_argument', 'Not a canonical timestamp.', { timestamp: value });
  return value;
}

const ms = (t: Timestamp | undefined, fallback: number): number => (t === undefined ? fallback : Date.parse(t));

export function windowIsEmpty(w: Window): boolean {
  return ms(w.notBefore, -Infinity) >= ms(w.notAfter, Infinity);
}

export function windowContains(w: Window, at: Timestamp): boolean {
  const t = Date.parse(at);
  return t >= ms(w.notBefore, -Infinity) && t < ms(w.notAfter, Infinity);
}

export function windowWithin(a: Window, b: Window): boolean {
  if (windowIsEmpty(a)) return true;
  return ms(a.notBefore, -Infinity) >= ms(b.notBefore, -Infinity) && ms(a.notAfter, Infinity) <= ms(b.notAfter, Infinity);
}

export function windowIntersect(a: Window, b: Window): Window {
  const start = ms(a.notBefore, -Infinity) >= ms(b.notBefore, -Infinity) ? a.notBefore : b.notBefore;
  const end = ms(a.notAfter, Infinity) <= ms(b.notAfter, Infinity) ? a.notAfter : b.notAfter;
  return { ...(start === undefined ? {} : { notBefore: start }), ...(end === undefined ? {} : { notAfter: end }) };
}
