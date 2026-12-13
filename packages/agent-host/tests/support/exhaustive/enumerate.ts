// ------------------------------------------------------------------------------------------------
//                enumerate.ts - Every sequence of enabled events up to a depth, each checked from a fresh world
// ------------------------------------------------------------------------------------------------

import { mock } from "node:test";

/** One fresh host and scripted provider after a prefix: the events enabled now, one event, and the final checks. */
export interface World {
  readonly enabled: () => readonly string[];
  readonly apply: (event: string) => Promise<void>;
  /** Lets a contract-keeping provider settle what it may, lets time pass, checks, disposes; returns the violations. */
  readonly finish: () => Promise<readonly string[]>;
}

export type MakeWorld = (prefix: string) => Promise<World>;

export interface Enumeration {
  readonly sequences: number;
  /** Each violated rule, how many sequences violate it, and the first such sequence. */
  readonly violations: ReadonlyMap<string, Readonly<{ count: number; first: string }>>;
}

/**
 * Runs every sequence of at most `depth` events after each prefix, depth first. A world cannot be cloned, so each
 * sequence replays from a fresh world; every prefix of a sequence is itself checked. Timers are mocked per world, and
 * only an explicit time event or the final checks advance them.
 */
export async function enumerate(make: MakeWorld, prefixes: readonly string[], depth: number,
  progress?: (sequences: number) => void): Promise<Enumeration> {
  const violations = new Map<string, { count: number; first: string }>();
  let sequences = 0;
  const stack = prefixes.map((prefix) => ({ prefix, events: [] as readonly string[] })).reverse();
  while (stack.length > 0) {
    const { prefix, events } = stack.pop()!;
    mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    let next: readonly string[] = [];
    let found: readonly string[];
    try {
      const world = await make(prefix);
      for (const event of events) await world.apply(event);
      if (events.length < depth) next = world.enabled();
      found = await world.finish();
    } finally {
      mock.timers.reset();
    }
    sequences += 1;
    if (sequences % 500 === 0) progress?.(sequences);
    const sequence = [prefix, ...events].join(" | ");
    for (const rule of new Set(found)) {
      const seen = violations.get(rule);
      if (seen === undefined) violations.set(rule, { count: 1, first: sequence });
      else seen.count += 1;
    }
    for (const event of [...next].reverse()) stack.push({ prefix, events: [...events, event] });
  }
  return { sequences, violations };
}

export const describe = ({ sequences, violations }: Enumeration) => [`${sequences} sequences`,
  ...[...violations].sort(([a], [b]) => a.localeCompare(b)).map(([rule, { count, first }]) => `  ${count} sequences  ${rule}  (first: ${first})`)];
