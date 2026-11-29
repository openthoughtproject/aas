import type { DatabaseSync } from 'node:sqlite';
import type { Money, Timestamp } from '@aas/core';
import { AasFailure, charge, money } from '@aas/core';
import { audited } from './tx.js';

/**
 * Model prices and the spend ledger (decision log §18, §32, §53). Spend is the usage a provider reported
 * times a price the human approved, summed from the ledger whenever it is needed.
 */

/**
 * A model's price per million tokens. Prompt-cache writes and reads have prices of their own; one not approved is
 * charged at the most a provider asks for it (a write at twice the input price, a read at the input price), so cached
 * input is never counted at less than it cost.
 */
export type Price = { readonly model: string; readonly inputPerMTok: Money; readonly outputPerMTok: Money; readonly cacheWritePerMTok?: Money; readonly cacheReadPerMTok?: Money };

export function approvePrice(db: DatabaseSync, p: Price, approvedBy: string, at: Timestamp): void {
  const currency = p.inputPerMTok.currency;
  if ([p.outputPerMTok, p.cacheWritePerMTok, p.cacheReadPerMTok].some((m) => m !== undefined && m.currency !== currency)) throw new AasFailure('denied.currency_mismatch', 'A price is in one currency.', {});
  audited(db, at, { event: 'price.approved', model: p.model, currency, by: approvedBy }, () => {
    db.prepare('INSERT INTO model_prices (model, currency, input_per_mtok, output_per_mtok, cache_write_per_mtok, cache_read_per_mtok, approved_by, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(p.model, currency, p.inputPerMTok.microUnits, p.outputPerMTok.microUnits, p.cacheWritePerMTok?.microUnits ?? null, p.cacheReadPerMTok?.microUnits ?? null, approvedBy, at);
  });
}

/** The latest approved price for a model, or none: a model with no approved price is not used. */
export function priceOf(db: DatabaseSync, model: string): Price | undefined {
  const row = db.prepare('SELECT currency, input_per_mtok, output_per_mtok, cache_write_per_mtok, cache_read_per_mtok FROM model_prices WHERE model = ? ORDER BY seq DESC LIMIT 1').get(model) as { currency: string; input_per_mtok: number | bigint; output_per_mtok: number | bigint; cache_write_per_mtok: number | bigint | null; cache_read_per_mtok: number | bigint | null } | undefined;
  if (row === undefined) return undefined;
  const m = (v: number | bigint): Money => money(BigInt(v), row.currency);
  return {
    model, inputPerMTok: m(row.input_per_mtok), outputPerMTok: m(row.output_per_mtok),
    ...(row.cache_write_per_mtok === null ? {} : { cacheWritePerMTok: m(row.cache_write_per_mtok) }), ...(row.cache_read_per_mtok === null ? {} : { cacheReadPerMTok: m(row.cache_read_per_mtok) }),
  };
}

/** Records one model request's cost, rounded up, and returns it. */
export function recordSpend(db: DatabaseSync, e: { attempt: string; model: string; inputTokens: number; outputTokens: number; cacheWriteTokens?: number; cacheReadTokens?: number; price: Price }, at: Timestamp): Money {
  const currency = e.price.inputPerMTok.currency;
  const input = e.price.inputPerMTok.microUnits;
  const part = (tokens: number, perMTok: bigint): bigint => charge(BigInt(tokens), perMTok, 1_000_000n, currency).microUnits;
  const cacheWrite = e.cacheWriteTokens ?? 0;
  const cacheRead = e.cacheReadTokens ?? 0;
  const cost = money(
    part(e.inputTokens, input) + part(e.outputTokens, e.price.outputPerMTok.microUnits)
      + part(cacheWrite, e.price.cacheWritePerMTok?.microUnits ?? input * 2n) + part(cacheRead, e.price.cacheReadPerMTok?.microUnits ?? input),
    currency,
  );
  audited(db, at, { event: 'spend.recorded', attempt: e.attempt, model: e.model, cost: cost.microUnits.toString(), currency }, () => {
    db.prepare('INSERT INTO spend_entries (attempt, model, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, cost, currency, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(e.attempt, e.model, e.inputTokens, e.outputTokens, cacheWrite, cacheRead, cost.microUnits, currency, at);
  });
  return cost;
}

function sum(db: DatabaseSync, sql: string, currency: string, ...args: (string | number)[]): Money {
  const row = db.prepare(sql).get(...args, currency) as { total: number | bigint | null };
  return money(BigInt(row.total ?? 0), currency);
}

/** What a task has spent, across all its attempts (retries count). */
export function taskSpend(db: DatabaseSync, task: string, currency: string): Money {
  return sum(db, 'SELECT SUM(s.cost) AS total FROM spend_entries s JOIN attempts a ON a.id = s.attempt WHERE a.task = ? AND s.currency = ?', currency, task);
}

/** What a group has spent, across all its tasks. */
export function groupSpend(db: DatabaseSync, group: string, currency: string): Money {
  return sum(db, 'SELECT SUM(s.cost) AS total FROM spend_entries s JOIN attempts a ON a.id = s.attempt JOIN tasks t ON t.id = a.task WHERE t.group_id = ? AND s.currency = ?', currency, group);
}

/** What the project has spent since `since` (for the daily budget). */
export function spendSince(db: DatabaseSync, since: Timestamp, currency: string): Money {
  return sum(db, 'SELECT SUM(cost) AS total FROM spend_entries WHERE at >= ? AND currency = ?', currency, since);
}
