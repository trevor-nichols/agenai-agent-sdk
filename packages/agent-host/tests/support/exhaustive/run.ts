// ------------------------------------------------------------------------------------------------
//                run.ts - Rerunnable exhaustive enumeration: `node --import tsx run.ts <area> [depth] [prefix]`
// ------------------------------------------------------------------------------------------------

import { describe, enumerate, type MakeWorld } from "./enumerate.js";
import { LOGIN_PREFIXES, loginWorld } from "./loginWorld.js";
import { SHARED_PREFIXES, sharedWorld } from "./sharedWorld.js";
import { TURN_PREFIXES, turnWorld } from "./turnWorld.js";

export const AREAS: Readonly<Record<string, Readonly<{ make: MakeWorld; prefixes: readonly string[] }>>> = {
  login: { make: loginWorld, prefixes: LOGIN_PREFIXES },
  turn: { make: turnWorld, prefixes: TURN_PREFIXES },
  shared: { make: sharedWorld, prefixes: SHARED_PREFIXES },
};

/**
 * Replays one sequence, as the enumerator printed it, and returns its violations. An event the world no longer offers
 * ends the replay as `not-enabled <event>`, and the world still finishes.
 */
export async function replay(area: string, sequence: string): Promise<readonly string[]> {
  const [prefix = "", ...events] = sequence.split(" | ");
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  try {
    const world = await AREAS[area]!.make(prefix);
    const skipped: string[] = [];
    for (const event of events) {
      if (skipped.length === 0 && world.enabled().includes(event)) await world.apply(event);
      else skipped.push(`not-enabled ${event}`);
    }
    return [...skipped.slice(0, 1), ...await world.finish()];
  } finally {
    mock.timers.reset();
  }
}

if (process.argv[1]?.endsWith("run.ts") && process.argv[3] === "replay") {
  for (const line of await replay(process.argv[2]!, process.argv[4]!)) process.stdout.write(`${line}\n`);
} else if (process.argv[1]?.endsWith("run.ts")) {
  const [area = "login", depthText = "4", only] = process.argv.slice(2);
  const chosen = AREAS[area];
  if (chosen === undefined) throw new Error(`Unknown area ${area}; use ${Object.keys(AREAS).join(", ")}.`);
  const prefixes = only === undefined ? chosen.prefixes : chosen.prefixes.filter((prefix) => prefix === only);
  const started = performance.now();
  const result = await enumerate(chosen.make, prefixes, Number(depthText),
    (sequences) => process.stderr.write(`  ${sequences} sequences...\n`));
  for (const line of describe(result)) process.stdout.write(`${line}\n`);
  process.stdout.write(`${area}${only === undefined ? "" : ` ${only}`} depth ${depthText}: ${Math.round(performance.now() - started)} ms\n`);
  process.exitCode = result.violations.size === 0 ? 0 : 1;
}
