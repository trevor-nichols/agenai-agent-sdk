// ------------------------------------------------------------------------------------------------
//                cleanupEntryOrder.test.ts - A cleanup call joins first; otherwise it arms its deadline, publishes, then stops; a refused output ends the operation as the close did - Dependencies: harness, sessionInteractions
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from "@agen-ai/agent-protocol";

import { AgentProviderContractError, createAgentEventOutput } from "../src/index.js";
import { flush, watch } from "./fixtures/cleanupContract/clock.js";
import { createHarness } from "./fixtures/hostBindings/harness.js";
import { scenario as interactionScenario } from "./fixtures/sessionInteractions.js";

const invocation = (id: string) => ({
  invocationId: parseAgentOperationInvocationId(id), operationId: parseAgentOperationId("fake.session.reset"), expectedRevision: 1, values: [],
});

test("a close an abort listener makes with a signal it already canceled joins the interaction session's close under way, before checking its input, and its own abort ends its wait at once", async () => {
  const available = Promise.withResolvers<AbortSignal>();
  const reasons: (string | undefined)[] = [];
  const fixture = await interactionScenario({ openingOffer: false, transformSession(session) {
    assert.equal(session.operations.kind, "supported");
    const operations = session.operations;
    return { ...session,
      close(input) {
        reasons.push(input.reason);
        input.signal?.throwIfAborted();
        return session.close(input);
      },
      operations: { ...operations, async listOperations({ signal } = {}) {
        assert.ok(signal);
        available.resolve(signal);
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return operations.listOperations();
      } },
    };
  } });
  try {
    const session = await fixture.open("create", undefined, { interactions: { onRequest() {} } });
    assert.equal(session.operations.kind, "supported");
    const operation = Promise.resolve(session.operations.invokeOperation({ invocation: invocation("canceled-reentry"),
      observationTurnId: parseAgentTurnId("canceled-reentry") })).catch(() => undefined);
    const signal = await available.promise;
    const canceled = new AbortController();
    let nested: Promise<unknown> | undefined;
    signal.addEventListener("abort", () => {
      canceled.abort(new Error("The nested caller canceled its own close."));
      try { nested = Promise.resolve(session.close({ reason: "idle", signal: canceled.signal })).catch((cause: unknown) => cause); }
      catch (cause) { nested = Promise.resolve(["thrown", cause]); }
    }, { once: true });
    const first = await Promise.resolve(session.close({ reason: "shutdown" })).catch((cause: unknown) => cause);
    await operation;
    assert.deepEqual({ reasons, first, nested: await nested }, { reasons: ["shutdown"], first: undefined, nested: canceled.signal.reason });
  } finally {
    await fixture.registry.dispose();
  }
});

test("a close's 30-second deadline is armed before the stop's abort listeners run, so their time counts against it", async (t) => {
  const available = Promise.withResolvers<AbortSignal>();
  const finishProvider = Promise.withResolvers<void>();
  const fixture = await createHarness({ transformSession(session) {
    assert.equal(session.operations.kind, "supported");
    const operations = session.operations;
    return { ...session, async close(input) {
      await finishProvider.promise;
      return session.close(input);
    }, operations: { ...operations, async listOperations({ signal } = {}) {
      assert.ok(signal);
      available.resolve(signal);
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return operations.listOperations();
    } } };
  } });
  try {
    const session = await fixture.open("create");
    assert.equal(session.operations.kind, "supported");
    const operation = Promise.resolve(session.operations.invokeOperation({ invocation: invocation("deadline-listeners"),
      observationTurnId: parseAgentTurnId("deadline-listeners") })).catch(() => undefined);
    const signal = await available.promise;
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
    // A listener that takes 75 ms of the close's own time.
    signal.addEventListener("abort", () => t.mock.timers.tick(75), { once: true });
    const closing = watch(Promise.resolve(session.close({ reason: "shutdown" })));
    await flush();
    t.mock.timers.tick(30_000 - Date.now());
    await flush();
    const settled = closing();
    assert.deepEqual({ kind: settled.kind, at: settled.kind === "pending" ? null : settled.at }, { kind: "fulfilled", at: 30_000 });
    finishProvider.resolve();
    await operation;
  } finally {
    finishProvider.resolve();
    await fixture.registry.dispose();
  }
});

test("an operation whose in-flight output the close refused ends as the session closed, though its provider then reports completion", async () => {
  const held = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const refused = Promise.withResolvers<unknown>();
  const finishNative = Promise.withResolvers<void>();
  let heldSettled = false;
  const fixture = await createHarness({ transformSession(session, context) {
    assert.equal(session.operations.kind, "supported");
    return { ...session, operations: { ...session.operations, async invokeOperation(input) {
      input.onProviderExecutionStarted?.();
      const delivered = input.onOutput?.(createAgentEventOutput({
        protocolVersion: 14, sessionId: context.sessionId, turnId: input.observationTurnId,
        occurredAt: "2026-11-26T00:00:00.000Z", type: "runtime.warning",
        payload: { code: "pending_output", message: "Native operation output." },
      }));
      Promise.resolve(delivered).then(() => refused.resolve("accepted"), refused.resolve);
      await finishNative.promise;
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    } } };
  } });
  try {
    const session = await fixture.open("create");
    assert.equal(session.operations.kind, "supported");
    const result = Promise.resolve(session.operations.invokeOperation({ invocation: invocation("refused-output"),
      observationTurnId: parseAgentTurnId("refused-output"),
      onOutput() { entered.resolve(); return held.promise.finally(() => { heldSettled = true; }); },
    })).then((value) => value, (cause: unknown) => cause);
    await entered.promise;
    const closing = session.close({ reason: "shutdown" });
    const refusal = await refused.promise;
    assert.ok(refusal instanceof AgentProviderContractError && refusal.code === "session_closed");
    finishNative.resolve();
    const outcome = await result;
    assert.deepEqual({ outcome: outcome instanceof Error ? outcome.name : outcome, heldSettled }, { outcome: "AbortError", heldSettled: false });
    await closing;
  } finally {
    held.resolve();
    finishNative.resolve();
    await fixture.registry.dispose();
  }
});
