import type { DatabaseSync } from 'node:sqlite';
import type { Json, Timestamp } from '@aas/core';
import { AasFailure, canonicalise, strictParse } from '@aas/core';
import { audited } from './tx.js';

/** One of Laya's judgements (catalogue "Judgement"): an answer, or out of distribution and escalated. */
export type JudgementRecord = {
  readonly id: string;
  readonly subject: { readonly [k: string]: Json };
  readonly question: 'completion' | 'grant' | 'dedup';
  readonly engine: { readonly build: string; readonly calibration: string };
  readonly evidence: readonly string[];
  readonly inputTokens: number;
  /** SHA-256 of exactly what the engine read, and whether any of it was cut (ruling 5). */
  readonly inputHash?: string;
  readonly cut?: boolean;
  readonly at: Timestamp;
} & ({ readonly outOfDistribution: false; readonly pTrue: number } | { readonly outOfDistribution: true; readonly escalatedTo: string });

/** Parts per million, never a float in a record (§43). */
const ppm = (p: number): number => {
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new AasFailure('usage.invalid_argument', 'A probability is between 0 and 1.', {});
  return Math.round(p * 1_000_000);
};

export function recordJudgement(db: DatabaseSync, j: JudgementRecord): void {
  audited(db, j.at, { event: 'judgement.recorded', judgement: j.id, question: j.question, outOfDistribution: j.outOfDistribution }, () => {
    db.prepare('INSERT INTO judgements (id, subject, question, engine_build, calibration, evidence, input_tokens, input_sha256, cut, out_of_distribution, p_true_ppm, escalated_to, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(j.id, canonicalise(j.subject), j.question, j.engine.build, j.engine.calibration, canonicalise([...j.evidence]), j.inputTokens, j.inputHash ?? null, j.cut === true ? 1 : 0, j.outOfDistribution ? 1 : 0,
        j.outOfDistribution ? null : ppm(j.pTrue), j.outOfDistribution ? j.escalatedTo : null, j.at);
  });
}

/** The judgements on a subject (matched on its canonical form), oldest first. */
export function judgementsOf(db: DatabaseSync, subject: { readonly [k: string]: Json }): JudgementRecord[] {
  const rows = db.prepare('SELECT * FROM judgements WHERE subject = ? ORDER BY at, id').all(canonicalise(subject)) as {
    id: string; subject: string; question: JudgementRecord['question']; engine_build: string; calibration: string; evidence: string; input_tokens: number; input_sha256: string | null; cut: number; out_of_distribution: number; p_true_ppm: number | null; escalated_to: string | null; at: Timestamp;
  }[];
  return rows.map((r) => {
    const base = { id: r.id, subject: strictParse(r.subject) as { [k: string]: Json }, question: r.question, engine: { build: r.engine_build, calibration: r.calibration }, evidence: strictParse(r.evidence) as string[], inputTokens: r.input_tokens, ...(r.input_sha256 === null ? {} : { inputHash: r.input_sha256 }), ...(r.cut === 1 ? { cut: true } : {}), at: r.at };
    return r.out_of_distribution === 1 ? { ...base, outOfDistribution: true as const, escalatedTo: String(r.escalated_to) } : { ...base, outOfDistribution: false as const, pTrue: Number(r.p_true_ppm) / 1_000_000 };
  });
}
