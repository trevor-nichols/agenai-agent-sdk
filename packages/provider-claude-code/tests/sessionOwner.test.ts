// ------------------------------------------------------------------------------------------------
//                sessionOwner.test.ts - One owner for a Claude Code session's acquisitions, writes and close (checklist 7)
// ------------------------------------------------------------------------------------------------
// The lifecycle census's defects, each its shortest schedule against the real SDK and a scripted Claude
// Code (or the scripted SDK where a recorded prompt is needed): a write is authorized in the step that
// makes it, settled by the mode Claude reports, and owned by close, which has one deadline; an opening
// is owned by the instance until it hands the session out.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { AgentCleanupOutcome } from '@agen-ai/agent-runtime';

import { approve, openDriverInstance, openTestSession } from './support/harness.js';
import { accepted, inEffect, launched, modes, notRestored, outcome, refused, result, run, select, turns } from './support/planPeer.js';
import { drain, INITIALIZE, notice, openRealPeer, PEER_SESSION, peerUuid, settlesWithin, until, userFramesIn } from './support/realPeer.js';

const status = (mode: string, index: number) => ({ type: 'system', subtype: 'status', status: null, permissionMode: mode, session_id: PEER_SESSION,
  uuid: peerUuid(31_000 + index) });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The model field's first offered model, selected when the returned function is called. */
async function modelOption(opened: Awaited<ReturnType<Awaited<ReturnType<typeof openRealPeer>>['session']>>) {
  if (opened.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const configuration = opened.configuration;
  const catalog = await configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'model')!;
  const option = field.fieldKind === 'single_select' ? field.options.find((entry) => entry.optionId !== 'claude-default') : undefined;
  if (!option) return assert.fail('the scripted model is offered');
  return () => Promise.resolve(configuration.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: catalog.revision,
    expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: option.optionId } } } as never));
}
const selectModel = async (opened: Parameters<typeof modelOption>[0]) => (await modelOption(opened))();

test('a plan approval answered once close began never reaches Claude with a mode: its callback is refused', { timeout: 30_000 }, async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const { sdk, instance, directory } = await openDriverInstance(t, ['plan-mode'], { limits: { interruptGraceMs: 300 } },
    { holdReads: (action) => (action === 'interrupt' ? held : undefined) });
  const { session } = await openTestSession(instance as never, directory);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Plan it.' }] } as never);
  let closing: Promise<AgentCleanupOutcome | void> | undefined;
  for await (const output of execution.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    const request = output.event.payload.request;
    if (request.requestKind !== 'approval') continue;
    if (request.subject.kind !== 'plan') {
      await execution.resolveRequest({ resolution: approve('allow-once')(request)! });
      continue;
    }
    // Close begins and waits on the turn's interrupt, which Claude holds; the member answers the plan's manual-approval row meanwhile.
    closing = Promise.resolve(session.close({ reason: 'shutdown' }));
    await execution.resolveRequest({ resolution: approve('yes-default-keep-context')(request)! }).catch(() => undefined);
  }
  await closing;
  release();
  const replies = sdk.received.permissionReplies as { updatedPermissions?: { type?: string }[] }[];
  assert.deepEqual(replies.filter((reply) => reply.updatedPermissions?.some((update) => update.type === 'setMode')), []);
});

test('a plan turn\'s restore revoked at the grace never goes out later, into a turn that is not its own', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), refused(1)] },
    steps: [
      { respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' },
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { write: result('prompt-1', 1) },
      { awaitUser: 'prompt-2' }, { respond: 'set_permission_mode' }, { write: result('prompt-2', 2) },
    ] }, { limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planning = run(opened, 'turn-plan', 'plan');
  await until(async () => userFramesIn(await traffic()).length === 1);
  const selecting = select(opened, 'acceptEdits');
  assert.equal(notRestored(await planning).length, 1, 'the restore waited on the selection past the grace');
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
  assert.equal((await selecting).status, 'failed', 'Claude refused the selection during the next turn');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await modes(traffic), ['plan', 'acceptEdits'], 'no return to the mode found after the grace');
});

test('close settles a selection Claude never answers, even on the query\'s close: the member is told it was not applied', { timeout: 30_000 }, async (t) => {
  const { instance, directory } = await openDriverInstance(t, ['native-turn'], { limits: { interruptGraceMs: 300 } },
    { holdReads: (action) => (action === 'setPermissionMode' ? new Promise<void>(() => undefined) : undefined) });
  const { session } = await openTestSession(instance as never, directory);
  if (session.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
  const selecting = Promise.resolve(session.configuration.applyConfigurationSelection({ selection: { key: field.key,
    expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } } } as never));
  await new Promise((resolve) => setImmediate(resolve));
  await session.close({ reason: 'shutdown' });
  assert.equal((await settlesWithin(50, selecting)).outcome, 'resolved', 'close settles every write it owns');
  assert.equal((await selecting).status, 'accepted');
});

