// ------------------------------------------------------------------------------------------------
//                grokBuildEffortSelection.test.ts - Effort write preflight, resend and restore
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID } from './support/grokBuildAdapterTestHarness.js';
import { effortRow, grokBuildOpening, initializeWith, instanceCatalog, selectField } from './support/grokBuildReasoningEfforts.js';
import {
  A, B, PLAIN, X, OMITTED, completedTurn, configReply, effortWrite, modelState, modelWrite, newReply, plainModel,
  select, setter, setters, warnings, withoutEffort,
} from './support/grokBuildWritePaths.js';

// W2, W5, W12, R1 (T1, T2, T17). The peer's native-shaped switch drops effort on PLAIN and carries it on B.
for (const [name, target, row, afterReply] of [
  ['drops effort', PLAIN, plainModel(), false],
  ['carries an unlisted effort', B, withoutEffort(B), false],
  ['announces its drop after the reply', PLAIN, plainModel(), true],
] as const) {
  test(`a Grok model-only switch omits the chosen effort when Grok ${name}`, async (t) => {
    const catalog = modelState(A, row);
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, X),
      script: { initialize: initializeWith(catalog), sessionNew: newReply(A, 'high', catalog), configNotificationsAfterReply: afterReply },
    });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    const before = harness.peer.received.length;
    const receipt = await select(session, 'model', target);
    assert.deepEqual(setters(harness.peer, before), [modelWrite(target)]);
    assert.equal(receipt.status, 'completed');
    assert.deepEqual(warnings(receipt.outputs), [{ code: OMITTED, message: `Grok Build did not send reasoning effort "xhigh" for model "${target}".` }]);
    assert.equal(session.configuration.kind, 'selectable');
    assert.equal(selectField(await session.configuration.listConfiguration(), 'reasoning_effort').currentValue, X);
    assert.deepEqual(warnings(await completedTurn(session)), []);
  });
}

// W3, W13, R1 (T9). The instance listing still comes from initialize and the load is per-process.
for (const chosenModel of [A, 'grok-default']) {
  test(`an effort selected under ${chosenModel} is rejected by the load menu before writing`, async (t) => {
    const nativeModel = chosenModel === A ? A : B;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(chosenModel),
      script: { sessionLoad: { ...configReply(nativeModel, 'high'), models: modelState(nativeModel, withoutEffort(nativeModel)) } },
    });
    t.after(harness.cleanup);
    const session = await harness.openSession();
    const before = harness.peer.received.length;
    const receipt = await select(session, 'reasoning_effort', X);
    assert.deepEqual(setters(harness.peer, before), []);
    assert.equal(receipt.status, 'failed');
    assert.equal(receipt.error?.code, 'grok_build_effort_not_offered');
    assert.deepEqual(warnings(receipt.outputs), []);
    assert.equal(session.configuration.kind, 'selectable');
    assert.equal(selectField(await session.configuration.listConfiguration(), 'reasoning_effort').currentValue, 'grok-default');
  });
}

// W3, W12, R1 (T12). Inject independent native drift, so re-selection would otherwise reassert the model.
test('an unlisted effort re-selection completes before any model reassertion', async (t) => {
  const catalog = modelState(A, plainModel());
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    configuration: grokBuildOpening(A, X),
    script: {
      initialize: initializeWith(catalog),
      sessionNew: newReply(A, X, catalog),
      onRequest(message) {
        const write = setter(message);
        // Injected acknowledgement lets this test reach its re-selection even on the pre-filter writer.
        if (write?.configId === 'reasoning_effort') return configReply(PLAIN, X);
      },
      async onPrompt({ notify }) {
        notify('_x.ai/session_notification', { sessionId: GROK_BUILD_TEST_THREAD_ID,
          update: { sessionUpdate: 'model_changed', model_id: A, reasoning_effort: 'low' },
        });
        return { stopReason: 'end_turn' };
      },
    },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal((await select(session, 'model', PLAIN)).status, 'completed');
  await completedTurn(session);
  const before = harness.peer.received.length;
  const receipt = await select(session, 'reasoning_effort', X);
  assert.deepEqual(setters(harness.peer, before), []);
  assert.equal(receipt.status, 'completed');
  assert.deepEqual(warnings(receipt.outputs), []);
});

// W3, W5, W12, W13, R1 (T16, T17). The model reassertion was already planned when a refresh arrives during its write.
for (const [name, arrival, afterReply] of [
  ['a list arriving before preflight governs the in-place effort selection at the matching write stage', 'before preflight', false],
  ['a list arriving during model setter governs the in-place effort selection at the matching write stage', 'during model setter', false],
  ['a listed effort is sent when Grok announces its own setters before the reply', 'no refresh', false],
  ['a listed effort is sent when Grok announces its own setters after the reply', 'no refresh', true],
] as const) {
  test(name, async (t) => {
    const newer = modelState(B, withoutEffort(B));
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(B),
      script: {
        sessionNew: newReply(B, 'high'),
        configNotificationsAfterReply: afterReply,
        onRequest(message, notify) {
          if (arrival === 'during model setter' && setter(message)?.configId === 'model') {
            // Injected: the process reports a new list while the model setter is in flight.
            notify('_x.ai/models/update', newer);
          }
          return undefined;
        },
        async onPrompt({ notify }) {
          if (arrival === 'before preflight') notify('_x.ai/models/update', newer);
          notify('_x.ai/session_notification', { sessionId: GROK_BUILD_TEST_THREAD_ID,
            update: { sessionUpdate: 'model_changed', model_id: A, reasoning_effort: 'low' },
          });
          return { stopReason: 'end_turn' };
        },
      },
    });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    await completedTurn(session);
    const before = harness.peer.received.length;
    const receipt = await select(session, 'reasoning_effort', X);
    const expected = arrival === 'before preflight' ? [] : arrival === 'during model setter'
      ? [modelWrite(B)] : [modelWrite(B), effortWrite(X)];
    assert.deepEqual(setters(harness.peer, before), expected);
    assert.equal(receipt.status, arrival === 'before preflight' ? 'failed' : 'completed');
    assert.equal(receipt.error?.code, arrival === 'before preflight' ? 'grok_build_effort_not_offered' : undefined);
    assert.deepEqual(warnings(receipt.outputs).map(({ code }) => code), arrival === 'during model setter' ? [OMITTED] : []);
  });
}

