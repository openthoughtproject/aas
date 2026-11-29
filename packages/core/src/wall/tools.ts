import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import { fingerprint } from '../canonical/domain.js';
import type { Authority } from './authority.js';

/**
 * Tool manifests (catalogue "Tool"; decision log §25, §27). A tool's exact source and declared authority
 * are what get approved: the content hash covers both, the sandbox enforces exactly the declared authority,
 * and code on disk that differs from the hash is refused at run time.
 */

export type ToolSource = {
  readonly language: 'node';
  readonly entrypoint: string;
  readonly files: Readonly<Record<string, string>>;
};

export type ToolSpec = { readonly description: string; readonly declared: Authority; readonly source: ToolSource };
export type ToolManifest = { readonly lineage: string; readonly version: number; readonly spec: ToolSpec };

const FILE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}(\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}){0,7}$/;

/** Refuses a source that could escape its own directory or names an entrypoint it does not contain. */
export function checkToolSource(s: ToolSource): void {
  const bad = (why: string): never => {
    throw new AasFailure('usage.invalid_argument', `The tool's source is refused: ${why}.`, {});
  };
  const names = Object.keys(s.files);
  if (names.length === 0 || names.length > 64) bad('it has no files, or too many');
  if (names.some((n) => !FILE.test(n) || n.split('/').some((p) => p === '..' || p === '.'))) bad('a file name is not plain');
  if (!Object.hasOwn(s.files, s.entrypoint)) bad('its entrypoint is not one of its files');
}

/**
 * A reference to one tool version, `lineage@version`; a tool a library installed has `lib:<library>:` in front of its
 * name (Phase 7). Returns the lineage and version, or undefined for anything else.
 */
const TOOL_REF = /^((?:lib:[a-z0-9][a-z0-9._-]{0,63}:)?[a-z0-9][a-z0-9._-]{0,63})@([1-9][0-9]{0,8})$/;
export function parseToolRef(ref: string): { readonly lineage: string; readonly version: number } | undefined {
  const m = TOOL_REF.exec(ref);
  return m === null ? undefined : { lineage: m[1] ?? '', version: Number(m[2]) };
}

export function toolHash(spec: ToolSpec): string {
  return fingerprint('manifest/tool', spec as unknown as Json);
}

/** The scope a call's token is bound to: exactly this tool version and these arguments. */
export function callScope(m: ToolManifest, args: Json): Json {
  return { tool: `${m.lineage}@${String(m.version)}`, contentHash: toolHash(m.spec), args };
}
