import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Json, Timestamp } from '@aas/core';
import { AasFailure, cleanView, money } from '@aas/core';
import type { ProjectFile } from '@aas/library';
import { parseBudget } from '@aas/sentinel';
import { addRequest, approvePrice, audited, request } from '@aas/store';

/**
 * Model prices (decision log §18, §53, §80): spend is a provider's reported usage times a price you approved, and
 * a model with no approved price is never used. `aas price` asks; the price is recorded once you approve exactly
 * it with your passkey.
 */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

function text(v: Json | undefined, what: string): string {
  if (typeof v !== 'string') throw new AasFailure('usage.invalid_argument', `Give ${what}.`, {});
  return v;
}

/** Asks you to approve a model's price per million input and output tokens; returns the request. */
export function requestPrice(db: DatabaseSync, p: ProjectFile, r: { readonly [k: string]: Json }, now: () => Timestamp): { request: string; model: string } {
  const model = text(r.model, 'the model, as its provider names it');
  if (!MODEL.test(model)) throw new AasFailure('usage.invalid_argument', 'A model is named as its provider names it, like claude-sonnet-5-5.', { model });
  const inputText = text(r.input, 'its price per million input tokens with --input, like "3.00 USD"');
  const outputText = text(r.output, 'its price per million output tokens with --output, like "15.00 USD"');
  const input = parseBudget(inputText);
  const output = parseBudget(outputText);
  // Prompt-cache rates are optional: without them cached input is charged at the most a provider asks.
  const cacheWriteText = r.cacheWrite === undefined ? undefined : text(r.cacheWrite, 'the cache write price, like "2.50 USD"');
  const cacheReadText = r.cacheRead === undefined ? undefined : text(r.cacheRead, 'the cache read price, like "0.20 USD"');
  const cacheWrite = cacheWriteText === undefined ? undefined : parseBudget(cacheWriteText);
  const cacheRead = cacheReadText === undefined ? undefined : parseBudget(cacheReadText);
  if ([output, cacheWrite, cacheRead].some((m) => m !== undefined && m.currency !== input.currency)) throw new AasFailure('denied.currency_mismatch', 'A price is in one currency.', {});
  const subject = {
    ask: 'price', model, currency: input.currency, input: input.microUnits.toString(), output: output.microUnits.toString(),
    ...(cacheWrite === undefined ? {} : { cacheWrite: cacheWrite.microUnits.toString() }), ...(cacheRead === undefined ? {} : { cacheRead: cacheRead.microUnits.toString() }),
  };
  const same = `price-${createHash('sha256').update(JSON.stringify(subject)).digest('hex').slice(0, 16)}`;
  // The same price asked again while it waits is the same request; once decided, asking again is a new one.
  const id = request(db, same)?.decided === true ? `${same}-${randomBytes(3).toString('hex')}` : same;
  if (request(db, id) === undefined) {
    const view = [
      `Approve this price for the model ${model}?`,
      `Input: ${inputText} per million tokens. Output: ${outputText} per million tokens.`,
      `Prompt cache: writes ${cacheWriteText ?? `at twice the input price`}, reads ${cacheReadText ?? 'at the input price'}, per million tokens.`,
      'Every request to this model is counted against its budgets at this price.',
      ...(typeof r.listed === 'string' ? [`Suggested by this release's price list of ${r.listed}; check it against your provider's prices.`] : []),
    ].join('\n');
    addRequest(db, { id, projectId: p.id, subject, view: cleanView(view), requestedBy: { human: true }, requestedAt: now(), preset: p.autonomy });
  }
  return { request: id, model };
}

/** Records each price you approved that is not recorded yet; returns their models. */
export function completePrices(db: DatabaseSync, now: () => Timestamp): string[] {
  const rows = db.prepare(`SELECT r.id, a.credential, json_extract(r.body, '$.subject') AS subject FROM approval_requests r JOIN approvals a ON a.request = r.id
    WHERE a.decision = 'approve' AND json_extract(r.body, '$.subject.ask') = 'price'
      AND NOT EXISTS (SELECT 1 FROM handled_requests h WHERE h.request = r.id) ORDER BY r.requested_at`).all() as { id: string; credential: string; subject: string }[];
  const recorded: string[] = [];
  for (const r of rows) {
    const s = JSON.parse(r.subject) as { model: string; currency: string; input: string; output: string; cacheWrite?: string; cacheRead?: string };
    const m = (v: string) => money(BigInt(v), s.currency);
    const at = now();
    // The price and the request's being acted on, together or not at all.
    audited(db, at, { event: 'price.recorded', request: r.id, model: s.model }, () => {
      approvePrice(db, {
        model: s.model, inputPerMTok: m(s.input), outputPerMTok: m(s.output),
        ...(s.cacheWrite === undefined ? {} : { cacheWritePerMTok: m(s.cacheWrite) }), ...(s.cacheRead === undefined ? {} : { cacheReadPerMTok: m(s.cacheRead) }),
      }, `passkey:${r.credential}`, at);
      db.prepare('INSERT INTO handled_requests (request, at) VALUES (?, ?)').run(r.id, at);
    });
    recorded.push(s.model);
  }
  return recorded;
}
