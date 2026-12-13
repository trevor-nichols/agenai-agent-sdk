// ------------------------------------------------------------------------------------------------
//                variantPlanRestore.test.ts - A plan turn's end puts the model back with its variant left out where unlisted (EP-20261205-001 D1, D2; MS003)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSelectedConfiguration, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { codes, ended, modelReads, modelWrites, nextModelRead, NOT_SENT, pair, SOL, TERRA, turns, warnings, withoutVariant } from './support/variantScene.js';

const modelChanges = [{ models: withoutVariant(TERRA, 'none') }];
const SESSION_PATH = `/api/session/${OPENCODE_TEST_SESSION}`;
const TERRA_NONE = 'openai/gpt-6.1-terra does not offer the variant none, so it was not sent.';

// Spec row: plan end (the choice ledger). Peer: injected model list change at plan end's read; source-derived resolution.
test('a plan turn\'s end re-asserting the application\'s Terra with none, which OpenCode\'s list no longer offers, writes Terra with '
  + 'default and warns once; the turn after neither writes nor warns, and runs', async (t) => {
  const harness = await createOpenCodeHarness({ events: [turns(3, 'plan-choice')], resolveVariants: true, modelChanges });
  t.after(harness.dispose);
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' }]));
  const before = modelReads(harness.requests);
  const first = await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await nextModelRead(harness.requests, before);
  harness.armModelChange();
  const plan = await runOpenCodeTurn(session, openCodeTurn('Plan it', '2', 'plan'));
  const after = await runOpenCodeTurn(session, openCodeTurn('Build it', '3'));
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: [codes(first), warnings(plan), codes(after)], ended: [ended(first), ended(plan), ended(after)] },
    { writes: [pair(TERRA, 'none'), pair(TERRA, 'default')], warned: [[], [[NOT_SENT, TERRA_NONE]], []], ended: ['completed', 'completed', 'completed'] });
});

// Spec: "Notice payload and operation ownership", plan end. Peer: injected interrupt-held plan turn and model list change.
test('a plan turn whose reader leaves after OpenCode admitted it puts Terra back with default in its cleanup, which tells no one; the next '
  + 'turn on the surviving session warns of the omission', async (t) => {
  const sessionID = OPENCODE_TEST_SESSION;
  const held = [{ gate: 'prompt', event: { type: 'session.inbox.enqueued', data: { sessionID, inboxID: 'msg_plan_left', item: { type: 'user' } } } },
    { event: { type: 'session.execution.started', data: { sessionID } } },
    { event: { type: 'session.inbox.delivered', data: { sessionID, inboxID: 'msg_plan_left' } } },
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }];
  // The driver's own instance: the runtime retires a session whose turn reader left, the provider's session goes on.
  const harness = await createOpenCodeHarness({ events: [turns(1, 'left-first'), held, turns(1, 'left-next')], resolveVariants: true, modelChanges },
    { native: true });
  t.after(harness.dispose);
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' }]));
  const before = modelReads(harness.requests);
  await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await nextModelRead(harness.requests, before);
  harness.armModelChange();
  for await (const output of session.startTurn(openCodeTurn('Plan it', '2', 'plan')).outputs) {
    if (output.kind === 'event' && output.event.type === 'turn.started') break;
  }
  // The plan execution's interruption, which no reader took, ends this turn's stream too: only its start and warnings are its own.
  const next = await runOpenCodeTurn(session, openCodeTurn('Build it', '3'));
  assert.deepEqual({ writes: modelWrites(harness.requests), started: next[0]?.type, warned: warnings(next) },
    { writes: [pair(TERRA, 'none'), pair(TERRA, 'default')], started: 'turn.started', warned: [[NOT_SENT, TERRA_NONE]] });
});

