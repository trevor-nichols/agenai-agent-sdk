// ------------------------------------------------------------------------------------------------
//                lateOperationOutput.test.ts - An operation's output after it settles or its caller leaves, and what the session's stop leaves open - Dependencies: fake provider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { parseAgentSessionId } from "@agen-ai/agent-protocol";
import type { AgentProviderOutput } from "../src/index.js";
import { ACKNOWLEDGEMENT_CHANNEL, collectDiagnostics } from "./fixtures/diagnostics.js";
import { deferred } from "./fixtures/hostBindings/harness.js";
import { compaction, invoke, openRoute, outcomeOf, RETURNED, ROUTES, sessionInput, shapes, untilAborted } from "./fixtures/lateOperationOutput.js";

// ------------------------------------------------------------------------------------------------
//                Output after the caller left or the operation settled
// ------------------------------------------------------------------------------------------------

for (const route of ROUTES) {
  test(`${route}: a caller that aborts during a compaction returns at once, and its application still receives the started item, its closing item.completed and the usage, in order`, async () => {
    const teardown = deferred<void>();
    const torn = deferred<readonly string[]>();
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      await input.onOutput?.(emit.started());
      await untilAborted(input.signal);
      // The caller's wait ends here; native teardown publishes the rest afterwards.
      void teardown.promise.then(async () => {
        torn.resolve([await outcomeOf(() => input.onOutput?.(emit.completed("canceled"))), await outcomeOf(() => input.onOutput?.(emit.usage()))]);
      });
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("late-abort"));
    try {
      const caller = new AbortController();
      const received: AgentProviderOutput[] = [];
      const result = await invoke(session, { signal: caller.signal, onOutput(output) {
        received.push(output);
        if (received.length === 1) caller.abort();
      } });
      assert.equal(result, "accepted");
      assert.deepEqual(shapes(received), ["item.started in_progress"]);
      teardown.resolve();
      assert.deepEqual(await torn.promise, [RETURNED, RETURNED]);
      assert.deepEqual(shapes(received), ["item.started in_progress", "item.completed canceled", "usage.observed"]);
      assert.deepEqual(opened.reports, []);
    } finally { teardown.resolve(); await session.close({ reason: "idle" }); await opened.dispose(); }
  });

  test(`${route}: output after an operation settled waits for the application's callback, and its failure changes no result`, async () => {
    const late = deferred<() => unknown>();
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      late.resolve(() => input.onOutput?.(emit.usage()));
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("late-settled"));
    try {
      const hold = deferred<void>();
      const received: string[] = [];
      assert.equal(await invoke(session, { async onOutput(output) {
        received.push(shapes([output])[0]!);
        await hold.promise;
        throw new Error("The application failed the late usage.");
      } }), "completed");
      let acknowledged = false;
      const acknowledgement = outcomeOf(async () => { await (await late.promise)(); }).then((outcome) => { acknowledged = true; return outcome; });
      await setImmediate();
      assert.deepEqual({ received, acknowledged }, { received: ["usage.observed"], acknowledged: false });
      hold.resolve();
      // Without a reporter the provider receives the application's failure, as for any output; with one, the reporter does.
      assert.equal(await acknowledgement, route === "registry with reporter" ? RETURNED : "failed Error");
      assert.deepEqual(opened.reports, route === "registry with reporter" ? ["onOutput"] : []);
    } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  });

  test(`${route}: late output is still validated against its operation, and a late execution report is still refused`, async () => {
    const late = deferred<{ input: Parameters<Parameters<typeof openRoute>[1]>[0]; emit: ReturnType<typeof compaction> }>();
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      await input.onOutput?.(emit.started());
      await input.onOutput?.(emit.completed("completed"));
      late.resolve({ input, emit });
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("late-validated"));
    try {
      const received: AgentProviderOutput[] = [];
      assert.equal(await invoke(session, { onOutput(output) { received.push(output); } }), "completed");
      const { input, emit } = await late.promise;
      const foreign = compaction(parseAgentSessionId("another-session"), input.observationTurnId);
      assert.deepEqual({
        reopened: await outcomeOf(() => input.onOutput?.(emit.completed("canceled"))),
        foreign: await outcomeOf(() => input.onOutput?.(foreign.warning("foreign"))),
        report: await outcomeOf(() => input.onProviderExecutionStarted?.()),
        usage: await outcomeOf(() => input.onOutput?.(emit.usage())),
      }, {
        reopened: "refused invalid_turn_sequence", foreign: "refused output_session_mismatch",
        report: "refused invalid_operation_result", usage: RETURNED,
      });
      assert.deepEqual(shapes(received), ["item.started in_progress", "item.completed completed", "usage.observed"]);
    } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  });

  test(`${route}: output of a started operation still reaches the application once another operation left the session unusable`, async () => {
    const entered = deferred<void>();
    const resume = deferred<void>();
    let outcome: string | undefined;
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      entered.resolve();
      await resume.promise;
      outcome = await outcomeOf(() => input.onOutput?.(emit.warning("after the fence")));
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    }, { failSelection: true });
    const session = await opened.adapter.createSession(sessionInput("late-fenced"));
    try {
      const received: AgentProviderOutput[] = [];
      const running = invoke(session, { onOutput(output) { received.push(output); } });
      await entered.promise;
      if (session.configuration.kind !== "selectable") throw new Error("The fake must offer configuration.");
      await assert.rejects(Promise.resolve(session.configuration.applyConfigurationSelection({ selection: { key: "model", expectedCatalogRevision: 1,
        expectedFieldRevision: 1, value: { fieldKind: "single_select", optionId: "fake-model-2" } } })), { name: "AgentProviderDelegatedOperationError" });
      resume.resolve();
      assert.equal(await running, "completed");
      assert.deepEqual({ outcome, received: shapes(received) }, { outcome: RETURNED, received: ["runtime.warning"] });
    } finally { resume.resolve(); await session.close({ reason: "idle" }); await opened.dispose(); }
  });
}

