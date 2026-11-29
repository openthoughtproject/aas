/**
 * The price list each release carries (decision log §84): the models of the agents AAS boxes, per million tokens, as
 * their providers listed them on `PRICE_LIST_DATE`. It travels inside the release, so it is covered by the release's
 * signature. A price from it is only ever a suggestion: it takes effect when you approve it, shown with this date, and
 * a later release never changes a price you approved without asking again.
 *
 * Sources: Anthropic's model pricing; OpenAI's API pricing (developers.openai.com/api/docs/pricing), standard tier,
 * short context. Cache writes are Anthropic's five-minute rate (1.25 times input); OpenAI charges them as input.
 */
export const PRICE_LIST_DATE = '2026-11-26';

export type ListedPrice = { readonly input: string; readonly output: string; readonly cacheWrite: string; readonly cacheRead: string };

export const PRICE_LIST: Readonly<Record<string, ListedPrice>> = {
  'claude-opus-5-5': { input: '4.00 USD', output: '20.00 USD', cacheWrite: '5.00 USD', cacheRead: '0.20 USD' },
  'claude-sonnet-5-5': { input: '2.00 USD', output: '10.00 USD', cacheWrite: '2.50 USD', cacheRead: '0.10 USD' },
  'claude-haiku-5-5': { input: '0.10 USD', output: '0.50 USD', cacheWrite: '0.125 USD', cacheRead: '0.01 USD' },
  'gpt-5.6-sol': { input: '4.00 USD', output: '20.00 USD', cacheWrite: '4.00 USD', cacheRead: '0.40 USD' },
  'gpt-5.6-terra': { input: '2.00 USD', output: '12.00 USD', cacheWrite: '2.00 USD', cacheRead: '0.20 USD' },
  'gpt-5.6-luna': { input: '0.20 USD', output: '1.20 USD', cacheWrite: '0.20 USD', cacheRead: '0.02 USD' },
};
