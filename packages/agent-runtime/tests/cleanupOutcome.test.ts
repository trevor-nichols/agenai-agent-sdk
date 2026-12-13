// ------------------------------------------------------------------------------------------------
//                cleanupOutcome.test.ts - A close or a disposal that returns owing work keeps calling through until it completes - Dependencies: harness, fakeProvider
// ------------------------------------------------------------------------------------------------

import assert from "node:assert/strict";
import test from "node:test";

import {
  AgentCleanupOwedError, combineAgentCleanupOutcomes, createAgentProviderRegistry,
  parseAgentCleanupOutcome, requireAgentCleanupComplete, type AgentCleanupReceipt, type AgentProviderDriver,
} from "../src/index.js";
import { createFakeAgentProvider } from "../src/testing/index.js";
import { createHarness, hasContractCode } from "./fixtures/hostBindings/harness.js";
import { scenario } from "./fixtures/sessionInteractions.js";

const OWED = { kind: "cleanup_owed", owed: ["fake process stop"] } as const;

test("public cleanup helpers distinguish completion from debt across receipt shapes", () => {
  const { providerKey } = createFakeAgentProvider().definition;
  const completed = { cleanup: "completed" } as const;
  const interimOwed = { cleanup: "owed" } as const;
  const genericDebt = { kind: "cleanup_owed", owed: ["provider cleanup"] } as const;
  const cases = [
    { receipt: undefined, expected: undefined },
    { receipt: completed, expected: undefined },
    { receipt: interimOwed, expected: genericDebt },
    { receipt: OWED, expected: OWED },
  ] satisfies readonly { receipt: AgentCleanupReceipt; expected: typeof genericDebt | typeof OWED | undefined }[];
  for (const { receipt, expected } of cases) {
    if (expected) {
      assert.throws(() => requireAgentCleanupComplete(receipt), (error: unknown) => {
        assert.ok(error instanceof AgentCleanupOwedError);
        assert.deepEqual(error.outcome, expected);
        if (receipt === OWED) assert.equal(error.outcome, receipt);
        return true;
      });
    } else {
      requireAgentCleanupComplete(receipt);
    }
    assert.deepEqual(parseAgentCleanupOutcome(providerKey, receipt), expected);
  }
  assert.equal(combineAgentCleanupOutcomes([completed, undefined]), undefined);
  assert.deepEqual(combineAgentCleanupOutcomes([undefined, OWED, completed, interimOwed]), {
    kind: "cleanup_owed", owed: ["fake process stop", "provider cleanup"],
  });
});

test("a session close returning owed work keeps the session closing, and the next close calls through until it completes", async () => {
  let closes = 0;
  const harness = await createHarness({ transformSession: (session) => ({ ...session, async close(input) {
    closes += 1;
    if (closes === 1) return OWED;
    await session.close(input);
    return undefined;
  } }) });
  try {
    const session = await harness.open("create");
    assert.deepEqual(await session.close({ reason: "idle" }), OWED);
    assert.equal(await session.close({ reason: "idle" }), undefined);
    assert.equal(await session.close({ reason: "idle" }), undefined);
    assert.equal(closes, 2);
  } finally { await harness.registry.dispose(); }
});

test("a session with interaction handlers whose close returns owed work keeps closing, and the next close calls through", async (t) => {
  let closes = 0;
  const fixture = await scenario({ openingOffer: false, transformSession: (session) => ({ ...session, async close(input) {
    closes += 1;
    if (closes === 1) return OWED;
    await session.close(input);
    return undefined;
  } }) });
  t.after(() => fixture.dispose());
  const session = await fixture.open("create", undefined, { interactions: { onRequest() {} } });
  assert.deepEqual(await session.close({ reason: "idle" }), OWED);
  assert.equal(await session.close({ reason: "idle" }), undefined);
  assert.equal(await session.close({ reason: "idle" }), undefined);
  assert.equal(closes, 2);
});

test("an instance disposal returning owed work keeps it disposing, and the next disposal calls through until it completes", async () => {
  const fake = createFakeAgentProvider();
  let disposals = 0;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, async dispose() {
      disposals += 1;
      if (disposals === 1) return OWED;
      await instance.dispose();
      return undefined;
    } };
  } };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  assert.deepEqual(await registry.dispose(), { kind: "cleanup_owed", owed: [`${fake.definition.instanceId}: fake process stop`] });
  assert.equal(await registry.dispose(), undefined);
  assert.equal(await registry.dispose(), undefined);
  assert.equal(disposals, 2);
});

test("interim provider receipts preserve owed cleanup and a later completion", async () => {
  const fake = createFakeAgentProvider();
  let disposals = 0;
  const driver: AgentProviderDriver = { ...fake.driver, async materialize(definition) {
    const instance = await fake.driver.materialize(definition);
    return { ...instance, async dispose() {
      if (++disposals === 1) return { cleanup: "owed" } as never;
      await instance.dispose();
      return { cleanup: "completed" } as never;
    } };
  } };
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [fake.definition] });
  assert.deepEqual(await registry.dispose(), { kind: "cleanup_owed", owed: [`${fake.definition.instanceId}: provider cleanup`] });
  assert.equal(await registry.dispose(), undefined);
  assert.equal(await registry.dispose(), undefined);
  assert.equal(disposals, 2);
});

test("a cleanup outcome of another shape is the provider's contract failure", async () => {
  let closes = 0;
  const harness = await createHarness({ transformSession: (session) => ({ ...session, async close(input) {
    closes += 1;
    if (closes === 1) return { kind: "done" } as never;
    await session.close(input);
    return undefined;
  } }) });
  try {
    const session = await harness.open("create");
    await assert.rejects(Promise.resolve(session.close({ reason: "idle" })), hasContractCode("invalid_cleanup_outcome"));
    assert.equal(await session.close({ reason: "idle" }), undefined);
  } finally { await harness.registry.dispose(); }
});
