// ------------------------------------------------------------------------------------------------
//                loginWorkOwnership.test.ts - A login's owned native work, not its published phase, decides its end
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import { AgentHostError } from "../src/index.js";
import { settle } from "./fixtures.js";
import { SIGNED_IN, gate, loginProgress, scriptedHost, terminalPrompt, untilPhase, withLogin } from "./support/scriptedSignIn.js";

const AUTHENTICATION_TIMEOUT_MS = 1_000;

test("the login deadline cancels typed input still pending after the reader reported expiry, and the next login starts", async (t) => {
  const inputEntered = gate();
  const expire = gate();
  const inputReleased = gate();
  const cancels: string[] = [];
  let attempts = 0;
  const { host } = await scriptedHost(withLogin(() => ({
    async *start({ attemptId, signal }) {
      attempts += 1;
      yield terminalPrompt(attemptId);
      if (attempts > 1) return void await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
      await expire.opened;
      yield loginProgress(attemptId, "expired");
    },
    async respond() {
      inputEntered.open();
      await inputReleased.opened;
      return { status: "failed", error: { category: "authentication", code: "fake_input_expired", message: "Expired.", recovery: { kind: "retry" } } };
    },
    async cancel({ attemptId }) {
      cancels.push(attemptId);
      inputReleased.open();
      return { status: "canceled" };
    },
  })), { authenticationTimeoutMs: AUTHENTICATION_TIMEOUT_MS });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { flowId } = await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
  await untilPhase(host, "waiting");
  let responded = false;
  const responding = host.respondToAuthentication(SIGNED_IN, { flowId: flowId!, input: { kind: "terminal", data: "code\n" } })
    .then(() => "resolved", (error: unknown) => error instanceof AgentHostError ? error.code : "foreign").finally(() => { responded = true; });
  await inputEntered.opened;
  expire.open();
  await settle();
  assert.deepEqual([responded, cancels], [false, []], "the input waits for the attempt's cancel");
  t.mock.timers.tick(AUTHENTICATION_TIMEOUT_MS);
  await settle();
  assert.deepEqual(cancels, [flowId], "the deadline cancels the attempt whose input is still owned");
  assert.equal(await responding, "agent_host_authentication_failed");
  const next = await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
  assert.notEqual(next.flowId, flowId);
  t.mock.timers.reset();
  await host.dispose();
});

test("a reader that rejects after the harness definitively canceled its login leaves no fence behind", async () => {
  const canceled = gate();
  const cleanup = gate();
  let attempts = 0;
  const { host } = await scriptedHost(withLogin(() => ({
    async *start({ attemptId, signal }) {
      attempts += 1;
      const first = attempts === 1;
      try {
        yield terminalPrompt(attemptId);
        await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
      } finally {
        if (first) {
          await cleanup.opened;
          throw new Error("The login's pipe closed.");
        }
      }
    },
    async cancel() {
      canceled.open();
      return { status: "canceled" };
    },
  })));
  const { flowId } = await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
  await untilPhase(host, "waiting");
  const canceling = host.cancelAuthentication(SIGNED_IN, flowId!);
  await canceled.opened;
  await settle();
  cleanup.open();
  const state = await canceling;
  assert.deepEqual([state.phase, state.flowId], ["canceled", flowId]);
  const next = await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
  assert.notEqual(next.flowId, flowId);
  await host.dispose();
});

test("an attempt's typed inputs reach the harness in order, the next only once the previous one's receipt arrived", async () => {
  const receipts = [gate(), gate()];
  const entered: string[] = [];
  const { host } = await scriptedHost(withLogin(() => ({
    async *start({ attemptId, signal }) {
      yield terminalPrompt(attemptId);
      await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
    },
    async respond({ input }) {
      entered.push(input.data);
      await receipts[entered.length - 1]!.opened;
      return { status: "completed" };
    },
  })));
  const { flowId } = await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
  await untilPhase(host, "waiting");
  const send = (data: string) => host.respondToAuthentication(SIGNED_IN, { flowId: flowId!, input: { kind: "terminal", data } });
  const first = send("first\n");
  const second = send("second\n");
  await settle();
  assert.deepEqual(entered, ["first\n"], "the second input waits for the first one's receipt");
  receipts[0]!.open();
  await first;
  await settle();
  assert.deepEqual(entered, ["first\n", "second\n"]);
  receipts[1]!.open();
  await second;
  await host.dispose();
});

test("disposal ends an attempt its reader already decided by joining that reader, with no native cancel", async () => {
  const completed = gate();
  const cleanup = gate();
  let cancels = 0;
  const { host } = await scriptedHost(withLogin(() => ({
    async *start({ attemptId }) {
      yield terminalPrompt(attemptId);
      await completed.opened;
      yield loginProgress(attemptId, "completed");
      await cleanup.opened;
    },
    async cancel() {
      cancels += 1;
      return { status: "canceled" };
    },
  })));
  await host.startAuthentication(SIGNED_IN, { flow: "terminal" });
  await untilPhase(host, "waiting");
  completed.open();
  await untilPhase(host, "succeeded");
  let disposed = false;
  const disposal = host.dispose().finally(() => { disposed = true; });
  await settle();
  assert.deepEqual([disposed, cancels], [false, 0], "disposal joins the decided attempt's reader and sends it no cancel");
  cleanup.open();
  await disposal;
  assert.equal(cancels, 0);
});