// W11, R1, R2 (T4). Injected refreshes independently change the process list, leaving the attestation fixed.
for (const attestationListsPrior of [true, false]) {
  test(`Grok default restore filters a candidate only when the initialize attestation lists it: ${attestationListsPrior}`, async (t) => {
    const old = attestationListsPrior ? modelState(A) : modelState(A, withoutEffort(A));
    const newer = attestationListsPrior ? modelState(A, withoutEffort(A)) : modelState(A);
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      initialize: initializeWith(old),
      sessionNew: newReply(A, X, old),
      async onPrompt({ notify }) {
        notify('_x.ai/models/update', newer);
        return { stopReason: 'end_turn' };
      },
    } });
    t.after(harness.cleanup);
    await instanceCatalog(harness);
    const session = await harness.createSession();
    await completedTurn(session);
    for (const cycle of [0, 1]) {
      const before = harness.peer.received.length;
      assert.equal((await select(session, 'reasoning_effort', 'low')).status, 'completed');
      const returning = await select(session, 'reasoning_effort', 'grok-default');
      assert.deepEqual(setters(harness.peer, before), cycle === 0 ? [effortWrite('low')] : []);
      assert.equal(returning.status, 'completed');
      assert.deepEqual(warnings(returning.outputs).map(({ code }) => code), attestationListsPrior ? [OMITTED] : []);
      const unrelated = await select(session, 'model', A);
      assert.equal(unrelated.status, 'completed');
      assert.deepEqual(warnings(unrelated.outputs), []);
    }
    assert.deepEqual(warnings(await completedTurn(session, 'after-default')).map(({ code }) => code), ['grok_default_not_restored']);
  });
}

// W11, R1, R2 (T4, T17). Match Grok's current effort but distinguish an inherited selection from Grok's own effort.
for (const inherited of [true, false]) {
  test(`an omitted restore while Grok already holds its prior effort preserves unrestored delivery (inherited: ${inherited})`, async (t) => {
    let refresh = false;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, inherited ? X : undefined),
      script: {
        sessionLoad: configReply(A, X),
        async onPrompt({ notify }) {
          if (refresh) notify('_x.ai/models/update', modelState(A, withoutEffort(A)));
          return { stopReason: 'end_turn' };
        },
      },
    });
    t.after(harness.cleanup);
    const session = await harness.openSession();
    assert.equal((await select(session, 'reasoning_effort', 'low')).status, 'completed');
    assert.equal((await select(session, 'reasoning_effort', X)).status, 'completed');
    refresh = true;
    await completedTurn(session);
    const before = harness.peer.received.length;
    const receipt = await select(session, 'reasoning_effort', 'grok-default');
    assert.deepEqual(setters(harness.peer, before), []);
    assert.equal(receipt.status, 'completed');
    assert.deepEqual(warnings(receipt.outputs).map(({ code }) => code), [OMITTED]);
    assert.deepEqual(warnings(await completedTurn(session, 'after-inherited-default')).map(({ code }) => code),
      inherited ? ['grok_default_not_restored'] : []);
  });
}

// W2, W5 (T17). Incomplete synthetic evidence and the native alias-row shape each keep the old write.
for (const row of [
  { modelId: B, name: 'Grok 4.6', _meta: { supportsReasoningEffort: false, reasoningEfforts: [] } },
  { modelId: B, name: 'Grok 4.6', _meta: { supportsReasoningEffort: true, reasoningEfforts: [effortRow('low', 'Gentle', { id: 'gentle' })] } },
]) {
  test(`an unknown process menu keeps the prior effort write behavior (${row._meta.supportsReasoningEffort ? 'alias' : 'incomplete'})`, async (t) => {
    const catalog = modelState(A, row);
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, X),
      script: { initialize: initializeWith(catalog), sessionNew: newReply(A, X, catalog),
        // Injected Grok switch report, with another effort, to make the resend observable.
        onRequest(message) {
          if (setter(message)?.value === B) return configReply(B, 'low');
          if (setter(message)?.configId === 'reasoning_effort') return configReply(B, X);
        },
      },
    });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    const before = harness.peer.received.length;
    const receipt = await select(session, 'model', B);
    assert.deepEqual(setters(harness.peer, before), [modelWrite(B), effortWrite(X)]);
    assert.equal(receipt.status, 'completed');
    assert.deepEqual(warnings(receipt.outputs), []);
  });
}
