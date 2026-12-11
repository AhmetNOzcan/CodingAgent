/**
 * Price estimates used only while a run is in progress and for runs that end
 * without a result message (an aborted run has none). Whenever the SDK reports
 * a cost, that figure replaces the estimate.
 *
 * USD per million tokens, first-party list prices as of 2026-11.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
}

const PRICES: ReadonlyArray<[prefix: string, price: ModelPrice]> = [
  ["claude-fable-5-2", { input: 8, output: 40, cacheRead: 0.2 }],
  ["claude-opus-5-5", { input: 4, output: 20, cacheRead: 0.2 }],
  ["claude-sonnet-5-5", { input: 2, output: 10, cacheRead: 0.1 }],
  ["claude-sonnet-5", { input: 2, output: 10, cacheRead: 0.2 }],
  ["claude-haiku-5-5", { input: 0.1, output: 0.5, cacheRead: 0.01 }],
];

/** Used for a model that is not in the table, so an unknown model is over- rather than under-estimated. */
const FALLBACK: ModelPrice = { input: 10, output: 50, cacheRead: 1 };

export function priceFor(model: string): ModelPrice {
  return PRICES.find(([prefix]) => model.startsWith(prefix))?.[1] ?? FALLBACK;
}

const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Estimated cost in USD of one API response, from its `usage` object. */
export function costOfUsage(usage: unknown, model: string): number {
  if (usage === null || typeof usage !== "object") return 0;
  const u = usage as Record<string, unknown>;
  const price = priceFor(model);
  const creation = (u.cache_creation !== null && typeof u.cache_creation === "object" ? u.cache_creation : {}) as Record<string, unknown>;
  const write1h = num(creation.ephemeral_1h_input_tokens);
  // Anything not reported as a one-hour write is priced as a five-minute write.
  const write5m = Math.max(0, num(u.cache_creation_input_tokens) - write1h);
  const tokens =
    num(u.input_tokens) * price.input +
    num(u.output_tokens) * price.output +
    num(u.cache_read_input_tokens) * price.cacheRead +
    write5m * price.input * 1.25 +
    write1h * price.input * 2;
  return tokens / 1_000_000;
}
