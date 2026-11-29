import { createHash } from 'node:crypto';
import type { Authority } from '@aas/core';
import type { Question } from './assemble.js';
import { assemble, readsAsEnglish } from './assemble.js';
import type { Engine } from './laya.js';
import type { CompletionFacts, DedupFacts, GrantFacts } from './rules.js';
import type { LayaOpinion } from './verdicts.js';
import { opinionOf } from './verdicts.js';

/**
 * Laya's second opinion on one question (decision log §15, §39, §40): input assembled and capped in code,
 * the language gate, then the engine. Input that does not read as English or does not fit is out of
 * distribution; a missing or failing engine is unavailable. Either way the opinion is "none", and the
 * verdict functions fail closed on it.
 */
export type SecondOpinion = {
  readonly opinion: LayaOpinion;
  /** What to record (catalogue "Judgement"), when the engine was asked or the input was out of distribution. */
  readonly judgement?: { readonly build: string; readonly calibration: string; readonly inputTokens: number; readonly inputHash: string; readonly cut: boolean } & ({ readonly outOfDistribution: false; readonly pTrue: number } | { readonly outOfDistribution: true });
};

export async function secondOpinion(engine: Engine | undefined, question: 'completion', facts: CompletionFacts): Promise<SecondOpinion>;
export async function secondOpinion(engine: Engine | undefined, question: 'grant', facts: GrantFacts): Promise<SecondOpinion>;
export async function secondOpinion(engine: Engine | undefined, question: 'dedup', facts: DedupFacts): Promise<SecondOpinion>;
export async function secondOpinion(engine: Engine | undefined, question: Question, facts: CompletionFacts | GrantFacts | DedupFacts): Promise<SecondOpinion> {
  const { statement, state, cut } = question === 'completion' ? assemble('completion', facts as CompletionFacts) : question === 'grant' ? assemble('grant', facts as GrantFacts) : assemble('dedup', facts as DedupFacts);
  if (engine === undefined) return { opinion: { kind: 'no_opinion', why: 'unavailable' } };
  // What Laya read, by hash, so the record can be checked against the input it came from.
  const inputHash = createHash('sha256').update(`${statement}\n${state}`).digest('hex');
  const ood = (inputTokens: number): SecondOpinion => ({ opinion: { kind: 'no_opinion', why: 'out_of_distribution' }, judgement: { build: engine.build, calibration: engine.calibration, inputTokens: Math.min(inputTokens, 512), inputHash, cut, outOfDistribution: true } });
  // The gate reads what came from the work, not AAS's own template around it.
  if (!readsAsEnglish(textOf(facts))) return ood(0);
  let answer;
  try {
    answer = await engine.noul(statement, state);
  } catch {
    return { opinion: { kind: 'no_opinion', why: 'unavailable' } };
  }
  if (!answer.ok) return answer.why === 'too_long' ? ood(answer.inputTokens ?? 512) : { opinion: { kind: 'no_opinion', why: 'unavailable' } };
  return { opinion: opinionOf(answer.pTrue), judgement: { build: engine.build, calibration: engine.calibration, inputTokens: answer.inputTokens, inputHash, cut, outOfDistribution: false, pTrue: answer.pTrue } };
}

/** Every piece of text in the facts, in order. */
export function textOf(facts: CompletionFacts | GrantFacts | DedupFacts): string {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(facts);
  return out.join('\n');
}

/** An authority as the lines of prose a ceiling is written in, for Laya to read (it never decides on them). */
export function describeAuthority(a: Authority): string[] {
  const lines: string[] = [];
  for (const p of a.files.read) lines.push(`Read files under ${p}`);
  for (const p of a.files.write) lines.push(`Write files under ${p}`);
  if (a.network.mode === 'open') lines.push('Reach any host on the network');
  else if (a.network.mode === 'allowlist') lines.push(`Reach these hosts on the network: ${a.network.hosts.join(', ')}`);
  else lines.push('No network access');
  for (const c of a.commands) lines.push(`Run the command ${c}`);
  for (const c of a.credentials) lines.push(`Use the credential ${c}`);
  if (a.flows.length > 0) lines.push(`Send data along ${String(a.flows.length)} declared flows`);
  return lines;
}
