# Money and budgets

- `Money = { microUnits: bigint; currency: string }`. **One micro-unit is one millionth (10⁻⁶) of the
  currency's major unit**, because model prices are quoted in fractions of a cent per token. `currency`
  is a three-letter upper-case currency code (`USD`).
- **Bounds:** `0 ≤ microUnits ≤ 2^63 − 1`, stored as a SQLite `INTEGER` (int64). An amount outside the
  bounds is refused at parse time.
- Arithmetic is integer only (`bigint`), with an overflow check against the bound on every addition.
- **Costs round up, budgets never round.** A fractional micro-unit charge rounds toward exhaustion.
- **No currency conversion, ever.** A model priced in a currency other than that of a budget above the work stops
  the work (`denied.currency_mismatch`), so no spend goes uncounted.
- In JSON and in signed objects, `microUnits` is a decimal string (`"2500000"` is 2.50).
- Spend is recorded per attempt from what the harness relay observes, never from the agent's account.
- **Spend is the provider's reported usage times a price you approved** (`aas price`), per million tokens: uncached
  input, output, and prompt-cache writes and reads, which providers price apart and agents such as Claude Code use on
  nearly every request. A price approved without cache rates charges a cache write at twice the input price and a
  cache read at the input price, the most a provider asks, so cached input is never counted at less than it cost. A
  model with no approved price is not used.
- Time, CPU and memory limits are separate from money.
