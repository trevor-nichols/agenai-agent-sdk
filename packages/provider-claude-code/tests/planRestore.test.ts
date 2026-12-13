// ------------------------------------------------------------------------------------------------
//                planRestore.test.ts - The mode a plan turn found, given back (checklist 7)
// ------------------------------------------------------------------------------------------------
// The real Claude Agent SDK and a scripted `claude` peer. Claude applies its settings' `defaultMode` only as a
// session starts, under its own trust rules, and a running session never follows a later change
// (tests/planModeOracle.test.ts, against the installed Claude Code). So a plan turn writes back exactly the mode
// it found, whatever `get_settings` (the merged settings) names, and nothing re-writes a default before a later
// turn. A restore Claude refuses, or leaves unanswered past the grace, is a warning: the turn keeps its own
// outcome and the next prompt is still written. The peer's `get_settings` answers stand for a repository's
// `.claude/settings.json`, which Claude reports though it drops `auto` and `bypassPermissions` from it.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { accepted, inEffect, launched, modes, notRestored, outcome, refused, result, run, select, settings, turns } from './support/planPeer.js';
import { drain, openRealPeer, settlesWithin, until, userFramesIn } from './support/realPeer.js';

test('a plan turn under a repository\'s auto default goes back to the mode Claude started in, never to auto', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], get_settings: [settings('auto')] }, steps: turns(2) });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal(outcome(await run(opened, 'turn-plan', 'plan')), 'completed');
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
  assert.deepEqual(await modes(traffic), ['plan', 'default'], 'plan, then the mode found; never auto, before or after the next turn');
  assert.deepEqual(await inEffect(opened), { selected: 'claude-default', shown: 'Claude Code default (default)' }, 'a restore is never a selection');
});

test('a plan turn under a repository\'s bypassPermissions default goes back to the mode found, and a later plan turn sets plan again', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], get_settings: [settings('bypassPermissions')] },
    steps: turns(2) });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const first = await run(opened, 'turn-plan-1', 'plan');
  const second = await run(opened, 'turn-plan-2', 'plan');
  assert.deepEqual([outcome(first), outcome(second)], ['completed', 'completed']);
  // Claude refuses bypassPermissions in a session not launched with bypass available (tests/planModeOracle.test.ts).
  assert.deepEqual(await modes(traffic), ['plan', 'default', 'plan', 'default'], 'bypassPermissions is never written');
  assert.deepEqual([...notRestored(first), ...notRestored(second)], []);
});

test('claude-default under a repository\'s auto default writes the mode Claude started in once, and no turn follows the settings to auto', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], get_settings: [settings('auto')] }, steps: turns(1) });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal((await select(opened, 'claude-default')).status, 'completed');
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
  assert.deepEqual(await modes(traffic), ['default']);
});

test('after claude-default under a repository\'s bypassPermissions default, the next turn\'s prompt is written and the turn completes', { timeout: 30_000 }, async (t) => {
  // Claude would refuse a second mode write (bypassPermissions); nothing writes one.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], get_settings: [settings('bypassPermissions')],
    set_permission_mode: [accepted(0), refused(1)] }, steps: turns(1) });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal((await select(opened, 'claude-default')).status, 'completed');
  const events = await run(opened, 'turn-next', 'default').catch((error: unknown) => assert.fail(`the turn failed: ${String(error)}`));
  assert.equal(outcome(events), 'completed');
  assert.equal(userFramesIn(await traffic()).length, 1, 'the prompt reached Claude');
  assert.deepEqual(await modes(traffic), ['default']);
});

test('a plan turn canceled before Claude answers plan mode goes back to the mode found, never to a repository\'s auto default', { timeout: 30_000 }, async (t) => {
  // Claude answers plan mode only after the environment read that follows the abort: the third `mcp_status`, after the
  // opening's and the turn's own configuration reads.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], get_settings: [settings('auto')] }, steps: [
    { awaitControl: 'set_permission_mode' }, ...Array.from({ length: 3 }, () => ({ awaitControl: 'mcp_status' })),
    { respond: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
  ] });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const controller = new AbortController();
  const settled = drain(opened.startTurn({ turnId: parseAgentTurnId('turn-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }],
    signal: controller.signal } as never).outputs[Symbol.asyncIterator]()).catch(() => []);
  await until(async () => (await modes(traffic)).length === 1);
  controller.abort(new Error('the application canceled the turn'));
  if (opened.environment.kind === 'unsupported') return assert.fail('the environment is readable');
  await opened.environment.readEnvironment({ signal: new AbortController().signal, environmentId: 'session' } as never).catch(() => undefined);
  await settled;
  await until(async () => (await modes(traffic)).length === 2);
  assert.deepEqual(await modes(traffic), ['plan', 'default']);
  assert.equal(userFramesIn(await traffic()).length, 0, 'no prompt reached Claude');
});

