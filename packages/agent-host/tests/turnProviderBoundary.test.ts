// ------------------------------------------------------------------------------------------------
//                turnProviderBoundary.test.ts - Native resolver deadlines and protocol event fidelity
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";

import { createAgentEventOutput } from "@agen-ai/agent-runtime";

import { AgentHostError } from "../src/index.js";
import {
  canary,
  hostError,
  observe,
  refusal,
  sessionId,
  settlementMarginMs,
  setup,
  testOptions,
  withSession,
  within,
} from "./support/instrumentedProviders.js";

test("an unanswered request aborts its stalled native cancel within the request deadline", testOptions, async () => {
  const requestTimeoutMs = 25;
  const resolutions: string[] = [];
  let resolverAborts = 0;
  const { fake, host, open } = await setup({
    host: { limits: { requestTimeoutMs } },
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      startTurn(input) {
        const execution = session.startTurn(input);
        return {
          ...execution,
          async resolveRequest({ resolution, signal }) {
            resolutions.push(resolution.disposition);
            assert.ok(signal, "The native resolver must receive a signal.");
            return new Promise<never>((_, reject) => {
              const abort = () => {
                resolverAborts += 1;
                reject(signal.reason);
              };
              if (signal.aborted) abort();
              else signal.addEventListener("abort", abort, { once: true });
            });
          },
        };
      },
    })),
  });
  const session = await open();

  const result = await within(observe(session.run("Leave the native approval unanswered.")).result,
    requestTimeoutMs + settlementMarginMs,
    "run() stayed pending after dispatching a native cancel whose resolver never received an abort.")
    .finally(() => assert.deepEqual(resolutions, ["canceled"]));
  assert.equal(resolverAborts, 1);
  if (result.status === "rejected") assert.ok(hostError("agent_host_request_unsettled")(result.error), String(result.error));
  else assert.ok(result.value.outcome === "canceled" || result.value.outcome === "failed");

  const native = fake.snapshot();
  assert.equal(native.turnIds.length, 1);
  assert.ok(native.interruptedTurnIds.includes(native.turnIds[0]!) || native.closeCounts[sessionId] === 1,
    "The host must end the turn natively.");
  await host.dispose();
});

test("provider error events preserve harness text while thrown host errors sanitize it", testOptions, async () => {
  const reported = refusal("native_diagnostic");
  const thrown = refusal("native_output_failed");
  const nativeEvents: ReturnType<typeof createAgentEventOutput>["event"][] = [];
  const events: typeof nativeEvents = [];
  const outputs: typeof nativeEvents = [];
  const { fake, host, open } = await setup({
    modify: (instance) => withSession(instance, (session) => ({
      ...session,
      startTurn(input) {
        const execution = session.startTurn(input);
        return {
          ...execution,
          outputs: (async function* () {
            for await (const output of execution.outputs) {
              yield output;
              if (output.kind !== "event" || output.event.type !== "turn.started") continue;
              const event = createAgentEventOutput({
                protocolVersion: output.event.protocolVersion,
                sessionId: output.event.sessionId,
                turnId: output.event.turnId,
                occurredAt: output.event.occurredAt,
                type: "runtime.error",
                payload: { error: reported },
              });
              nativeEvents.push(event.event);
              yield event;
              throw Object.assign(new Error(canary, { cause: new Error(canary) }), { agentError: thrown });
            }
          })(),
        };
      },
    })),
  });
  const session = await open();
  const result = await observe(session.run("Receive the native diagnostic before the provider fails.", {
    onEvent(event) { if (event.type === "runtime.error") events.push(event); },
    onOutput(output) {
      if (output.kind === "event" && output.event.type === "runtime.error") outputs.push(output.event);
    },
  })).result;
  await host.dispose();

  assert.equal(nativeEvents.length, 1);
  assert.equal(nativeEvents[0]?.type, "runtime.error");
  assert.equal(nativeEvents[0].payload.error.message, canary);
  assert.deepEqual(events, nativeEvents);
  assert.deepEqual(outputs, nativeEvents);
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);

  assert.equal(result.status, "rejected");
  assert.ok(result.error instanceof AgentHostError);
  assert.equal(result.error.code, "agent_host_provider_failed");
  assert.ok(result.error.message.trim().length > 0);
  assert.equal(inspect(result.error, { showHidden: true, depth: null, customInspect: false }).includes(canary), false);
  const { failure } = result.error;
  assert.ok(failure?.message.trim().length);
  assert.deepEqual(
    { code: failure.code, category: failure.category, recovery: failure.recovery },
    { code: thrown.code, category: thrown.category, recovery: thrown.recovery },
  );
});
