// ------------------------------------------------------------------------------------------------
//                cleanupContract.test.ts - Every generated provider cleanup behaviour through every runtime wrapper, against item 7 - Dependencies: cleanupContract fixtures
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { behaviourSequences, DETACHMENTS, REENTRIES, RELEASES } from "./fixtures/cleanupContract/model.js";
import { runRegistryScenario, type RegistryScenario } from "./fixtures/cleanupContract/registry.js";
import { runSessionScenario, type SessionScenario } from "./fixtures/cleanupContract/sessions.js";

/** Runs each scenario under fake time and collects every violation by scenario, with any unobserved rejection. */
async function enumerate<Scenario>(t: TestContext, scenarios: readonly Scenario[], run: (timers: TestContext["mock"]["timers"], scenario: Scenario) => Promise<string[]>) {
  const unobserved: unknown[] = [];
  const onRejection = (reason: unknown) => { unobserved.push(reason); };
  process.on("unhandledRejection", onRejection);
  t.after(() => { process.off("unhandledRejection", onRejection); });
  const violations: string[] = [];
  for (const scenario of scenarios) {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 0 });
    try {
      const before = unobserved.length;
      for (const violation of await run(t.mock.timers, scenario)) violations.push(`${JSON.stringify(scenario)}: ${violation}`);
      if (unobserved.length > before) violations.push(`${JSON.stringify(scenario)}: unobserved rejection ${String(unobserved.at(-1))}`);
    } finally { t.mock.timers.reset(); }
  }
  return violations;
}

/** The violations by kind (scenario and numbers left out), most frequent first, then the first few in full. */
function report(violations: readonly string[], total: number): string {
  const kinds = new Map<string, number>();
  for (const violation of violations) {
    const kind = violation.slice(violation.indexOf("}: ") + 3).replace(/\d+/gu, "N");
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  const byKind = [...kinds].sort((a, b) => b[1] - a[1]).map(([kind, count]) => `  ${count} × ${kind}`);
  return `${violations.length} violations in ${total} scenarios:\n${byKind.join("\n")}\n${violations.slice(0, 6).join("\n")}`;
}

test("the validated close holds item 7 for every provider close, host release, reentered close's input and detached or late output", async (t) => {
  const scenarios: SessionScenario[] = (["plain", "interaction"] as const).flatMap((wrapper) => behaviourSequences(2).flatMap((behaviours) =>
    REENTRIES.flatMap((reenter) => RELEASES.flatMap((release) => DETACHMENTS.map((detached) => ({ wrapper, behaviours, reenter, release, detached }))))));
  const violations = await enumerate(t, scenarios, runSessionScenario);
  assert.equal(violations.length, 0, report(violations, scenarios.length));
});

test("the registry's disposal holds item 7 for every pair of instance disposals, alone, reentered or overlapped by another", async (t) => {
  const sequences = behaviourSequences(2);
  const scenarios: RegistryScenario[] = sequences.flatMap((first) => sequences.flatMap((second) =>
    [[false, false], [true, false], [false, true]].map(([reenter, overlap]) => ({ behaviours: [first, second], reenter: reenter!, overlap: overlap!, creationFails: false }))));
  const violations = await enumerate(t, scenarios, runRegistryScenario);
  assert.equal(violations.length, 0, report(violations, scenarios.length));
});

test("a failed registry creation holds item 7 for every pair of earlier instances' disposals, its retry included", async (t) => {
  const sequences = behaviourSequences(2);
  const scenarios: RegistryScenario[] = sequences.flatMap((first) => sequences.map((second) =>
    ({ behaviours: [first, second], reenter: false, creationFails: true })));
  const violations = await enumerate(t, scenarios, runRegistryScenario);
  assert.equal(violations.length, 0, report(violations, scenarios.length));
});
