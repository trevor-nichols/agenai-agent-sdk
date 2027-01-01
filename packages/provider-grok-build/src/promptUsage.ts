// ------------------------------------------------------------------------------------------------
//                promptUsage.ts - Portable scope and counter checks for Grok's original ACP prompt delta
// ------------------------------------------------------------------------------------------------

import { AGENT_TOKEN_USAGE_LIMITS } from '@agen-ai/agent-protocol';

import { isGrokBuildControlIdentifier } from './controlTypes.js';

export const grokBuildPromptSource = 'session/prompt';
export const grokBuildPromptModelSource = 'session/prompt._meta.modelId';
export const grokBuildPromptUsageSource = 'session/prompt._meta.usage';

const basis = {
  revision: 'grok-prompt-usage-1', accounting: 'delta', scope: 'turn', descendants: 'unknown', auxiliary: 'unknown',
} as const;

const native = {
  inputTokens: 'inputTokens', outputTokens: 'outputTokens', cacheRead: 'cachedReadTokens',
  cacheCreation: 'cacheCreationTokens', reasoningTokens: 'reasoningTokens', modelCalls: 'modelCalls',
} as const;
const counters = Object.keys(native) as (keyof typeof native)[];

/** Input includes cache reads and creation. Output includes reasoning. Missing counts are unknown. */
type Counts = Partial<Record<keyof typeof native, number>>;
type Row = Readonly<Counts & { modelId: string }>;

export type GrokBuildPromptUsage = Readonly<typeof basis & (
  | { kind: 'not_reported' | 'unrecognized' | 'invalid' | 'incomplete' }
  | {
    kind: 'measured';
    /** True means lower bounds. No turn count is inferred from native loop iterations. */
    incomplete: boolean;
    counts: Readonly<Counts>;
    /** Native rows only. Omitted if unavailable, oversized or unsafe to disclose. */
    models?: readonly Row[];
  }
)>;

