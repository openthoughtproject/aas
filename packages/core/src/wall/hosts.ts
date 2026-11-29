import { AasFailure } from '../failure.js';

/**
 * Hosts (docs/specs/constraints.md): lowercase DNS names in IDNA A-label form, no trailing dot, an
 * optional port (absent means 443 only), an optional leading `*.` wildcard matching subdomains of any
 * depth but never the apex. IP literals are refused in v1.
 */

export type Host = string & { readonly __brand: 'host' };
type Parsed = { wildcard: boolean; name: string; port: number };

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

export function parseHost(value: string): Parsed | undefined {
  const match = /^(\*\.)?([^:]+)(?::([0-9]{1,5}))?$/.exec(value);
  if (!match) return undefined;
  const [, star, name = '', portText] = match;
  const port = portText === undefined ? 443 : Number(portText);
  if (port < 1 || port > 65535 || (portText !== undefined && portText.startsWith('0'))) return undefined;
  if (name.length > 253 || name.endsWith('.')) return undefined;
  const labels = name.split('.');
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return undefined;
  if (/^[0-9]+$/.test(labels.at(-1) ?? '')) return undefined; // an IP literal, or a numeric TLD
  return { wildcard: star !== undefined, name, port };
}

export function isHost(value: string): value is Host {
  return parseHost(value) !== undefined;
}

export function host(value: string): Host {
  if (!isHost(value)) throw new AasFailure('usage.invalid_argument', 'Not a canonical host.', { host: value });
  return value;
}

function parsed(value: Host): Parsed {
  return parseHost(value) as Parsed;
}

function nameWithin(name: string, suffix: string): boolean {
  return name.endsWith(`.${suffix}`);
}

/** True if every host matched by `a` is matched by `b`. */
export function hostWithin(a: Host, b: Host): boolean {
  const x = parsed(a);
  const y = parsed(b);
  if (x.port !== y.port) return false;
  if (!y.wildcard) return !x.wildcard && x.name === y.name;
  return nameWithin(x.name, y.name) || (x.wildcard && x.name === y.name);
}

export function hostsSubset(a: readonly Host[], b: readonly Host[]): boolean {
  return a.every((h) => b.some((g) => hostWithin(h, g)));
}

export function hostsIntersect(a: readonly Host[], b: readonly Host[]): Host[] {
  const out = new Set<Host>();
  for (const h of a) {
    for (const g of b) {
      if (hostWithin(h, g)) out.add(h);
      else if (hostWithin(g, h)) out.add(g);
    }
  }
  const list = [...out].sort();
  return list.filter((h) => !list.some((g) => g !== h && hostWithin(h, g)));
}

export function hostsExcess(a: readonly Host[], b: readonly Host[]): Host[] {
  return a.filter((h) => !b.some((g) => hostWithin(h, g)));
}
