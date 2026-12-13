// ------------------------------------------------------------------------------------------------
//                closeDetachedOutput.test.ts - Close stops delivery at a paused observer, and an output it detached is never acknowledged - Dependencies: harness
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import test from "node:test";

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from "@agen-ai/agent-protocol";
import { createAgentEventOutput } from "../src/index.js";
import { createHarness } from "./fixtures/hostBindings/harness.js";

for (const pauseAt of [0, 1, 2]) {
  test(`close returns while observer ${pauseAt} of 3 is pending, and the provider never takes that output as accepted`, async () => {
    const entered = Promise.withResolvers<void>();
    const acceptance = Promise.withResolvers<void>();
    const delivered: number[] = [];
    const acknowledged: number[] = [];
    const trace: string[] = [];
    let nativeClosed = false;
    const harness = await createHarness({ transformSession(session, context) {
      assert.equal(session.operations.kind, "supported");
      if (session.operations.kind !== "supported") throw new Error("Missing operations.");
      return { ...session, async close(input) {
        nativeClosed = true;
        return session.close(input);
      }, operations: { ...session.operations, async invokeOperation(input) {
        input.onProviderExecutionStarted?.();
        try {
          for (const index of [0, 1, 2]) {
            input.signal?.throwIfAborted();
            await input.onOutput?.(createAgentEventOutput({
              protocolVersion: 14, sessionId: context.sessionId, turnId: input.observationTurnId,
              occurredAt: "2026-10-19T00:00:00.000Z", type: "runtime.warning",
              payload: { code: "record_observation", message: String(index) },
            }));
            acknowledged.push(index);
          }
          return { invocationId: input.invocation.invocationId, status: "completed" as const };
        } finally { trace.push("provider operation settled"); }
      } } };
    } });
    const session = await harness.open("create");
    assert.equal(session.operations.kind, "supported");
    if (session.operations.kind !== "supported") return;
    const operation = Promise.resolve(session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId("close-pause"), operationId: parseAgentOperationId("fake.session.reset"),
        expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId("close-observer"),
      async onOutput(output) {
        assert.ok(output.kind === "event" && output.event.type === "runtime.warning");
        const index = Number(output.event.payload.message);
        delivered.push(index);
        if (index !== pauseAt) return;
        entered.resolve();
        try { await acceptance.promise; } finally { trace.push("application observer settled"); }
      },
    })).then((result) => result.status, () => "rejected");
    try {
      await entered.promise;
      const closed = Promise.resolve(session.close({ reason: "idle" })).then(() => "closed");
      assert.equal(await Promise.race([closed, delay(400, "blocked on observer")]), "closed");
      const result = await operation;
      const atClose = [...trace];
      acceptance.reject(new Error("The application refused the write."));
      await setImmediate();
      assert.deepEqual({ nativeClosed, delivered, atClose, trace, acknowledged, result }, {
        nativeClosed: true, delivered: [0, 1, 2].slice(0, pauseAt + 1), atClose: ["provider operation settled"],
        trace: ["provider operation settled", "application observer settled"], acknowledged: [0, 1, 2].slice(0, pauseAt), result: "rejected",
      });
    } finally {
      acceptance.resolve();
      await session.close({ reason: "idle" });
      await harness.registry.dispose();
    }
  });
}
