// ------------------------------------------------------------------------------------------------
//                grokBuildEffortWarnings.test.ts - Public warning names under Grok display policies
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createGrokBuildAdapterHarness } from './support/grokBuildAdapterTestHarness.js';
import { grokBuildOpening, initializeWith, instanceCatalog, selectField } from './support/grokBuildReasoningEfforts.js';
import { A, B, PLAIN, X, OMITTED, completedTurn, configReply, effortWrite, modelState, modelWrite, newReply, plainModel,
  select, setter, setters, turn, warnings, withoutEffort } from './support/grokBuildWritePaths.js';

const GENERIC = 'Grok Build did not send the reasoning effort for the current model.';

// W7, W9a, R1, R2 (T14). The load is per-process while the published catalog still knows both identities.
for (const kind of ['identity', 'display'] as const) {
  for (const delivery of ['receipt', 'turn'] as const) {
    test(`an effort omission on a Grok ${delivery} respects model ${kind} policy`, async (t) => {
      const harness = createGrokBuildAdapterHarness('scripted', [], [], {
        configuration: grokBuildOpening(B, X),
        provider: { displayPolicy: (value, context) => context.kind === kind && value === B ? undefined : value },
        script: {
          initialize: initializeWith(modelState(A)),
          sessionNew: newReply(B, X),
          sessionLoad: { ...configReply(B, X, 'auto'), models: modelState(B, withoutEffort(B)) },
        },
      });
      t.after(harness.cleanup);
      await instanceCatalog(harness);
      const session = await (delivery === 'receipt' ? harness.createSession() : harness.openSession());
      const control = session.configuration;
      assert.equal(control.kind, 'selectable');
      const catalog = await control.listConfiguration();
      assert.equal(selectField(catalog, 'model').currentValue, kind === 'identity' ? 'grok-session-choice' : B);
      const outputs = delivery === 'turn' ? await completedTurn(session) : await (async () => {
        const receipt = await select(session, 'permission_mode', 'auto');
        assert.equal(receipt.status, 'completed');
        assert.deepEqual(warnings(await completedTurn(session)), []);
        return receipt.outputs;
      })();
      assert.deepEqual(warnings(outputs), [{ code: OMITTED,
        message: kind === 'display' ? GENERIC : 'Grok Build did not send reasoning effort "xhigh" for the current model.' }]);
    });
  }
}

// W2, W5, W6, R1: optional warning prose cannot replace the native settlement of a selection.
for (const settlement of ['completed', 'accepted'] as const) {
  test(`a throwing Grok display policy preserves the ${settlement} receipt with a generic omission`, async (t) => {
    const catalog = modelState(A, plainModel());
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, X),
      provider: { credentials: { apiKey: 'fixture-throwing-policy-key' }, displayPolicy(value, { field }) {
        if (field === 'setting.kept') throw new Error('Fixture policy refused the warning name');
        return value;
      } },
      script: {
        initialize: initializeWith(catalog),
        sessionNew: newReply(A, X, catalog),
        onRequest(message, notify) {
          // Injected refresh while the forward effort setter is in flight.
          if (settlement === 'accepted' && setter(message)?.value === 'low') notify('_x.ai/models/update', modelState(A, withoutEffort(A)));
          return undefined;
        },
        // Injected ambiguous native failure, followed by a known menu that precludes compensation.
        requestError: (message) => settlement === 'accepted' && setter(message)?.value === 'low' ? -32603 : undefined,
      },
    });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    const [selected] = await Promise.allSettled([settlement === 'completed' ? select(session, 'model', PLAIN) : select(session, 'reasoning_effort', 'low')]);
    assert.deepEqual(setters(harness.peer), settlement === 'completed' ? [modelWrite(PLAIN)] : [effortWrite('low')]);
    if (selected.status === 'rejected') throw selected.reason;
    const receipt = selected.value;
    assert.equal(receipt.status, settlement);
    assert.deepEqual(warnings(receipt.outputs), [{ code: OMITTED, message: GENERIC }]);
    if (settlement === 'accepted') await assert.rejects(async () => turn(session), { reasonCode: 'grok_build_configuration_outcome_uncertain' });
    else await completedTurn(session);
  });
}