// Spec: "Notice payload and operation ownership", plan end. Peer: injected model list change; the read-back held by the client.
test('a plan turn whose reader withdraws a pending read while plan end\'s read-back is held receives nothing more; the warning plan end '
  + 'then produced, which no reader took, comes with the next turn on the surviving session', async (t) => {
  const [entered, release] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let [armed, wrote] = [false, false];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (armed && init?.method === 'POST' && path === `${SESSION_PATH}/model`) wrote = true;
    else if (wrote && (init?.method ?? 'GET') === 'GET' && path === SESSION_PATH) {
      [armed, wrote] = [false, false];
      entered.resolve();
      await release.promise;
    }
    return globalThis.fetch(url, init);
  };
  // The driver's own instance: the runtime retires a session whose turn reader left, the provider's session goes on.
  const harness = await createOpenCodeHarness({ events: [turns(3, 'pending')], resolveVariants: true, modelChanges }, { native: true, options: { fetch } });
  t.after(async () => { release.resolve(); await harness.dispose(); });
  const session = await harness.createSession(openCodeSelectedConfiguration([{ key: 'model', optionId: TERRA }, { key: 'variant', optionId: 'none' }]));
  const before = modelReads(harness.requests);
  await runOpenCodeTurn(session, openCodeTurn('On Terra', '1'));
  await nextModelRead(harness.requests, before);
  harness.armModelChange();
  armed = true;
  const reader = session.startTurn(openCodeTurn('Plan it', '2', 'plan')).outputs[Symbol.asyncIterator]();
  const received: string[] = [];
  for (;;) {
    const step = reader.next();
    if (await Promise.race([step.then(() => false), entered.promise.then(() => true)])) break;
    const { done, value } = await step;
    if (done) break;
    if (value.kind === 'event') received.push(value.event.type);
  }
  const withdrawn = await reader.return!();
  release.resolve();
  const next = await runOpenCodeTurn(session, openCodeTurn('Build it', '3'));
  assert.deepEqual({ received: received.filter((type) => type === 'runtime.warning'), withdrawn: withdrawn.done, writes: modelWrites(harness.requests),
    warned: warnings(next), ended: ended(next) }, { received: [], withdrawn: true, writes: [pair(TERRA, 'none'), pair(TERRA, 'default')],
    warned: [[NOT_SENT, TERRA_NONE]], ended: 'completed' });
});

/**
 * Resumed on Terra with none and Sol chosen: the plan turn's settings write the plan agent and Sol, and OpenCode's report after
 * them shows another agent (injected), so the turn fails before its prompt with Sol the provider's and no choice accepted.
 * Its end then puts back the pair the session held (the specification's note 5).
 */
async function failedPlanEntry(label: string, extra: Readonly<Record<string, unknown>> = {}) {
  let rewrite = false;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const answer = await globalThis.fetch(url, init);
    if (init?.method === 'POST' && path === `${SESSION_PATH}/model`) rewrite = true;
    if (!rewrite || (init?.method ?? 'GET') !== 'GET' || path !== SESSION_PATH) return answer;
    rewrite = false;
    const record = await answer.json() as { data: Record<string, unknown> };
    return new Response(JSON.stringify({ data: { ...record.data, agent: 'build' } }), { status: answer.status, headers: { 'content-type': 'application/json' } });
  };
  const sessions = { [OPENCODE_TEST_SESSION]: { id: OPENCODE_TEST_SESSION, agent: 'build', model: pair(TERRA, 'none') } };
  const harness = await createOpenCodeHarness({ sessions, events: [turns(1, label)], resolveVariants: true, modelChanges, ...extra }, { options: { fetch } });
  const session = await harness.resumeSession(openCodeSelectedConfiguration([{ key: 'model', optionId: SOL }]));
  harness.armModelChange();
  return { harness, plan: await runOpenCodeTurn(session, openCodeTurn('Plan it', '1', 'plan')) };
}

// Spec row: plan end (a found pair). Peer: injected starting record, read-back and model list change.
test('a plan turn\'s end putting back a found pair whose variant OpenCode no longer lists writes its model with default, restores and warns '
  + 'once; no plan-mode or default-not-restored warning', async (t) => {
  const { harness, plan } = await failedPlanEntry('plan-found');
  t.after(harness.dispose);
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: warnings(plan), ended: ended(plan) }, {
    writes: [pair(SOL, 'default'), pair(TERRA, 'default')], warned: [[NOT_SENT, TERRA_NONE]], ended: 'failed opencode_configuration_not_applied' });
});

test('a plan turn\'s end whose normalized model write OpenCode refuses warns that plan mode was not left, and of the omission once', async (t) => {
  const { harness, plan } = await failedPlanEntry('plan-refused', { rejectedModelWrites: [1] });
  t.after(harness.dispose);
  assert.deepEqual({ writes: modelWrites(harness.requests), warned: codes(plan).toSorted() },
    { writes: [pair(SOL, 'default'), pair(TERRA, 'default')], warned: ['opencode_plan_mode_not_restored', NOT_SENT] });
});