type Data = Record<string, unknown>;
function record(value: unknown): value is Data {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function validCounts(value: unknown, incomplete: boolean, row = false): value is Counts {
  if (!record(value)) return false;
  for (const [name, item] of Object.entries(value)) {
    if (row && name === 'modelId') continue;
    if (!Object.hasOwn(native, name) || !count(item)) return false;
  }
  const { inputTokens, outputTokens, cacheRead, cacheCreation, reasoningTokens } = value as Counts;
  return incomplete || ((inputTokens === undefined || (cacheRead ?? 0) + (cacheCreation ?? 0) <= inputTokens)
    && (outputTokens === undefined || (reasoningTokens ?? 0) <= outputTokens));
}

// Missing parent counts remain unknown. Their reported subsets still constrain an exact total.
function minimumInput(values: Counts) {
  return values.inputTokens ?? ((values.cacheRead ?? 0) + (values.cacheCreation ?? 0));
}

function minimumOutput(values: Counts) {
  return values.outputTokens ?? values.reasoningTokens ?? 0;
}

// Five disjoint token types. A missing subset is unknown and an explicit zero
// excludes that type from the parent's remaining tokens.
const CACHE_READ = 1;
const CACHE_CREATION = 2;
const OTHER_INPUT = 4;
const REASONING = 8;
const OTHER_OUTPUT = 16;
const INPUT = CACHE_READ | CACHE_CREATION | OTHER_INPUT;
const OUTPUT = REASONING | OTHER_OUTPUT;

// The counts in one row have already passed the inclusive-counter checks.
// Consume the most specific reports first, leaving only the unassigned part of
// each parent. For example, input 10 with 8 reads leaves 2 non-read inputs.
function tokenGroups(counts: Counts, total?: number) {
  const groups: { types: number; amount: bigint }[] = [];
  function include(types: number, count?: number) {
    if (count === undefined) return;
    let amount = BigInt(count);
    for (const child of groups) {
      if (!(child.types & types)) continue;
      types &= ~child.types;
      amount -= child.amount;
    }
    if (types) groups.push({ types, amount });
  }
  include(CACHE_READ, counts.cacheRead);
  include(CACHE_CREATION, counts.cacheCreation);
  include(REASONING, counts.reasoningTokens);
  include(INPUT, counts.inputTokens);
  include(OUTPUT, counts.outputTokens);
  include(INPUT | OUTPUT, total);
  return groups;
}

function modelBounds() {
  const required = new Map<number, bigint>();
  let calls = 0n;

  function add(row: Counts, total?: number) {
    calls += BigInt(row.modelCalls ?? 0);
    for (const { types, amount } of tokenGroups(row, total)) {
      required.set(types, (required.get(types) ?? 0n) + amount);
    }
  }

  function fits(counts: Counts, total?: number) {
    if (counts.modelCalls !== undefined && calls > BigInt(counts.modelCalls)) return false;
    const groups = tokenGroups(counts, total);
    // For each combination of aggregate groups, count only model tokens that
    // must fit inside it. This prevents reusing the same capacity for multiple
    // partial reports. At most 31 combinations, regardless of model count.
    for (let mask = 1; mask < (1 << groups.length); mask++) {
      let allowed = 0;
      let capacity = 0n;
      for (const [index, group] of groups.entries()) {
        if (!(mask & (1 << index))) continue;
        allowed |= group.types;
        capacity += group.amount;
      }
      for (const [types, amount] of required) {
        if ((types & allowed) === types) capacity -= amount;
      }
      if (capacity < 0n) return false;
    }
    return true;
  }

  return { add, fits };
}

function measured(incomplete: boolean, aggregate: Counts, models: readonly Counts[]) {
  return [aggregate, ...models].some(row => counters.some(key => row[key] !== undefined && (!incomplete || row[key] !== 0)));
}

export function isGrokBuildPromptUsage(value: unknown): value is GrokBuildPromptUsage {
  if (!record(value) || Object.entries(basis).some(([name, expected]) => value[name] !== expected)) return false;
  const extra = Object.keys(value).filter(key => !Object.hasOwn(basis, key) && key !== 'kind');
  if (value.kind !== 'measured') return extra.length === 0
    && ['not_reported', 'unrecognized', 'invalid', 'incomplete'].some(kind => value.kind === kind);
  const { counts, incomplete, models } = value;
  if (extra.some(key => !['counts', 'incomplete', 'models'].includes(key))
    || typeof incomplete !== 'boolean' || !validCounts(counts, incomplete)) return false;
  if (!Object.hasOwn(value, 'models')) return measured(incomplete, counts, []);
  if (!Array.isArray(models) || !models.length || models.length > AGENT_TOKEN_USAGE_LIMITS.modelRows) return false;
  const seen = new Set<string>();
  const bounds = modelBounds();
  for (const row of models) {
    if (!record(row) || !isGrokBuildControlIdentifier(row.modelId) || seen.has(row.modelId)) return false;
    seen.add(row.modelId);
    if (!validCounts(row, incomplete, true)) return false;
    if (!incomplete) bounds.add(row);
  }
  return measured(incomplete, counts, models) && (incomplete || bounds.fits(counts));
}

function readCounts(data: Data, incomplete: boolean) {
  const values: Counts = {};
  for (const name of counters) {
    const n = data[native[name]];
    if (n == null) continue;
    if (!count(n)) return;
    values[name] = n;
  }
  if (data.numTurns != null && !count(data.numTurns)) return;
  const total = data.totalTokens ?? undefined;
  if (total !== undefined) {
    if (!count(total)) return;
    if (!incomplete) {
      const known = minimumInput(values) + minimumOutput(values);
      const exact = values.inputTokens !== undefined && values.outputTokens !== undefined;
      if (exact ? known !== total : known > total) return;
    }
  }
  return validCounts(values, incomplete) ? { counts: values, total } : undefined;
}

/** Read the original result once. Neither the top-level usage nor turn_completed is a substitute. */
export function readGrokBuildPromptUsage(meta: unknown, safe: (label: string) => boolean): GrokBuildPromptUsage {
  const invalid = { ...basis, kind: 'invalid' } as const;
  const absent = { ...basis, kind: 'not_reported' } as const;
  const unknown = { ...basis, kind: 'unrecognized' } as const;
  if (meta == null) return absent;
  if (!record(meta)) return unknown;
  const source = meta.usage;
  if (source == null) return absent;
  if (!record(source) || ![...Object.values(native), 'totalTokens', 'numTurns', 'modelUsage'].some(key =>
    Object.hasOwn(source, key))) return unknown;
  const incomplete = source.usageIsIncomplete ?? false;
  if (typeof incomplete !== 'boolean') return invalid;
  const aggregate = readCounts(source, incomplete);
  if (!aggregate) return invalid;
  const { counts, total } = aggregate;
  const bounds = modelBounds();
  const models: Row[] = [];
  let disclose = true;
  if (source.modelUsage != null) {
    if (!record(source.modelUsage)) return invalid;
    for (const [modelId, entry] of Object.entries(source.modelUsage)) {
      const row = record(entry) && readCounts(entry, incomplete);
      if (!row) return invalid;
      if (!isGrokBuildControlIdentifier(modelId) || !safe(modelId)) disclose = false;
      if (!incomplete) bounds.add(row.counts, row.total);
      models.push({ modelId, ...row.counts });
    }
  }
  if (!incomplete && !bounds.fits(counts, total)) return invalid;
  const retained = disclose && models.length <= AGENT_TOKEN_USAGE_LIMITS.modelRows ? models : [];
  if (!measured(incomplete, counts, retained)) return incomplete ? { ...basis, kind: 'incomplete' } : absent;
  return { ...basis, kind: 'measured', incomplete, counts, ...(retained.length ? { models: retained } : {}) };
}