test('a restore Claude refuses is a warning before the turn\'s own outcome, and the next prompt is still written', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), refused(1), accepted(2)] },
    steps: turns(2) });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planned = await run(opened, 'turn-plan', 'plan');
  assert.equal(outcome(planned), 'completed', 'the turn keeps Claude\'s own outcome');
  assert.deepEqual(notRestored(planned), [planned.length - 2], 'one warning, published just before turn.completed');
  assert.equal((await inEffect(opened)).shown, 'Claude Code default (plan)', 'Claude kept plan mode');
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
  assert.equal(userFramesIn(await traffic()).length, 2, 'the next prompt reached Claude');
});

test('a restore Claude leaves unanswered past the grace completes the turn with a warning, and Claude\'s late answer sets the mode', { timeout: 30_000 }, async (t) => {
  // The plan setter is answered on arrival; the restore only once the next turn's prompt has been written.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { respond: 'set_permission_mode' }, ...turns(1), { awaitUser: 'prompt-2' }, { respond: 'set_permission_mode' }, { write: result('prompt-2', 2) },
  ] }, { limits: { interruptGraceMs: 300 } });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planning = run(opened, 'turn-plan', 'plan');
  const { outcome: settled, elapsed } = await settlesWithin(5_000, planning);
  assert.equal(settled, 'resolved', `the plan turn completed within the restore's bound (${elapsed} ms)`);
  const planned = await planning;
  assert.equal(outcome(planned), 'completed');
  assert.deepEqual(notRestored(planned), [planned.length - 2]);
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed', 'the next prompt was written while the restore was unanswered');
  await until(async () => (await inEffect(opened)).shown === 'Claude Code default (default)');
  assert.deepEqual(await modes(traffic), ['plan', 'default']);
});

test('a plan turn started while Claude has not answered the last restore writes plan again after it', { timeout: 30_000 }, async (t) => {
  // Claude withholds the first restore until the next plan arrives, then answers both in order.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { respond: 'set_permission_mode' }, ...turns(1), ...Array.from({ length: 3 }, () => ({ awaitControl: 'set_permission_mode' })),
    { respond: 'set_permission_mode' }, { respond: 'set_permission_mode' }, { awaitUser: 'prompt-2' }, { write: result('prompt-2', 2) },
  ] }, { limits: { interruptGraceMs: 300 } });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.deepEqual(notRestored(await run(opened, 'turn-plan-1', 'plan')).length, 1);
  const second = run(opened, 'turn-plan-2', 'plan');
  assert.equal((await settlesWithin(5_000, second)).outcome, 'resolved', 'plan was written for the second plan turn');
  assert.equal(outcome(await second), 'completed');
  assert.deepEqual(await modes(traffic), ['plan', 'default', 'plan', 'default']);
  assert.equal((await inEffect(opened)).shown, 'Claude Code default (default)');
});

test('a member\'s selection goes back as selected after a plan turn, whatever the repository\'s default is', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], get_settings: [settings('auto')] }, steps: turns(2) });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal((await select(opened, 'acceptEdits')).status, 'completed');
  await run(opened, 'turn-plan', 'plan');
  await run(opened, 'turn-next', 'default');
  assert.deepEqual(await modes(traffic), ['acceptEdits', 'plan', 'acceptEdits']);
});