test('an opening waiting on its selected mode ends with the instance\'s dispose, and its Claude Code with it', { timeout: 30_000 }, async (t) => {
  const { instance, traffic, pids, directory } = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitControl: 'never_sent' }, { respond: 'set_permission_mode' }] }, { limits: { interruptGraceMs: 300 } }, true);
  const catalog = await instance.configuration!.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
  const opening = Promise.resolve(instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-opening-mode'), workingDirectory: directory,
    onBindingCreated: () => undefined, configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-opening-mode-1'),
      catalogRevision: catalog.revision, selections: [{ key: 'permission_mode', fieldRevision: field.revision,
        value: { fieldKind: 'single_select', optionId: 'acceptEdits' } }] } } as never));
  const settled = opening.then(() => 'opened', () => 'rejected');
  await until(async () => (await modes(traffic)).length === 1);
  const [pid] = await pids();
  await instance.dispose();
  assert.equal((await settlesWithin(20, settled)).outcome, 'resolved', 'dispose joins the opening');
  assert.equal(await settled, 'rejected');
  assert.equal(alive(pid!), false, 'the opening\'s Claude Code ended with it');
});

test('a plan turn whose plan mode the member ends while its prompt waits on the configuration read never sends that prompt', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { respond: 'get_settings' }, { respond: 'set_permission_mode' },
    { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
    { respond: 'get_settings' },
  ] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planning = run(opened, 'turn-plan', 'plan');
  await until(async () => (await inEffect(opened)).shown === 'Claude Code default (plan)');
  assert.equal((await select(opened, 'manual')).status, 'completed');
  const planned = await planning;
  assert.equal(outcome(planned), 'failed');
  assert.deepEqual(userFramesIn(await traffic()), [], 'no prompt reaches Claude outside plan mode');
});

test('a turn aborted in its execution-start callback ends, and the session takes the next turn', { timeout: 30_000 }, async (t) => {
  const { session } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: turns(1) }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const controller = new AbortController();
  await drain(opened.startTurn({ turnId: parseAgentTurnId('turn-aborted'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }],
    signal: controller.signal, onProviderExecutionStarted: () => controller.abort(new Error('canceled in the callback')) } as never)
    .outputs[Symbol.asyncIterator]()).catch(() => []);
  assert.equal(outcome(await run(opened, 'turn-next', 'default')), 'completed');
});

test('a second turn started while a plan turn is entering is refused at once, and writes nothing', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitControl: 'set_permission_mode' }, { pause: 300 }, { respond: 'set_permission_mode' }, ...turns(1),
  ] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planning = run(opened, 'turn-plan', 'plan');
  await until(async () => (await modes(traffic)).length === 1);
  const second = await run(opened, 'turn-second', 'default').then(() => 'ran', () => 'refused');
  assert.equal(second, 'refused');
  assert.equal(outcome(await planning), 'completed');
  assert.equal(userFramesIn(await traffic()).length, 1, 'only the plan turn\'s prompt');
});

test('a setter\'s late acknowledgement never overwrites a change Claude reported after it', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitControl: 'set_permission_mode' }, { write: status('acceptEdits', 1) }, { write: status('plan', 2) }, { pause: 100 },
    { respond: 'set_permission_mode' },
  ] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  assert.equal((await select(opened, 'acceptEdits')).status, 'completed', 'Claude applied it');
  // The read-back may settle the selection first. Sample the catalog again after the actual reply.
  await until(async () => (await traffic()).some((entry) => entry.out === 'response:set_permission_mode:0'));
  assert.equal((await inEffect(opened)).shown, 'Claude Code default (plan)', 'the mode Claude reported last');
});

test('a plan turn running as the instance is disposed has its mode written back by disposal before Claude Code is stopped', { timeout: 30_000 }, async (t) => {
  const { instance, session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' }, { pause: 300 }, { write: result('prompt-1', 1) },
  ] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const planning = run(opened, 'turn-plan', 'plan');
  await until(async () => userFramesIn(await traffic()).length === 1);
  await instance.dispose();
  await planning;
  assert.deepEqual(await modes(traffic), ['plan', 'default'], 'disposal sent the session\'s restore before stopping Claude Code');
});

test('a canceled opening ends its Claude Code even when the SDK\'s startup never settles', { timeout: 30_000 }, async (t) => {
  const real = await import('@anthropic-ai/claude-agent-sdk') as unknown as Record<string, unknown> & { startup: (input: unknown) => Promise<unknown> };
  const sdk = { ...real, startup: (input: unknown) => {
    void real.startup(input).catch(() => undefined);
    return new Promise(() => undefined);
  } };
  const { instance, pids, directory } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [] },
    { sdk: async () => sdk as never, limits: { interruptGraceMs: 300 } }, true);
  const controller = new AbortController();
  const opening = Promise.resolve(instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-startup-held'), workingDirectory: directory,
    onBindingCreated: () => undefined, signal: controller.signal, configuration: { kind: 'selected',
      revision: parseAgentConfigurationRevisionId('claude-startup-held-1'), catalogRevision: 1, selections: [] } } as never));
  const settled = opening.then(() => 'opened', () => 'rejected');
  await until(async () => (await pids()).length === 1);
  const [pid] = await pids();
  controller.abort(new Error('the application canceled the opening'));
  assert.deepEqual((await settlesWithin(5_000, settled)).outcome, 'resolved', 'the opening settles without the startup');
  assert.equal(await settled, 'rejected');
  await until(() => !alive(pid!), 5_000);
});

