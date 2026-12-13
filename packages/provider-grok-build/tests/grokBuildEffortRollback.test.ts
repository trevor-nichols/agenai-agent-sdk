// ------------------------------------------------------------------------------------------------
//                grokBuildEffortRollback.test.ts - Compensating effort, receipts and session reuse
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import { grokBuildOpening } from './support/grokBuildReasoningEfforts.js';
import {
  A, B, X, OMITTED, completedTurn, configReply, effortWrite, modelState, modelWrite,
  newReply, select, setter, setters, turn, warnings, withoutEffort,
} from './support/grokBuildWritePaths.js';

// W2, W6, W12, R1 (T6, T8, T17). All variants run the same model-compensation path.
for (const priorMenu of ['listed', 'unknown', 'unlisted with prior report', 'unlisted with different report'] as const) {
  test(`Grok model rollback settles against a restored model with its prior effort ${priorMenu}`, async (t) => {
    let rejectedForward = false;
    let switched = false;
    const unlisted = priorMenu.startsWith('unlisted');
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, X),
      script: {
        sessionNew: newReply(A, X),
        onRequest(message, notify) {
          const write = setter(message);
          if (write?.value === B) {
            switched = true;
            // Injected native switch report differing from the retained choice makes the forward setter necessary.
            return configReply(B, 'low');
          }
          if (write?.value !== A || !switched || priorMenu === 'listed') return;
          // Injected menu change while the compensating model setter is in flight.
          notify('_x.ai/models/update', priorMenu === 'unknown'
            ? { currentModelId: A, availableModels: [] } : modelState(A, withoutEffort(A)));
          return configReply(A, priorMenu === 'unlisted with different report' ? 'low' : X);
        },
        requestError(message) {
          if (switched && !rejectedForward && setter(message)?.configId === 'reasoning_effort') {
            rejectedForward = true;
            return -32602; // Injected before-effect refusal of the forward setter.
          }
        },
      },
    });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    const receipt = await select(session, 'model', B);
    assert.deepEqual(setters(harness.peer), [modelWrite(B), effortWrite(X), modelWrite(A), ...unlisted ? [] : [effortWrite(X)]]);
    assert.equal(receipt.status, unlisted ? 'accepted' : 'failed');
    assert.deepEqual(warnings(receipt.outputs).map(({ code }) => code), unlisted ? [OMITTED] : []);
    if (unlisted) {
      await assert.rejects(async () => turn(session), { reasonCode: 'grok_build_configuration_outcome_uncertain' });
    } else {
      assert.ok(receipt.error);
      await completedTurn(session);
    }
  });
}

// W3, W6 (T7). An internal error can follow effect; the provider must confirm the compensation.
test('a Grok effort setter with an ambiguous error is compensated before reuse', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    configuration: grokBuildOpening(A, X),
    script: {
      sessionNew: newReply(A, X),
      // Injected internal error with no observation of the requested value.
      requestError: (message) => setter(message)?.value === 'low' ? -32603 : undefined,
    },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const receipt = await select(session, 'reasoning_effort', 'low');
  assert.deepEqual(setters(harness.peer), [effortWrite('low'), effortWrite(X)]);
  assert.equal(receipt.status, 'failed');
  assert.ok(receipt.error);
  assert.deepEqual(warnings(receipt.outputs), []);
  await completedTurn(session);
});

// W6, R1 (TW). Source-derived current effort outside the menu (Grok Build 1.0.45 source, agent/session_config.rs:137-145).
test('the rollback warning describes an unpublished native effort generically', async (t) => {
  const unpublished = 'native-only-effort';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    sessionNew: newReply(A, unpublished),
    requestError: (message) => setter(message)?.value === 'low' ? -32603 : undefined,
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const receipt = await select(session, 'reasoning_effort', 'low');
  assert.deepEqual(setters(harness.peer), [effortWrite('low')]);
  assert.equal(receipt.status, 'accepted');
  assert.deepEqual(warnings(receipt.outputs), [{ code: OMITTED,
    message: 'Grok Build did not send the reasoning effort for model "grok-4.7".' }]);
  await assert.rejects(async () => turn(session), { reasonCode: 'grok_build_configuration_outcome_uncertain' });
});