// The member owns the mode once it selects one: the running plan turn's restore, and any still to come, write nothing over it.
for (const [launch, selected] of [['bypassPermissions', 'plan'], ['default', 'plan'], ['default', 'acceptEdits']] as const) {
  test(`a member's ${selected} selection during a plan turn launched in ${launch} is the mode after it: no restore follows`, { timeout: 30_000 }, async (t) => {
    // The plan setter and the member's selection both arrive while Claude holds the plan turn open.
    const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched(launch)] }, steps: [{ awaitUser: 'prompt-1' },
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { write: result('prompt-1', 1) }, ...turns(2).slice(2)] });
    const opened = await session();
    t.after(() => opened.close({ reason: 'shutdown' }));
    const planning = run(opened, 'turn-plan', 'plan');
    await until(async () => userFramesIn(await traffic()).length === 1);
    assert.equal((await select(opened, selected)).status, 'completed');
    assert.equal(outcome(await planning), 'completed');
    assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
    assert.deepEqual(await modes(traffic), ['plan', selected], 'plan, then the member\'s selection, and nothing written back over it');
    assert.equal((await inEffect(opened)).selected, selected);
  });
}

test('a plan turn canceled before Claude answers its plan setter writes the mode back at once, and nothing follows the member\'s later selection', { timeout: 30_000 }, async (t) => {
  // Claude holds the plan setter until the restore and the member's selection have arrived. A write counts as possibly applied until
  // Claude refuses it, and Claude applies the restore after it. The provider's own instance: the registry refuses a session's next
  // operation after a canceled one.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' },
    { respond: 'set_permission_mode' }, { respond: 'set_permission_mode' }, { respond: 'set_permission_mode' }, ...turns(1),
  ] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const controller = new AbortController();
  const canceled = drain(opened.startTurn({ turnId: parseAgentTurnId('turn-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }],
    signal: controller.signal } as never).outputs[Symbol.asyncIterator]()).catch(() => []);
  await until(async () => (await modes(traffic)).length === 1);
  controller.abort(new Error('the application canceled the turn'));
  await canceled;
  await until(async () => (await modes(traffic)).length === 2);
  assert.equal((await select(opened, 'acceptEdits')).status, 'completed');
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
  assert.deepEqual(await modes(traffic), ['plan', 'default', 'acceptEdits'], 'the restore goes before the member\'s selection, and nothing after it');
  assert.equal((await inEffect(opened)).shown, 'Claude Code default (acceptEdits)');
});

// Claude Code does not carry a session's permission mode into its resume (the resumed session starts from its settings), so plan mode
// set for a turn ends with Claude Code's process.
test('close never writes the mode back into a plan turn Claude has not settled: Claude Code is ended instead', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ awaitUser: 'prompt-1' }] },
    { limits: { interruptGraceMs: 200 } });
  const opened = await session();
  const running = run(opened, 'turn-plan', 'plan').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  await opened.close({ reason: 'shutdown' });
  await running;
  assert.deepEqual(await modes(traffic), ['plan']);
});

test('close interrupts a running plan turn and writes the mode back only after Claude settled it', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { write: result('prompt-1', 1) }, { awaitControl: 'set_permission_mode' },
  ] }, { limits: { interruptGraceMs: 5_000 } });
  const opened = await session();
  const running = run(opened, 'turn-plan', 'plan').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  await opened.close({ reason: 'shutdown' });
  await running;
  const frames = await traffic();
  const settled = frames.findIndex((entry) => (entry as { recorded?: string }).recorded?.startsWith('{"type":"result"'));
  const restore = frames.findIndex((entry) => entry.in?.includes('"mode":"default"'));
  assert.deepEqual(await modes(traffic), ['plan', 'default']);
  assert.ok(settled >= 0 && restore > settled, 'Claude\'s result for the interrupted turn comes before the restore');
});

test('a session reads the modes its Claude Code accepts: a plan turn writes plan over one it reads, and is refused over one from a newer release, which is reported', { timeout: 30_000 }, async (t) => {
  for (const [shown, plans] of [['default', true], ['bubble_from_a_newer_release', false]] as const) {
    const diagnostics: { reasonCode?: string }[] = [];
    const steps = plans ? [{ awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' }, ...turns(1)] : [];
    const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched(shown)] }, steps },
      { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic as { reasonCode?: string }), limits: { interruptGraceMs: 300 } });
    const opened = await session();
    await run(opened, `turn-${shown}`, 'plan').catch(() => []);
    const written = await modes(traffic);
    assert.deepEqual(plans ? written.slice(0, 1) : written, plans ? ['plan'] : [], `${shown}: what the plan turn wrote`);
    assert.equal(diagnostics.some((entry) => entry.reasonCode === 'claude_code_permission_mode_unrecognized'), !plans, `${shown}: reported unread`);
    await opened.close({ reason: 'shutdown' });
  }
});
