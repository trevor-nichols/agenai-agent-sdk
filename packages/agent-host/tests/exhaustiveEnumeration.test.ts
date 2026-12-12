// ------------------------------------------------------------------------------------------------
//                exhaustiveEnumeration.test.ts - Every bounded sequence of login, turn and shared events keeps every invariant
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { describe, enumerate } from "./support/exhaustive/enumerate.js";
import { AREAS } from "./support/exhaustive/run.js";

/** 4 covers every combination of four events after each prefix; the default keeps the ordinary suite quick. */
const DEPTH = Number(process.env.AGENT_HOST_ENUMERATION_DEPTH ?? 3);

for (const area of ["login", "turn", "shared"] as const) {
  test(`every sequence of up to ${DEPTH} ${area} events after each prefix keeps every invariant`, { timeout: 1_800_000 }, async (t) => {
    const { make, prefixes } = AREAS[area]!;
    const result = await enumerate(make, prefixes, DEPTH);
    const lines = describe(result);
    t.diagnostic(`${area} depth ${DEPTH}: ${lines.join("\n")}`);
    assert.deepEqual(lines.slice(1), []);
  });
}