// ------------------------------------------------------------------------------------------------
//                Items the session's stop leaves open
// ------------------------------------------------------------------------------------------------

for (const route of ROUTES) {
  test(`${route}: a close during a running compaction completes its started item as canceled, and the operation ends as the close did`, async () => {
    const refused = deferred<readonly string[]>();
    let atRefusal: string[] | undefined;
    let closing: Promise<unknown> | undefined;
    const received: AgentProviderOutput[] = [];
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      await Promise.resolve(input.onOutput?.(emit.started())).catch(() => undefined);
      atRefusal = shapes(received);
      refused.resolve([await outcomeOf(() => input.onOutput?.(emit.completed("canceled"))), await outcomeOf(() => input.onOutput?.(emit.usage()))]);
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("stop-running"));
    try {
      const result = await invoke(session, { onOutput(output) {
        received.push(output);
        closing ??= Promise.resolve(session.close({ reason: "shutdown" }));
      } });
      assert.ok(result instanceof Error && result.name === "AbortError" && result.message === "The provider session was closed.");
      assert.equal(await closing, undefined);
      assert.deepEqual(await refused.promise, ["refused session_closed", "refused session_closed"]);
      assert.deepEqual({ atRefusal, received: shapes(received) },
        { atRefusal: ["item.started in_progress", "item.completed canceled"], received: ["item.started in_progress", "item.completed canceled"] });
      const [started, completed] = received.map((output) => output.kind === "event" ? output.event : undefined);
      assert.ok(started?.type === "item.started" && completed?.type === "item.completed");
      // The runtime's completion keeps every detail the application received, the item ID and observation turn included.
      assert.deepEqual({ ...completed.payload, status: "in_progress" }, started.payload);
      assert.deepEqual([completed.sessionId, completed.turnId], [started.sessionId, started.turnId]);
      assert.deepEqual(opened.reports, []);
    } finally { await session.close({ reason: "idle" }); await opened.dispose(); }
  });

  test(`${route}: a close after the caller left completes the item the provider had not ended, and refuses its later teardown`, async () => {
    const teardown = deferred<void>();
    const refused = deferred<readonly string[]>();
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      await input.onOutput?.(emit.started());
      await untilAborted(input.signal);
      void teardown.promise.then(async () => {
        refused.resolve([await outcomeOf(() => input.onOutput?.(emit.completed("canceled"))), await outcomeOf(() => input.onOutput?.(emit.usage()))]);
      });
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("stop-departed"));
    try {
      const caller = new AbortController();
      const received: AgentProviderOutput[] = [];
      assert.equal(await invoke(session, { signal: caller.signal, onOutput(output) { received.push(output); caller.abort(); } }), "accepted");
      assert.equal(await session.close({ reason: "shutdown" }), undefined);
      assert.deepEqual(shapes(received), ["item.started in_progress", "item.completed canceled"]);
      teardown.resolve();
      assert.deepEqual(await refused.promise, ["refused session_closed", "refused session_closed"]);
      assert.deepEqual(shapes(received), ["item.started in_progress", "item.completed canceled"]);
    } finally { teardown.resolve(); await opened.dispose(); }
  });

  test(`${route}: a close completes nothing the provider already ended, and nothing for an operation without onOutput`, async () => {
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId, `item:${String(input.invocation.invocationId)}`);
      input.onProviderExecutionStarted?.();
      await input.onOutput?.(emit.started());
      if (String(input.invocation.invocationId) !== "late:silent") await input.onOutput?.(emit.completed("completed"));
      return { invocationId: input.invocation.invocationId, status: "completed" as const };
    });
    const session = await opened.adapter.createSession(sessionInput("stop-nothing"));
    try {
      const received: AgentProviderOutput[] = [];
      assert.equal(await invoke(session, { onOutput(output) { received.push(output); } }), "completed");
      if (session.operations.kind !== "supported") throw new Error("The fake must offer operations.");
      const silent = await session.operations.invokeOperation({ invocation: { invocationId: "late:silent" as never,
        operationId: "fake.session.reset" as never, expectedRevision: 1, values: [] }, observationTurnId: "late:silent" as never });
      assert.equal(silent.status, "completed");
      assert.equal(await session.close({ reason: "idle" }), undefined);
      assert.deepEqual(shapes(received), ["item.started in_progress", "item.completed completed"]);
    } finally { await opened.dispose(); }
  });

  test(`${route}: a runtime completion the application's callback fails is reported, never thrown into the close`, async (t) => {
    const opened = await openRoute(route, async (input, context) => {
      const emit = compaction(context.sessionId, input.observationTurnId);
      input.onProviderExecutionStarted?.();
      await input.onOutput?.(emit.started());
      return { invocationId: input.invocation.invocationId, status: "accepted" as const };
    }, { providerKey: `completion-observer-${route.replaceAll(" ", "-")}` });
    t.after(opened.dispose);
    const session = await opened.adapter.createSession(sessionInput("stop-failing"));
    const diagnostics = collectDiagnostics(ACKNOWLEDGEMENT_CHANNEL);
    t.after(() => { diagnostics.stop(); });
    const received: string[] = [];
    assert.equal(await invoke(session, { onOutput(output) {
      received.push(shapes([output])[0]!);
      if (received.length === 2) throw new Error("The application failed the runtime's completion.");
    } }), "accepted");
    assert.equal(await session.close({ reason: "idle" }), undefined);
    const expected = { code: "runtime_completion_rejected", observer: "onOutput", providerKey: opened.providerKey };
    if (route !== "registry with reporter") await diagnostics.waitFor(expected);
    assert.deepEqual(received, ["item.started in_progress", "item.completed canceled"]);
    await diagnostics.drainQueuedDelivery();
    assert.deepEqual({ reports: opened.reports, published: diagnostics.messages }, route === "registry with reporter"
      ? { reports: ["onOutput"], published: [] }
      : { reports: [], published: [expected] });
  });
}
