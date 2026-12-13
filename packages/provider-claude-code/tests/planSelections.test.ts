// ------------------------------------------------------------------------------------------------
//                planSelections.test.ts - A member's selection against a plan turn's mode, answered or refused (checklist 7)
// ------------------------------------------------------------------------------------------------
// The real Claude Agent SDK and a scripted `claude` peer, with Claude's answers held to place the member's
// selection before, during or after the plan setter. A selection Claude accepts is the member's mode: nothing
// writes back over it, however the turn ends. A selection Claude refuses changes nothing: the plan turn still
// ends its mode. The session's mode controller (src/node/session/modes.ts) is the one writer.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { accepted, inEffect, launched, modes, notRestored, outcome, refused, result, run, select, turns } from './support/planPeer.js';
import { drain, openRealPeer, until, userFramesIn } from './support/realPeer.js';
import { claudeCodeAppliedMode } from '../src/node/permissionModes.js';

// The member selects while Claude holds the plan setter unanswered; Claude then answers both, in order. Before an
// interrupt or a cancel, Claude answers only after the environment read that follows it: the third `mcp_status`, after the
// opening's and the turn's own configuration reads.
for (const [launch, selected, ending] of [['acceptEdits', 'plan', 'end'], ['acceptEdits', 'plan', 'interrupt'], ['bypassPermissions', 'plan', 'interrupt'],
  ['bypassPermissions', 'acceptEdits', 'cancel'], ['default', 'manual', 'cancel']] as const) {
  test(`a ${selected} selection made before Claude answers a plan setter, launched in ${launch}, then ${ending}: nothing is written over it`, { timeout: 30_000 }, async (t) => {
    const held = ending === 'end' ? [] : Array.from({ length: 3 }, () => ({ awaitControl: 'mcp_status' }));
    const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched(launch)] }, steps: [
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, ...held, { respond: 'set_permission_mode' },
      { respond: 'set_permission_mode' }, ...turns(ending === 'end' ? 2 : 1),
    ] }, {}, ending !== 'end');
    const opened = await session();
    t.after(() => opened.close({ reason: 'shutdown' }));
    const controller = new AbortController();
    const planning = drain(opened.startTurn({ turnId: parseAgentTurnId('turn-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }],
      signal: controller.signal } as never).outputs[Symbol.asyncIterator]()).catch(() => []);
    await until(async () => (await modes(traffic)).length === 1);
    const selecting = select(opened, selected);
    await until(async () => (await modes(traffic)).length === 2);
    if (ending === 'cancel') controller.abort(new Error('the application canceled the turn'));
    if (ending === 'interrupt' && opened.interruption.kind === 'supported') void opened.interruption.interruptTurn({ turnId: parseAgentTurnId('turn-plan') } as never);
    if (ending !== 'end' && opened.environment.kind !== 'unsupported') {
      await opened.environment.readEnvironment({ signal: new AbortController().signal, environmentId: 'session' } as never).catch(() => undefined);
    }
    assert.equal((await selecting).status, 'completed');
    await planning;
    assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
    assert.deepEqual(await modes(traffic), ['plan', claudeCodeAppliedMode(selected)], 'plan, then the member\'s selection as Claude applies it, and nothing after it');
    assert.equal((await inEffect(opened)).selected, selected);
  });
}

test('a selection Claude refuses during a plan turn changes nothing: the turn still ends its mode, and the next turn runs out of plan', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), refused(1), accepted(2)] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { awaitControl: 'interrupt' },
      { write: result('prompt-1', 1) }, ...turns(2).slice(2)] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planning = run(opened, 'turn-plan', 'plan');
  await until(async () => userFramesIn(await traffic()).length === 1);
  assert.equal((await select(opened, 'bypassPermissions')).status, 'failed', 'Claude refused it');
  if (opened.interruption.kind !== 'supported') return assert.fail('interruption is supported');
  await opened.interruption.interruptTurn({ turnId: parseAgentTurnId('turn-plan') } as never);
  const planned = await planning;
  assert.deepEqual(notRestored(planned), []);
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
  assert.deepEqual(await modes(traffic), ['plan', 'bypassPermissions', 'default'], 'the refused selection left the restore in place');
  assert.equal((await inEffect(opened)).shown, 'Claude Code default (default)');
});

test('a selection Claude refuses while a restore is unanswered changes nothing: the next plan turn still writes plan and ends it', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('acceptEdits')],
    // Claude answers in the order it read them, holding the first restore past the grace: the restore, the refused selection and the
    // second setter then follow in turn, and the last restore on arrival.
    set_permission_mode: [accepted(0), accepted(1), refused(2), accepted(3), accepted(4)] }, steps: [
    { respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' }, { write: result('prompt-1', 1) },
    ...Array.from({ length: 4 }, () => ({ awaitControl: 'set_permission_mode' })),
    ...Array.from({ length: 3 }, () => ({ respond: 'set_permission_mode' })),
    { awaitUser: 'prompt-2' }, { write: result('prompt-2', 2) },
  ] }, { limits: { interruptGraceMs: 300 } });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal(notRestored(await run(opened, 'turn-plan-1', 'plan')).length, 1, 'the restore is unanswered past the grace');
  const selecting = select(opened, 'bypassPermissions');
  await until(async () => (await modes(traffic)).includes('bypassPermissions'));
  const second = run(opened, 'turn-plan-2', 'plan');
  assert.equal((await selecting).status, 'failed');
  assert.equal(outcome(await second), 'completed');
  assert.deepEqual(await modes(traffic), ['plan', 'acceptEdits', 'bypassPermissions', 'plan', 'acceptEdits']);
  assert.equal((await inEffect(opened)).shown, 'Claude Code default (acceptEdits)');
});
