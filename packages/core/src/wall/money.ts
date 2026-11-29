import { AasFailure } from '../failure.js';

/** Money (docs/specs/money.md): integer millionths of the major unit, bounded to int64, never converted. */
export type Money = { readonly microUnits: bigint; readonly currency: string };

export const MAX_MICRO_UNITS = (1n << 63n) - 1n;

export function isMoney(value: Money): boolean {
  return /^[A-Z]{3}$/.test(value.currency) && value.microUnits >= 0n && value.microUnits <= MAX_MICRO_UNITS;
}

export function money(microUnits: bigint, currency: string): Money {
  const value = { microUnits, currency };
  if (!isMoney(value)) throw new AasFailure('usage.invalid_argument', 'Not a valid amount of money.', { microUnits, currency });
  return value;
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) throw new AasFailure('denied.currency_mismatch', 'Amounts in different currencies are never combined.', { a: a.currency, b: b.currency });
}

export function addMoney(a: Money, b: Money): Money {
  sameCurrency(a, b);
  const total = a.microUnits + b.microUnits;
  if (total > MAX_MICRO_UNITS) throw new AasFailure('denied.budget_exceeded', 'The amount exceeds the largest budget AAS can hold.', {});
  return { microUnits: total, currency: a.currency };
}

/** A charge of `units × priceNumerator / priceDenominator` micro-units, rounded up (costs never round down). */
export function charge(units: bigint, priceNumerator: bigint, priceDenominator: bigint, currency: string): Money {
  if (units < 0n || priceNumerator < 0n || priceDenominator <= 0n) throw new AasFailure('usage.invalid_argument', 'Charges are non-negative with a positive denominator.', {});
  const product = units * priceNumerator;
  return money((product + priceDenominator - 1n) / priceDenominator, currency);
}

export function moneyWithin(a: Money, b: Money): boolean {
  return a.currency === b.currency && a.microUnits <= b.microUnits;
}

/** The smaller of two budgets in one currency; different currencies have no intersection. */
export function moneyIntersect(a: Money, b: Money): Money | undefined {
  if (a.currency !== b.currency) return undefined;
  return a.microUnits <= b.microUnits ? a : b;
}
