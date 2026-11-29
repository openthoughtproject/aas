import type { CanonicalPath } from './paths.js';
import { pathsIntersect, pathsSubset, within } from './paths.js';
import type { Host } from './hosts.js';
import { hostWithin } from './hosts.js';

/** Flows: data allowed to move from a source to a destination; denied unless listed (§27). */
export type ToolRef = { readonly kind: 'tool'; readonly name: string; readonly contentHash: string };
export type FlowSource =
  | { readonly paths: readonly CanonicalPath[] }
  | { readonly credential: string }
  | { readonly toolOutput: ToolRef }
  | { readonly projectContent: true };
export type FlowDestination = { readonly host: Host } | { readonly path: CanonicalPath };
export type Flow = { readonly from: FlowSource; readonly to: FlowDestination };

function sameTool(a: ToolRef, b: ToolRef): boolean {
  return a.name === b.name && a.contentHash === b.contentHash;
}

export function sourceWithin(a: FlowSource, b: FlowSource): boolean {
  if ('paths' in a) return 'paths' in b && pathsSubset(a.paths, b.paths);
  if ('credential' in a) return 'credential' in b && a.credential === b.credential;
  if ('toolOutput' in a) return 'toolOutput' in b && sameTool(a.toolOutput, b.toolOutput);
  return 'projectContent' in b;
}

export function sourceIntersect(a: FlowSource, b: FlowSource): FlowSource | undefined {
  if ('paths' in a && 'paths' in b) {
    const paths = pathsIntersect(a.paths, b.paths);
    return paths.length > 0 ? { paths } : undefined;
  }
  return sourceWithin(a, b) ? a : undefined;
}

export function destinationWithin(a: FlowDestination, b: FlowDestination): boolean {
  if ('host' in a) return 'host' in b && hostWithin(a.host, b.host);
  return 'path' in b && within(a.path, b.path);
}

export function destinationIntersect(a: FlowDestination, b: FlowDestination): FlowDestination | undefined {
  if (destinationWithin(a, b)) return a;
  if (destinationWithin(b, a)) return b;
  return undefined;
}

export function flowWithin(a: Flow, b: Flow): boolean {
  return sourceWithin(a.from, b.from) && destinationWithin(a.to, b.to);
}

export function flowsSubset(a: readonly Flow[], b: readonly Flow[]): boolean {
  return a.every((f) => b.some((g) => flowWithin(f, g)));
}

export function flowsExcess(a: readonly Flow[], b: readonly Flow[]): Flow[] {
  return a.filter((f) => !b.some((g) => flowWithin(f, g)));
}

/** Pairwise: every pair whose sources and destinations overlap contributes their intersection. */
export function flowsIntersect(a: readonly Flow[], b: readonly Flow[]): Flow[] {
  const out: Flow[] = [];
  for (const f of a) {
    for (const g of b) {
      const from = sourceIntersect(f.from, g.from);
      const to = destinationIntersect(f.to, g.to);
      if (from && to && !out.some((o) => flowWithin({ from, to }, o))) out.push({ from, to });
    }
  }
  return out;
}
