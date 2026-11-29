import type { Json } from '@aas/core';
import { AasFailure } from '@aas/core';
import type { LibraryBody } from './model.js';
import { bodyJson } from './model.js';

/**
 * Screening (decision log §16, §29, §31, §59 ruling 6). Credentials are refused wherever they appear, and
 * that includes hidden in an encoding: every string is also read decoded (base64, hex, URL encoding, \u and
 * \x escapes, reversed, split strings joined, look-alike and invisible characters folded), up to three layers
 * deep. Personal details (email addresses, phone numbers, home folder paths) are reported for the human to
 * review, not refused. Best effort by nature (§16): it narrows what can leak, and the human still reviews.
 */

export type Finding = { readonly where: string; readonly kind: string; readonly sample: string };
export type Screening = { readonly secrets: readonly Finding[]; readonly personal: readonly Finding[] };

const SECRETS: readonly (readonly [string, RegExp])[] = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}|hooks\.slack\.com\/services\/[A-Za-z0-9/]+/],
  ['model API key', /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Stripe key', /\b(sk|rk)_(live|test)_[0-9A-Za-z]{16,}/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['AAS token or key', /\baas_(tok|key|sk)_[A-Za-z0-9_-]{8,}/],
  ['password in a URL', /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
];
/** A key-like name given a literal value that looks random: a credential written into the code. */
const ASSIGNED = /(secret|token|passw(or)?d|pwd|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|auth[-_]?key|credential)["']?\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/gi;
const PERSONAL: readonly (readonly [string, RegExp])[] = [
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['phone number', /(?<![\w.])\+?\d[\d ().-]{8,}\d(?![\w.])/],
  ['home folder path', /(\/Users\/|\/home\/|C:\\Users\\)[A-Za-z0-9._-]+/],
];

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what this looks for
const printable = (s: string): boolean => s.length > 0 && !/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(s);

/** The ways one string can be read: decoded each of the ways an encoding could hide something. */
function readings(s: string): string[] {
  const out = new Set<string>();
  // Invisible characters dropped and look-alikes folded.
  out.add(s.normalize('NFKC').replace(/[\u200b-\u200f\u2060\ufeff\u00ad]/g, ''));
  // Split strings joined: "AKIA" + "ABC..." or ['AKIA', 'ABC'].join('').
  out.add(s.replace(/["'`]\s*[+,]\s*["'`]/g, ''));
  out.add(Array.from(s).reverse().join(''));
  for (const m of s.matchAll(/[A-Za-z0-9+/_-]{16,}={0,2}/g)) {
    const b = Buffer.from(m[0].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    if (printable(b)) out.add(b);
  }
  for (const m of s.matchAll(/(?:[0-9a-fA-F]{2}){12,}/g)) {
    const b = Buffer.from(m[0], 'hex').toString('utf8');
    if (printable(b)) out.add(b);
  }
  if (/%[0-9a-fA-F]{2}/.test(s)) {
    try {
      out.add(decodeURIComponent(s));
    } catch {
      out.add(s.replace(/%([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))));
    }
  }
  if (/\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}/.test(s)) out.add(s.replace(/\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (_, u: string | undefined, x: string | undefined) => String.fromCharCode(parseInt(u ?? x ?? '0', 16))));
  out.delete(s);
  return [...out];
}

const mask = (s: string): string => (s.length <= 8 ? '****' : `${s.slice(0, 4)}…(${String(s.length)} characters)`);

/** Screens one string, and every reading of it up to three layers deep. */
function screenText(where: string, text: string, found: { secrets: Finding[]; personal: Finding[] }): void {
  const seen = new Set<string>([text]);
  let layer = [text];
  for (let depth = 0; depth <= 3 && layer.length > 0; depth += 1) {
    const next: string[] = [];
    for (const t of layer) {
      for (const [kind, re] of SECRETS) {
        const m = re.exec(t);
        if (m !== null) found.secrets.push({ where, kind: depth === 0 ? kind : `${kind}, encoded`, sample: mask(m[0]) });
      }
      for (const m of t.matchAll(ASSIGNED)) {
        const value = m[3] ?? '';
        if (entropy(value) >= 3.5 && !/^(process\.env|\$\{|<|%|\{\{)/.test(value)) found.secrets.push({ where, kind: depth === 0 ? 'credential in the code' : 'credential in the code, encoded', sample: mask(value) });
      }
      if (depth === 0) for (const [kind, re] of PERSONAL) {
        const m = re.exec(t);
        if (m !== null) found.personal.push({ where, kind, sample: m[0] });
      }
      if (depth < 3) for (const r of readings(t)) {
        if (seen.has(r)) continue;
        // Too much encoded text to read every way: refused, never passed unread.
        if (seen.size >= 256) {
          found.secrets.push({ where, kind: 'too much encoded text to screen', sample: mask(text) });
          return;
        }
        seen.add(r);
        next.push(r);
      }
    }
    layer = next;
  }
}

/** Screens every string in a JSON value, each named by where it sits. */
export function screen(value: Json, where = ''): Screening {
  const found = { secrets: [] as Finding[], personal: [] as Finding[] };
  const walk = (v: Json, at: string): void => {
    if (typeof v === 'string') screenText(at, v, found);
    else if (Array.isArray(v)) v.forEach((x, i) => { walk(x, `${at}[${String(i)}]`); });
    else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      screenText(`${at}.${k} (name)`, k, found);
      walk(x, at === '' ? k : `${at}.${k}`);
    }
  };
  walk(value, where);
  const unique = (fs: Finding[]): Finding[] => [...new Map(fs.map((f) => [`${f.where}|${f.kind}|${f.sample}`, f])).values()];
  return { secrets: unique(found.secrets), personal: unique(found.personal) };
}

/** Screens a library; refuses it outright if it holds anything that looks like a credential. */
export function screenLibrary(body: LibraryBody): Screening {
  const s = screen(bodyJson(body));
  if (s.secrets.length > 0) throw new AasFailure('denied.outside_authority', `The library holds what looks like a credential (${s.secrets.map((f) => `${f.kind} at ${f.where}`).slice(0, 5).join('; ')}); credentials never ship (§29).`, { found: s.secrets.length });
  return s;
}
