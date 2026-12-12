// ------------------------------------------------------------------------------------------------
//                transitionConformance.test.ts - Public model-switch conformance coverage
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { runAgentProviderConformance } from "../src/testing/index.js";
import { createTransitionFake } from "./support/transitionFake.js";

for (const timing of ["selection", "turn"] as const) {
  test(`model transition accepts native writes on the ${timing}`, async () => {
    const { scenario, snapshot } = createTransitionFake(timing);
    const report = await runAgentProviderConformance(scenario);
    const afterClose = report.checks.indexOf("idempotent_session_close") + 1;
    assert.equal(report.checks[afterClose], "model_transition");
    assert.deepEqual(snapshot().turnIds, ["transition:main-turn", "transition:open", "transition:switch", "transition:return"]);
    assert.equal(snapshot().closeCounts["transition:session"], 1);
  });
}

const failures = [
  ["ignore_opening", 'Step 1: Opening value "high" is not current.'],
  ["never_switch", 'Step 2: Model "fake-model" did not become current.'],
  ["project_only", 'Step 2: Native trace did not write model "fake-model".'],
  ["silent_carry", 'Step 2: Warning "fake_effort_not_sent" did not name "high". Native trace wrote the omitted value "high".'],
  ["effort_only_carry", 'Step 2: Native trace wrote the omitted value "high".'],
  ["drop_value", 'Step 3: Native trace did not write model "fake-model-2" with "high".'],
  ["misname_warning", 'Step 2: Warning "fake_effort_not_sent" did not name "high".'],
  ["superset_label", 'Step 2: Warning "fake_effort_not_sent" did not name "high".'],
  ["value_before_model", 'Step 3: Native trace did not write model "fake-model-2" with "high".'],
] as const;

test("model transition rejects a warning naming a longer option only a sibling model publishes", async () => {
  const { scenario } = createTransitionFake("selection", "superset_label", { extraHighOn: "sibling" });
  await assert.rejects(runAgentProviderConformance(scenario), {
    name: "AgentProviderConformanceError", check: "model_transition", message: 'Step 2: Warning "fake_effort_not_sent" did not name "high".',
  });
});

test("model transition accepts a warning that also names the value on its own", async () => {
  const { scenario } = createTransitionFake("selection", undefined, {
    extraHighOn: "sibling", message: 'Neither "Extra High" nor "high" was sent.',
  });
  const report = await runAgentProviderConformance(scenario);
  assert.ok(report.checks.includes("model_transition"));
});

test("model transition accepts a warning naming the value by a label that contains another label", async () => {
  const { scenario } = createTransitionFake("selection", undefined, { value: "xhigh", warningName: "label" });
  const report = await runAgentProviderConformance(scenario);
  assert.ok(report.checks.includes("model_transition"));
});

for (const [defect, message] of failures) {
  test(`model transition detects ${defect.replaceAll("_", " ")}`, async () => {
    const { scenario, snapshot } = createTransitionFake("selection", defect);
    await assert.rejects(runAgentProviderConformance(scenario), {
      name: "AgentProviderConformanceError",
      check: "model_transition",
      message,
    });
    assert.equal(snapshot().closeCounts["transition:session"], 1);
  });
}
