// ------------------------------------------------------------------------------------------------
//                planAliases.test.ts - Every form of a mode or model value Claude accepts, through the real SDK (checklist 7)
// ------------------------------------------------------------------------------------------------
// The scripted peer lists `manual` in `--help` in place of `default`, as 2.1.328 does, answers each write,
// and reports each change of its mode in a status frame, nothing for a write that changes nothing.

import assert from 'node:assert/strict';
import test from 'node:test';

import { inEffect, launched, modes, notRestored, outcome, result, run, select } from './support/planPeer.js';
import { INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until } from './support/realPeer.js';

const status = (mode: string, index: number) => ({ type: 'system', subtype: 'status', status: null, permissionMode: mode, session_id: PEER_SESSION,
  uuid: peerUuid(30_000 + index) });
const write = (mode: string, index: number, changes: boolean) => [{ awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
  ...(changes ? [{ write: status(mode, index) }] : [])];

for (const launch of ['default', 'acceptEdits'] as const) {
  test(`after the member selects manual (launched in ${launch}), a plan turn still ends plan mode and the next turn starts in default`, { timeout: 30_000 }, async (t) => {
    const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched(launch)] }, steps: [
      ...write('default', 1, launch !== 'default'), ...write('plan', 2, true), { awaitUser: 'prompt-1' }, { write: result('prompt-1', 1) },
      ...write('default', 3, true), { awaitUser: 'prompt-2' }, { write: result('prompt-2', 2) },
    ] });
    const opened = await session();
    t.after(() => opened.close({ reason: 'shutdown' }));
    assert.equal((await select(opened, 'manual')).status, 'completed');
    const planned = await run(opened, 'turn-plan', 'plan');
    assert.equal(outcome(planned), 'completed');
    assert.deepEqual(notRestored(planned), []);
    await until(async () => (await modes(traffic)).length === 3, 5_000);
    assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
    assert.deepEqual(await modes(traffic), ['default', 'plan', 'default'], 'manual is written as the default Claude applies, and plan mode ends');
    assert.deepEqual(await inEffect(opened), { selected: 'manual', shown: 'Claude Code default (default)' });
  });
}

test('the mode Claude reports, default, reads back as its one option, manual: the catalog offers each mode once', { timeout: 30_000 }, async (t) => {
  const { session } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  if (opened.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const field = (await opened.configuration.listConfiguration()).fields.find((entry) => entry.key === 'permission_mode');
  if (field?.fieldKind !== 'single_select') return assert.fail('the permission mode is a single select');
  assert.deepEqual(field.options.map((option) => option.optionId).sort(), ['acceptEdits', 'auto', 'bypassPermissions', 'claude-default', 'dontAsk', 'manual', 'plan']);
});

test('the model Claude reports it runs, a model id a row resolves to, decides what the catalog offers for it', { timeout: 30_000 }, async (t) => {
  const models = [
    { value: 'default', resolvedModel: 'claude-sonnet-5', displayName: 'Default', description: 'Sonnet', supportsAutoMode: true, supportedEffortLevels: ['low', 'high'] },
    { value: 'opus', resolvedModel: 'claude-opus-5', displayName: 'Opus', description: 'Opus', supportsAutoMode: false, supportedEffortLevels: ['low', 'high', 'max'] },
  ];
  const initialize = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models } } };
  const init = { type: 'system', subtype: 'init', model: 'claude-opus-5', permissionMode: 'default', session_id: PEER_SESSION, uuid: peerUuid(31_000) };
  const { session } = await openRealPeer(t, { responses: { initialize: [initialize] }, steps: [
    { awaitUser: 'prompt-1' }, { write: init }, { write: result('prompt-1', 1) },
  ] });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal(outcome(await run(opened, 'turn-1', 'default')), 'completed');
  if (opened.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const fields = (await opened.configuration.listConfiguration()).fields;
  const ids = (key: string) => (fields.find((entry) => entry.key === key) as unknown as { options: { optionId: string }[] }).options.map((option) => option.optionId).sort();
  assert.deepEqual(ids('effort'), ['claude-default', 'high', 'low', 'max'], 'the levels of the row the running model resolves to');
  assert.equal(ids('permission_mode').includes('auto'), false, 'auto is offered only where the running model supports it');
});

test('a plan turn never starts when Claude did not report the mode it is in: there would be no mode to write back', { timeout: 30_000 }, async (t) => {
  const { current_permission_mode: _found, ...unreported } = INITIALIZE.response.response;
  const initialize = { ...INITIALIZE, response: { ...INITIALIZE.response, response: unreported } };
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [initialize] }, steps: [] });
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  await assert.rejects(run(opened, 'turn-plan', 'plan'), (error: { reasonCode?: string }) => error.reasonCode === 'claude_code_plan_mode_not_applied');
  assert.deepEqual(await modes(traffic), [], 'nothing is written');
});
