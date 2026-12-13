// ------------------------------------------------------------------------------------------------
//                executionDependentOptions.test.ts - beforeFirstTurn selections against per-model options
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import type { AgentConfigurationCatalog } from "@agen-ai/agent-protocol";
import { createExecutionHarness } from "./fixtures/execution/harness.js";
import { completedTurn, mapTurnOutputs } from "./fixtures/execution/provider.js";

/** The session's catalog: the flat effort list offers `high`, which the current model's menu may lack. */
function sessionCatalog(dependent: boolean, currentEffort: string): AgentConfigurationCatalog {
  const effort = (optionId: string) => ({ optionId, label: optionId });
  return {
    revision: 1,
    fields: [{
      key: "model", revision: 1, label: "Model", scope: "session", applicationTiming: "immediate", mutable: true,
      fieldKind: "single_select", currentValue: "fake-model",
      options: [{ optionId: "fake-model", label: "Fake model",
        ...(dependent ? { dependentOptions: [{ fieldKey: "reasoning_effort", options: ["default", "low"].map(effort) }] } : {}) }],
    }, {
      key: "reasoning_effort", revision: 1, label: "Reasoning effort", scope: "session", applicationTiming: "immediate",
      mutable: true, fieldKind: "single_select", currentValue: currentEffort, options: ["default", "high", "low"].map(effort),
    }],
  };
}

async function runWithEffort(dependent: boolean, optionId: string) {
  const applied: string[] = [];
  let turns = 0;
  const harness = await createExecutionHarness({
    provider: { transformSession(session, context) {
      return {
        ...session,
        startTurn: mapTurnOutputs(session, (input) => {
          turns += 1;
          return completedTurn(context, input.turnId);
        }),
        configuration: {
          kind: "selectable",
          listConfiguration: async () => sessionCatalog(dependent, applied.at(-1) ?? "default"),
          applyConfigurationSelection: async ({ selection, onProviderExecutionStarted }) => {
            onProviderExecutionStarted?.();
            if (selection.value.fieldKind === "single_select") applied.push(selection.value.optionId);
            return { status: "completed", outputs: [] };
          },
        },
      };
    } },
    targets: (primary) => [{ ...primary, application: { ...primary.application, beforeFirstTurn: [{
      key: "reasoning_effort", expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: "single_select", optionId },
    }] } }],
  });
  try {
    const admitted = await harness.spawn();
    const settled = await harness.client.wait({ taskId: admitted.taskId, timeoutMs: 1_000 });
    return { outcome: settled.task.runs.items[0]?.outcome?.kind, applied, turns };
  } finally {
    await harness.close();
  }
}

test("a beforeFirstTurn effort the flat list offers is applied when the current model carries no menu", async () => {
  assert.deepEqual(await runWithEffort(false, "high"), { outcome: "succeeded", applied: ["high"], turns: 1 });
});

test("a beforeFirstTurn effort the current model's menu lacks is refused before the first turn", async () => {
  assert.deepEqual(await runWithEffort(true, "high"), { outcome: "failed", applied: [], turns: 0 });
});

test("a beforeFirstTurn effort the current model's menu lists is applied", async () => {
  assert.deepEqual(await runWithEffort(true, "low"), { outcome: "succeeded", applied: ["low"], turns: 1 });
});
