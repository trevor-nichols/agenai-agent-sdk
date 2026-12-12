// ------------------------------------------------------------------------------------------------
//                variantReceipts.test.ts - A selection's omission warning never costs it its receipt (EP-20261205-001 D2, D14; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_WARNING_WITHHELD_MESSAGE } from '../src/node/constants.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { catalog, modelReads, modelWrites, nextModelRead, NOT_SENT, pair, select, SOL, TERRA, turns, warnings, withoutVariant } from './support/variantScene.js';

/** A display policy that refuses the provider's own diagnostic prose by throwing, as an application's may. */
const displayPolicy = (value: string) => {
  if (value.includes('does not offer')) throw new Error('This application shows no provider diagnostics.');
  return value;
};

// Spec: "Notice payload and operation ownership", selection; MS003 A3. Peer: source-derived resolution, recorded envelope.
test('with a display policy that throws on the warning, a committed model switch still completes, its warning in its fixed form', async (t) => {
  const harness = await createOpenCodeHarness({ events: [turns(1, 'throwing')], resolveVariants: true }, { options: { displayPolicy } });
  t.after(harness.dispose);
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' }]));
  await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  const switched = await select(session, 'model', SOL).catch((error: Error) => ({ status: `threw ${error.message}` }) as const);
  const model = (await catalog(session)).fields.find(({ key }) => key === 'model')?.currentValue;
  assert.deepEqual({ status: switched.status, warned: warnings('outputs' in switched ? switched.outputs : undefined), model, writes: modelWrites(harness.requests) },
    { status: 'completed', warned: [[NOT_SENT, OPENCODE_WARNING_WITHHELD_MESSAGE]], model: SOL, writes: [pair(TERRA, 'none'), pair(SOL, 'default')] });
});

// Spec: "Notice payload and operation ownership", ordinary turn. Peer: injected interrupt-held turn; source-derived resolution.
test('a turn whose reader takes only its start and leaves has told no one of the variant its entry left out: the next turn on the surviving '
  + 'session warns of it', async (t) => {
  const sessionID = OPENCODE_TEST_SESSION;
  const held = [{ gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_entry_left', item: { type: 'user' } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_entry_left' } } },
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }];
  // The driver's own instance: the runtime retires a session whose turn reader left, the provider's session goes on.
  const harness = await createOpenCodeHarness({ events: [held, turns(1, 'entry-next')], resolveVariants: true }, { native: true });
  t.after(harness.dispose);
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }, { key: 'variant', optionId: 'none' }]));
  const first: string[] = [];
  for await (const output of session.startTurn(openCodeTurn('First', '1')).outputs) {
    if (output.kind === 'event') first.push(output.event.type);
    break;
  }
  // The interrupted execution, which no reader took, ends the next turn's stream too: only its start and warnings are its own.
  const next = await runOpenCodeTurn(session, openCodeTurn('Next', '2'));
  assert.deepEqual({ first, writes: modelWrites(harness.requests), started: next[0]?.type, warned: warnings(next) },
    { first: ['turn.started'], writes: [pair(SOL, 'default')], started: 'turn.started',
      warned: [[NOT_SENT, 'openai/gpt-6.1-sol does not offer the variant none, so it was not sent.']] });
});

// Peer: injected starting record, model list change and model write refusal (401, as 2.2.5 encodes it).
test('with a display policy that throws on the warning, a refused restore keeps OpenCode\'s refusal as its error, the warning in its fixed form',
  async (t) => {
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: pair(TERRA, 'none') } };
  const harness = await createOpenCodeHarness({ sessions, events: [turns(1, 'refused')], modelChanges: [{ models: withoutVariant(TERRA, 'none') }],
    rejectedModelWrites: [1], refusal: 401 }, { options: { displayPolicy } });
  t.after(harness.dispose);
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }]));
  const before = modelReads(harness.requests);
  await runOpenCodeTurn(session, openCodeTurn('On Sol', '1'));
  await nextModelRead(harness.requests, before);
  harness.armModelChange();
  const restored = await select(session, 'model', 'opencode-default').catch((error: Error) => ({ status: `threw ${error.message}` }) as const);
  assert.deepEqual({ status: restored.status, code: 'error' in restored ? restored.error?.code : undefined,
    warned: warnings('outputs' in restored ? restored.outputs : undefined), writes: modelWrites(harness.requests) },
  { status: 'failed', code: 'opencode_transport_unauthorized', warned: [[NOT_SENT, OPENCODE_WARNING_WITHHELD_MESSAGE]],
    writes: [pair(SOL, 'default'), pair(TERRA, 'default')] });
});
