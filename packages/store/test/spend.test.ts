import { describe, expect, it } from 'vitest';
import { generateKeyPair, money, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, approvePrice, groupSpend, migrate, open, priceOf, recordSpend, spendSince, taskSpend } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const T = timestamp('2026-11-16T09:00:00.000Z');

describe('prices and the spend ledger', () => {
  it('uses the latest approved price, rounds each charge up, and sums spend by task, group and day', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: ['a1', 'a2'] });
    expect(priceOf(db, 'm')).toBeUndefined();
    approvePrice(db, { model: 'm', inputPerMTok: money(3_000_000n, 'USD'), outputPerMTok: money(15_000_000n, 'USD') }, 'human', T);
    approvePrice(db, { model: 'm', inputPerMTok: money(1_000_000n, 'USD'), outputPerMTok: money(2_000_000n, 'USD') }, 'human', T);
    const price = priceOf(db, 'm');
    expect(price?.inputPerMTok.microUnits).toBe(1_000_000n);
    if (price === undefined) return;
    expect(recordSpend(db, { attempt: 'a1', model: 'm', inputTokens: 3, outputTokens: 2, price }, T)).toEqual(money(7n, 'USD'));
    recordSpend(db, { attempt: 'a2', model: 'm', inputTokens: 1, outputTokens: 0, price }, timestamp('2026-11-17T01:00:00.000Z'));
    expect(taskSpend(db, 't-a1', 'USD')).toEqual(money(7n, 'USD'));
    expect(groupSpend(db, 'g', 'USD')).toEqual(money(8n, 'USD'));
    expect(spendSince(db, timestamp('2026-11-17T00:00:00.000Z'), 'USD')).toEqual(money(1n, 'USD'));
    expect(taskSpend(db, 't-a1', 'EUR')).toEqual(money(0n, 'EUR'));
    // Rounding up: a third of a micro-unit costs one.
    const third = { model: 'tiny', inputPerMTok: money(333_333n, 'USD'), outputPerMTok: money(0n, 'USD') };
    expect(recordSpend(db, { attempt: 'a1', model: 'tiny', inputTokens: 1, outputTokens: 0, price: third }, T)).toEqual(money(1n, 'USD'));
    expect(() => approvePrice(db, { model: 'x', inputPerMTok: money(1n, 'USD'), outputPerMTok: money(1n, 'EUR') }, 'human', T)).toThrow('one currency');
    expect(() => db.prepare('DELETE FROM spend_entries').run()).toThrow('append-only');
    expect(() => db.prepare('UPDATE model_prices SET input_per_mtok = 0').run()).toThrow('append-only');
  });

  it('charges prompt-cache tokens at their approved prices, or at the most a provider asks, and keeps them in the ledger', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: ['a1'] });
    const usd = (n: bigint) => money(n, 'USD');
    approvePrice(db, { model: 'cached', inputPerMTok: usd(2_000_000n), outputPerMTok: usd(10_000_000n), cacheWritePerMTok: usd(2_500_000n), cacheReadPerMTok: usd(200_000n) }, 'human', T);
    const priced = priceOf(db, 'cached');
    expect(priced?.cacheReadPerMTok).toEqual(usd(200_000n));
    if (priced === undefined) return;
    // 1M uncached at 2, 1M written at 2.50, 1M read at 0.20: 4.70 USD.
    expect(recordSpend(db, { attempt: 'a1', model: 'cached', inputTokens: 1_000_000, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, price: priced }, T)).toEqual(usd(4_700_000n));
    expect(db.prepare('SELECT cache_write_tokens AS w, cache_read_tokens AS r FROM spend_entries').get()).toEqual({ w: 1_000_000, r: 1_000_000 });
    // No cache prices approved: writes at twice the input price, reads at the input price, so never less than they cost.
    approvePrice(db, { model: 'plain', inputPerMTok: usd(2_000_000n), outputPerMTok: usd(10_000_000n) }, 'human', T);
    const plain = priceOf(db, 'plain');
    expect(plain).not.toHaveProperty('cacheWritePerMTok');
    if (plain === undefined) return;
    expect(recordSpend(db, { attempt: 'a1', model: 'plain', inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000, cacheReadTokens: 1_000_000, price: plain }, T)).toEqual(usd(6_000_000n));
    expect(() => approvePrice(db, { model: 'x', inputPerMTok: usd(1n), outputPerMTok: usd(1n), cacheReadPerMTok: money(1n, 'EUR') }, 'human', T)).toThrow('one currency');
  });
});
