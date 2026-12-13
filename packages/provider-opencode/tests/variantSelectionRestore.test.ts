// ------------------------------------------------------------------------------------------------
//                variantSelectionRestore.test.ts - Selecting the last OpenCode default restores what the session held, its variant left out where unlisted (EP-20261205-001 D1, D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { codes, ended, modelReads, modelWrites, nextModelRead, NOT_SENT, pair, select, SOL, TERRA, turns, warnings,
  withoutVariant } from './support/variantScene.js';

const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: pair(TERRA, 'none') } };
const modelChanges = [{ models: withoutVariant(TERRA, 'none') }];
const TERRA_NONE = 'openai/gpt-6.1-terra does not offer the variant none, so it was not sent.';

/** Resumed on Terra with none, the provider's own Sol written at the first turn; then OpenCode's list drops none from Terra. */
async function onSolThenDropped(label: string, extra: Readonly<Record<string, unknown>> = {}, count = 2) {
  const harness = await createOpenCodeHarness({ sessions, events: [turns(count, label)], resolveVariants: true, modelChanges, ...extra });
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }]));
  const before = modelReads(harness.requests);
  await runOpenCodeTurn(session, openCodeTurn('On Sol', '1'));
  await nextModelRead(harness.requests, before);
  harness.armModelChange();
  return { harness, session };
}

// Spec row: select last remaining sentinel. Peer: injected starting record and model list change; source-derived resolution.
test('selecting OpenCode default for the last setting puts back the model the session held with OpenCode\'s default variant when its '
  + 'variant is no longer listed, and the selection warns', async (t) => {
  const { harness, session } = await onSolThenDropped('restore');
  t.after(harness.dispose);
  const restored = await select(session, 'model', 'opencode-default');
  const next = await runOpenCodeTurn(session, openCodeTurn('On what it held', '2'));
  assert.deepEqual({ status: restored.status, writes: modelWrites(harness.requests), warned: warnings(restored.outputs), next: [codes(next), ended(next)] },
    { status: 'completed', writes: [pair(SOL, 'default'), pair(TERRA, 'default')], warned: [[NOT_SENT, TERRA_NONE]], next: [[], 'completed'] });
});

// EP D2's exception: one warning per return of the model to OpenCode default. Peer: as above.
test('each return of the model to OpenCode default puts Terra back with default and warns in its receipt; the turns while it stays there '
  + 'neither write nor warn, and a choice between the two returns warns of nothing', async (t) => {
  const { harness, session } = await onSolThenDropped('intervals', {}, 3);
  t.after(harness.dispose);
  const steps = [await select(session, 'model', 'opencode-default'), await runOpenCodeTurn(session, openCodeTurn('At the default', '2')),
    await select(session, 'model', SOL), await select(session, 'model', 'opencode-default'), await runOpenCodeTurn(session, openCodeTurn('Again', '3'))];
  assert.deepEqual({ writes: modelWrites(harness.requests),
    steps: steps.map((step) => ('status' in step ? [step.status, warnings(step.outputs)] : [ended(step), warnings(step)])) }, {
    writes: [pair(SOL, 'default'), pair(TERRA, 'default'), pair(SOL, 'default'), pair(TERRA, 'default')],
    steps: [['completed', [[NOT_SENT, TERRA_NONE]]], ['completed', []], ['completed', []], ['completed', [[NOT_SENT, TERRA_NONE]]], ['completed', []]] });
});

test('a restore warns about its own omission even after the application\'s choice of the same pair already warned, and when OpenCode '
  + 'already holds the normalized pair', async (t) => {
  const harness = await createOpenCodeHarness({ sessions, events: [turns(1, 'again')], resolveVariants: true, modelChanges });
  t.after(harness.dispose);
  harness.armModelChange();
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' }]));
  const first = await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  const variant = await select(session, 'variant', 'opencode-default');
  const model = await select(session, 'model', 'opencode-default');
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: [codes(first), codes(variant.outputs), warnings(model.outputs)], ended: ended(first) },
    { writes: [pair(TERRA, 'default')], warned: [[NOT_SENT], [], [[NOT_SENT, TERRA_NONE]]], ended: 'completed' });
});

// Spec: "Notice payload and operation ownership", selection. Peer: injected model write refusal (401, as 2.2.5 encodes it).
test('a restore whose normalized model write OpenCode refuses fails as today, and its receipt still carries the omission once', async (t) => {
  const { harness, session } = await onSolThenDropped('refused', { rejectedModelWrites: [1], refusal: 401 });
  t.after(harness.dispose);
  const restored = await select(session, 'model', 'opencode-default');
  assert.deepEqual({ status: restored.status, code: restored.error?.code, writes: modelWrites(harness.requests), warned: warnings(restored.outputs) },
    { status: 'failed', code: 'opencode_transport_unauthorized', writes: [pair(SOL, 'default'), pair(TERRA, 'default')], warned: [[NOT_SENT, TERRA_NONE]] });
});
