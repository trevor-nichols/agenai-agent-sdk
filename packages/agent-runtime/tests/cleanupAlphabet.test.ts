// ------------------------------------------------------------------------------------------------
//                cleanupAlphabet.test.ts - Item 7's whole cleanup alphabet for the runtime's owners, each scenario against its exact outcome - Dependencies: cleanupAlphabet fixtures
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ACTIONS, LISTENERS, PROVIDERS, REASONS, SIGNALS, scenarios, type Scenario } from "./fixtures/cleanupAlphabet/alphabet.js";

const PACKAGE = fileURLToPath(new URL("../", import.meta.url));

/** The whole alphabet, run once in a runner of its own and shared by every test below. */
let report: { status: number | null; stderr: string; rows?: number; violations: string[] } | undefined;
function alphabetReport() {
  // Node reports an abort listener's throw as uncaught, and the test runner ends a test at an unhandled rejection: the
  // alphabet runs in a runner of its own, which records each and goes on, so every scenario is checked.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  report ??= (() => {
    const child = spawnSync(process.execPath, ["--import", "tsx", "tests/fixtures/cleanupAlphabet/runner.ts"], { cwd: PACKAGE, encoding: "utf8", env, timeout: 590_000 });
    const parsed = JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}") as { rows?: number; violations?: string[] };
    return { status: child.status, stderr: child.stderr, ...(parsed.rows === undefined ? {} : { rows: parsed.rows }), violations: parsed.violations ?? [] };
  })();
  return report;
}
const scenarioOf = (violation: string): Partial<Scenario> => JSON.parse(violation.slice(0, violation.indexOf("}: ") + 1)) as Partial<Scenario>;

test("the alphabet is item 7's, written whole: every runtime cleanup action, input state, listener and provider behaviour", () => {
  assert.deepEqual(ACTIONS, ["validated_close", "interaction_close", "retry_cleanup", "instance_dispose", "registry_dispose"]);
  assert.deepEqual(REASONS, [undefined, "idle", "shutdown", "replaced", "contract_rejected", "error", "other", "unsupported"]);
  assert.deepEqual(SIGNALS, ["live", "aborted", "aborted_in_listener"]);
  assert.deepEqual(LISTENERS, ["none", "slow", "reentrant", "throwing"]);
  assert.deepEqual(PROVIDERS, ["complete", "owed", "throw", "hang", "output_refused", "throw_after_refusal"]);
  // Three close actions over every reason, signal, listener and provider; two disposals over every listener and cleanup behaviour.
  assert.equal(scenarios().length, 3 * 8 * 3 * 4 * 6 + 2 * 4 * 4);
});

test("every scenario returns exactly its model's outcome at exactly its time, a throwing listener's error surfaces once, and no rejection goes unobserved", { timeout: 600_000 }, () => {
  const { status, stderr, rows, violations } = alphabetReport();
  const kinds = new Map<string, number>();
  for (const violation of violations) {
    const kind = violation.slice(violation.indexOf("}: ") + 3).replace(/\d+/gu, "N");
    kinds.set(kind, (kinds.get(kind) ?? 0) + 1);
  }
  assert.deepEqual({ status, rows, byKind: [...kinds].sort((a, b) => b[1] - a[1]).slice(0, 16), first: violations.slice(0, 4) },
    { status: 0, rows: scenarios().length, byKind: [], first: [] }, stderr);
});

// Each of review 43 A's runtime findings is a shape of the alphabet: its rows, each returning exactly what the model says.
const ITEMS: readonly (readonly [string, (scenario: Partial<Scenario>) => boolean])[] = [
  ["43 A P1 1: a close whose caller canceled before its attempt began is refused with that cancellation, never reaches the provider and offers no retry",
    (scenario) => (scenario.action === "interaction_close" || scenario.action === "retry_cleanup") && scenario.signal === "aborted"],
  ["43 A P1 2a: the interaction lifetime returns at its deadline, whatever its stop's listeners take",
    (scenario) => scenario.action === "interaction_close" && scenario.listener === "slow"],
  ["43 A P1 2b: the registry returns at a deadline of its own, whatever an instance's listeners take",
    (scenario) => scenario.action === "registry_dispose"],
  ["43 A P1 3: once the stop refused an operation's output, the provider's later exception ends it as the session's close did",
    (scenario) => scenario.provider === "throw_after_refusal"],
  ["43 A adjacent B: an application observer's rejected promise is observed, never unhandled",
    (scenario) => scenario.provider === "output_refused" || scenario.provider === "throw_after_refusal"],
];
for (const [name, shape] of ITEMS) {
  test(name, { timeout: 600_000 }, () => {
    const rows = scenarios().filter((scenario) => shape(scenario));
    const wrong = alphabetReport().violations.filter((violation) => shape(scenarioOf(violation)));
    assert.ok(rows.length > 0);
    assert.deepEqual({ count: wrong.length, first: wrong.slice(0, 4) }, { count: 0, first: [] }, `${rows.length} rows`);
  });
}
