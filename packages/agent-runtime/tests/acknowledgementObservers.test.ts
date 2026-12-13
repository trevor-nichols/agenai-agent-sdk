// ------------------------------------------------------------------------------------------------
//                acknowledgementObservers.test.ts - Registry acknowledgement ownership
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseAgentTurnId } from "@agen-ai/agent-protocol";
import type { AgentProviderSession } from "../src/index.js";
import { createHarness, makeBinding } from "./fixtures/hostBindings/harness.js";

const probeFlag = "--probe-acknowledgement-observer";
const hooks = ["create", "branch", "turn"] as const;
const turnId = parseAgentTurnId("observer:turn");

async function completeTurn(session: AgentProviderSession, observer?: () => void) {
  const execution = session.startTurn({
    turnId, interactionMode: "default", parts: [{ type: "text", text: "Complete a fake turn." }],
    ...(observer === undefined ? {} : { onProviderExecutionStarted: observer }),
  });
  const terminals = [];
  for await (const frame of execution.outputs) {
    if (frame.kind !== "event") continue;
    if (frame.event.type === "request.opened") {
      const { request } = frame.event.payload;
      assert(request.requestKind === "approval");
      const choice = request.options[0];
      assert(choice);
      assert.deepEqual(await execution.resolveRequest({ resolution: { requestKind: "approval",
        requestId: request.requestId, disposition: "selected", optionId: choice.optionId } }), { status: "delivered" });
    }
    if (frame.event.type === "turn.completed") terminals.push(frame.event.payload.outcome);
  }
  assert.deepEqual(terminals, ["completed"]);
}

async function probe(hook: typeof hooks[number]) {
  const harness = await createHarness();
  const reported: unknown[] = [];
  const delivered = Promise.withResolvers<void>();
  const diagnostics = channel("agen-ai:agent-runtime:acknowledgement-observer");
  const record = (data: unknown) => { reported.push(data); delivered.resolve(); };
  diagnostics.subscribe(record);
  const release = Promise.withResolvers<void>();
  let calls = 0;
  async function observer() {
    calls++;
    await release.promise;
    throw new Error("Rejected asynchronous acknowledgement.");
  }
  try {
    const session = await harness.open(hook === "turn" ? "create" : hook, undefined,
      hook === "turn" ? {} : { onBindingCreated: observer });
    await completeTurn(session, hook === "turn" ? observer : undefined);
    assert.deepEqual(harness.fake.snapshot().turnIds, [turnId]);
    assert.equal(calls, 1);
    release.resolve();
    await delivered.promise;
    await setImmediate();
    assert.deepEqual(reported, [{
      code: "async_acknowledgement_rejected",
      observer: hook === "turn" ? "onProviderExecutionStarted" : "onBindingCreated",
      providerKey: harness.fake.definition.providerKey,
    }]);
    await session.close({ reason: "idle" });
  } finally {
    release.resolve();
    diagnostics.unsubscribe(record);
    await harness.registry.dispose();
  }
}

const probeArg = process.argv.indexOf(probeFlag);
if (probeArg >= 0) {
  const hook = hooks.find((candidate) => process.argv[probeArg + 1] === candidate);
  assert(hook);
  await probe(hook);
} else {
  test("the registry contains rejected acknowledgement promises without waiting for them", async (t) => {
    const run = promisify(execFile);
    for (const hook of hooks) await t.test(hook, async () => {
      await run(process.execPath, ["--unhandled-rejections=strict", "--import", "tsx", fileURLToPath(import.meta.url), probeFlag, hook],
        { timeout: 15_000 });
    });
  });

  test("an opted-in registry reports failed acknowledgements and still completes the native turn", async (t) => {
    for (const mode of ["throw", "reject"] as const) await t.test(mode, async () => {
      const reports: string[] = [];
      const fail = () => {
        const error = new Error("Fake application failure.");
        if (mode === "throw") throw error;
        return Promise.reject(error);
      };
      const harness = await createHarness({
        reportApplicationCallbackFailure(field) {
          reports.push(field);
          return fail();
        },
      });
      try {
        const session = await harness.open("create", undefined, { onBindingCreated: fail });
        await completeTurn(session, fail);
        assert.deepEqual(reports, ["onBindingCreated", "onProviderExecutionStarted"]);
        await session.close({ reason: "idle" });
      } finally {
        await harness.registry.dispose();
      }
    });
  });

  test("the registry preserves a binding observer result for a provider to observe", async () => {
    const promise = Promise.resolve("observer acknowledgement");
    const observed: unknown[] = [];
    const harness = await createHarness({
      transformAdapter: (adapter) => ({
        ...adapter,
        async createSession(input) {
          return adapter.createSession({
            ...input,
            onBindingCreated(binding) { observed.push(input.onBindingCreated(binding)); },
          });
        },
      }),
    });
    try {
      const session = await harness.open("create", undefined, { onBindingCreated: () => promise });
      assert.equal(observed.length, 1);
      assert.equal(await observed[0], "observer acknowledgement");
      await session.close({ reason: "idle" });
    } finally {
      await harness.registry.dispose();
    }
  });

  test("synchronous acknowledgement failures preserve binding cleanup and pre-entry retry", async (t) => {
    for (const hook of hooks) await t.test(hook, async () => {
      const harness = await createHarness();
      const host = makeBinding();
      const failure = new Error("Synchronous acknowledgement failed.");
      function observer() { throw failure; }
      const exactFailure = (error: unknown) => error === failure;
      try {
        if (hook === "turn") {
          const session = await harness.open("create", host.binding);
          await assert.rejects(completeTurn(session, observer), exactFailure);
          assert.deepEqual(harness.fake.snapshot().turnIds, []);
          assert.equal(host.releaseCount(), 0);
          await completeTurn(session);
          assert.deepEqual(harness.fake.snapshot().turnIds, [turnId]);
          await session.close({ reason: "idle" });
        } else {
          await assert.rejects(async () => harness.open(hook, host.binding, { onBindingCreated: observer }), exactFailure);
          assert.deepEqual(harness.fake.snapshot().turnIds, []);
        }
        assert.equal(host.releaseCount(), 1);
      } finally { await harness.registry.dispose(); }
    });
  });
}