test('close ends within its one deadline while Claude keeps writing frames, and Claude Code with it', { timeout: 60_000 }, async (t) => {
  const { session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { stream: notice(1), ms: 8_000 },
  ] }, { limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  const turn = run(opened, 'turn-1', 'default').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const [pid] = await pids();
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  const elapsed = Date.now() - started;
  await turn;
  assert.ok(elapsed < 2_500, `close took ${elapsed} ms against a 300 ms deadline`);
  await until(() => !alive(pid!), 10_000);
});

test('close hands Claude Code back by its deadline while Claude keeps the pipe full, so Claude Code ends long before it stops writing', { timeout: 60_000 }, async (t) => {
  const { session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { stream: notice(1), ms: 20_000 },
  ] }, { limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  const turn = run(opened, 'turn-1', 'default').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const [pid] = await pids();
  await opened.close({ reason: 'shutdown' });
  for (const deadline = Date.now() + 6_000; alive(pid!) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(pid!), false, 'Claude Code ended within 6 s of close, while it would have kept writing for 20 s');
  await turn;
});

test('close returns within its deadline without cutting Claude Code\'s own shutdown short: Claude Code finishes stopping its work after it', { timeout: 30_000 }, async (t) => {
  // As Claude Code does once its input closes (or on SIGTERM), it takes a while to stop the tools it started, then exits.
  const { session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }], termGrace: 1_000 },
    { limits: { interruptGraceMs: 100 } }, true);
  const opened = await session();
  const [pid] = await pids();
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 1_000, `close took ${Date.now() - started} ms against a 100 ms deadline`);
  await until(() => !alive(pid!), 10_000);
  assert.ok((await traffic()).some((entry) => (entry as { term?: string }).term === 'stopped'), 'it was not killed at close\'s deadline');
});

test('a model selection Claude answers after close began, within its deadline, is settled by that answer, never aborted', { timeout: 30_000 }, async (t) => {
  const model = { value: 'claude-sonnet-test', displayName: 'Sonnet (test)', description: 'A model the scripted Claude offers.' };
  const initialize = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models: [model] } } };
  // A turn runs, and close waits on its interrupt, which Claude holds; Claude answers the model selection meanwhile.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [initialize] }, steps: [
    { awaitUser: 'prompt-1' }, { awaitControl: 'set_model' }, { awaitControl: 'interrupt' }, { pause: 100 }, { respond: 'set_model' },
  ] }, { limits: { interruptGraceMs: 1_000 } }, true);
  const opened = await session();
  const turn = run(opened, 'turn-1', 'default').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const selecting = selectModel(opened);
  await until(async () => (await traffic()).some((entry) => entry.in?.includes('"set_model"')));
  const closed = opened.close({ reason: 'shutdown' });
  const selected = await selecting;
  await closed;
  await turn;
  assert.equal(selected.status, 'completed');
});

test('a model selection asked after the instance was disposed is never sent', { timeout: 30_000 }, async (t) => {
  const model = { value: 'claude-sonnet-test', displayName: 'Sonnet (test)', description: 'A model the scripted Claude offers.' };
  const initialize = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models: [model] } } };
  const { instance, session, traffic } = await openRealPeer(t, { responses: { initialize: [initialize] }, steps: [{ pause: 5_000 }] }, {}, true);
  const opened = await session();
  t.after(() => opened.close({ reason: 'shutdown' }));
  const picking = modelOption(opened);
  await instance.dispose();
  const selected = await picking.then((pick) => pick());
  assert.equal(selected.status, 'failed');
  assert.equal((await traffic()).some((entry) => entry.in?.includes('"set_model"')), false);
});

test('a plan turn\'s restore settles while frames ahead of Claude\'s report wait to be routed and the application reads nothing', { timeout: 30_000 }, async (t) => {
  const flood = Array.from({ length: 50 }, (_, index) => ({ write: notice(index) }));
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' }, { write: result('prompt-1', 1) },
    { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, ...flood, { respond: 'set_permission_mode' },
  ] }, { limits: { interruptGraceMs: 2_000 } }, true);
  const opened = await session();
  const execution = opened.startTurn({ turnId: parseAgentTurnId('turn-plan'), interactionMode: 'plan', parts: [{ type: 'text', text: 'Go.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  await reader.next();
  // The turn's end is routed while its restore waits; Claude's report of the restore comes behind fifty frames, and nothing is read.
  await until(async () => (await modes(traffic)).length === 2);
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 1_500, 'close never waits on the application reading');
  const events = await drain(reader);
  assert.deepEqual(notRestored(events), [], 'restored, as Claude reported');
  assert.deepEqual(await modes(traffic), ['plan', 'default']);
});

