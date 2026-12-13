// ------------------------------------------------------------------------------------------------
//                conformanceDeadlineBoundaries.test.ts - Native close and abort-listener conformance deadlines
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import type { AgentProviderDriver } from "../src/index.js";
import { AgentProviderConformanceError, createFakeAgentProvider, runAgentProviderConformance, type AgentProviderConformanceScenario } from "../src/testing/index.js";

function conformanceScenario(prefix: string) {
  const fake = createFakeAgentProvider({ capabilities: {
    ...createFakeAgentProvider().capabilities,
    sessions: { create: true, resume: false, branch: { kind: "unsupported" } },
    turns: { structuredOutput: { kind: "unsupported" }, interactionModes: ["default"], interrupt: false, steer: { kind: "unsupported" } },
    requests: { approval: { kind: "unsupported" }, elicitation: { kind: "unsupported" } },
    configuration: { kind: "managed" }, operations: { kind: "unsupported" },
    collaboration: { kind: "unsupported" }, generatedResources: { kind: "unsupported" },
  } });
  const scenario: AgentProviderConformanceScenario = {
    driver: fake.driver, definition: fake.definition, workingDirectory: "/workspace",
    configuration: { kind: "managed", revision: parseAgentConfigurationRevisionId(prefix) },
    createSessionId: parseAgentSessionId(`${prefix}:create`), resumeSessionId: parseAgentSessionId(`${prefix}:resume`),
    abortedSessionId: parseAgentSessionId(`${prefix}:aborted`), interruptionSessionId: parseAgentSessionId(`${prefix}:interrupt`),
    turn: { turnId: parseAgentTurnId(`${prefix}:turn`), interactionMode: "default", parts: [{ type: "text", text: "Test the provider." }] },
    interruptionTurn: { turnId: parseAgentTurnId(`${prefix}:unused`), interactionMode: "default", parts: [{ type: "text", text: "Unused interruption." }] },
    resolutionFor() { throw new Error("Unexpected request."); },
  };
  return { fake, scenario };
}

test("close conformance accepts prompt native close with slower iterator return cleanup", async () => {
  const { fake, scenario } = conformanceScenario("native-close-budget");
  const sessionId = parseAgentSessionId("native-close-budget:held");
  const effects: string[] = [];
  const closed = Promise.withResolvers<void>();
  let returnCleanup: Promise<void> | undefined;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    const { adapter } = instance;
    return { ...instance, adapter: { ...adapter, async createSession(input) {
      const session = await adapter.createSession(input);
      if (input.sessionId !== sessionId) return session;
      return { ...session,
        async close(closeInput) {
          await session.close(closeInput);
          effects.push("native close settled");
          closed.resolve();
        },
        startTurn(turnInput) {
          const turn = session.startTurn(turnInput);
          return { ...turn, outputs: (async function* () {
            try {
              // The pull after `turn.started` stays pending until the native close, so the check has work in flight.
              for await (const output of turn.outputs) {
                yield output;
                if (output.kind === "event" && output.event.type === "turn.started") await closed.promise;
              }
            } finally {
              effects.push("iterator cleanup started");
              returnCleanup = delay(250).then(() => { effects.push("iterator cleanup settled"); });
              await returnCleanup;
            }
          })() };
        },
      };
    } } };
  } };

  const report = await runAgentProviderConformance({ ...scenario, driver, closeBesideTurn: { sessionId, timeoutMs: 500 } })
    .finally(async () => {
      await returnCleanup;
      assert.deepEqual(effects, ["native close settled", "iterator cleanup started", "iterator cleanup settled"]);
      assert.equal(fake.snapshot().closeCounts[sessionId], 1);
    });
  assert.ok(report.checks.includes("close_beside_turn"));
});

function readinessAfterAbort(abortWorkMs: number) {
  const { fake, scenario } = conformanceScenario(`read-abort-listener-${abortWorkMs}`);
  const effects: string[] = [];
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance,
      async checkReadiness(input) {
        const signal = input?.signal;
        if (signal === undefined) return instance.checkReadiness(input);
        effects.push("read entered");
        return await new Promise<never>((_, reject) => {
          const onAbort = () => {
            effects.push("abort listener entered");
            const finishAt = performance.now() + abortWorkMs;
            while (performance.now() < finishAt) {
              // Busy work keeps the abort listener synchronous, including at the deadline.
            }
            effects.push("read settled");
            reject(signal.reason);
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        });
      },
      async dispose() {
        effects.push("instance disposed");
        await instance.dispose();
      },
    };
  } };
  const result = runAgentProviderConformance({ ...scenario, driver, instanceReadAbortTimeoutMs: abortWorkMs === 0 ? 500 : 20 }).finally(() => {
    assert.deepEqual(effects, ["read entered", "abort listener entered", "read settled", "instance disposed"]);
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
  });
  return result;
}

test("read-abort conformance counts synchronous abort-listener work toward the deadline", async () => {
  await assert.rejects(readinessAfterAbort(200),
    (error: unknown) => error instanceof AgentProviderConformanceError && error.check === "instance_read_abort",
    "instance_read_abort accepted a readiness read that spent 200 ms in its abort listener on a 20 ms budget.");
});

test("read-abort conformance accepts a readiness read that settles immediately in its abort listener", async () => {
  assert.ok((await readinessAfterAbort(0)).checks.includes("instance_read_abort"));
});
