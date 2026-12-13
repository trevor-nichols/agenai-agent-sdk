// ------------------------------------------------------------------------------------------------
//                closeShapes.test.ts - Close returns once by its deadline; dispose waits for every process (checklist 7)
// ------------------------------------------------------------------------------------------------
// Against the real SDK and a scripted Claude Code whose shutdown takes its own grace: close returns by its
// one deadline whatever Claude withholds, nothing it leaves running raises an unhandled rejection, a
// request already sent is never aborted by the provider's shutdown while Claude can still answer it, and
// the instance's dispose waits for every Claude Code it started (closed sessions still stopping, and
// sessions still open) until each one's end is observed.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { sessionConfiguration } from './support/harness.js';
import { accepted, launched, notRestored, outcome, result, run } from './support/planPeer.js';
import { controlsIn, drain, INITIALIZE, openRealPeer, until, userFramesIn } from './support/realPeer.js';

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const model = { value: 'claude-sonnet-test', displayName: 'Sonnet (test)', description: 'A model the scripted Claude offers.' };
const withModel = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models: [model] } } };
const term = (traffic: readonly unknown[], value: string) => traffic.some((entry) => (entry as { term?: string }).term === value);

type Opened = Awaited<ReturnType<Awaited<ReturnType<typeof openRealPeer>>['session']>>;
async function selectModel(opened: Opened) {
  if (opened.configuration.kind !== 'selectable') return assert.fail('Claude Code settings are selectable');
  const configuration = opened.configuration;
  const catalog = await configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'model')!;
  const option = field.fieldKind === 'single_select' ? field.options.find((entry) => entry.optionId !== 'claude-default') : undefined;
  if (!option) return assert.fail('the scripted model is offered');
  return configuration.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: catalog.revision,
    expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: option.optionId } } } as never);
}

test('close returns by its deadline while Claude withholds every answer, nothing it leaves raises an unhandled rejection, and dispose waits for Claude Code', { timeout: 30_000 }, async (t) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  // A turn runs; Claude never answers its interrupt or a model selection, never ends the turn, and takes 1.5 s to stop once asked.
  const { instance, session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [withModel] }, steps: [
    { awaitUser: 'prompt-1' }, { awaitControl: 'set_model' }, { pause: 20_000 }, { respond: 'set_model' }, { respond: 'interrupt' },
  ], termGrace: 1_500 }, { limits: { interruptGraceMs: 300 } }, true);
  const opened = await session();
  const [pid] = await pids();
  const turn = run(opened, 'turn-1', 'default').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const selecting = selectModel(opened);
  await until(async () => (await traffic()).some((entry) => entry.in?.includes('"set_model"')));
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 1_200, `close took ${Date.now() - started} ms against a 300 ms deadline`);
  assert.equal((await selecting).status, 'accepted');
  await turn;
  await instance.dispose();
  assert.equal(alive(pid!), false, 'dispose returned while Claude Code was still running');
  assert.ok(term(await traffic(), 'stopped'), 'Claude Code was killed rather than allowed its own shutdown');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);
});

test('Claude Code\'s shutdown never aborts a request already sent: Claude\'s answer during its grace settles it', { timeout: 30_000 }, async (t) => {
  // Claude holds a model selection, and answers it as it stops, a little into its grace.
  const { session, traffic, directory } = await openRealPeer(t, { responses: { initialize: [withModel] }, steps: [
    { awaitControl: 'set_model' }, { pause: 20_000 }, { respond: 'set_model' },
  ], termGrace: 1_000, answersOnStop: true }, { limits: { interruptGraceMs: 100 } }, true);
  const opened = await session();
  // Read in the step the selection settles: whether Claude had begun answering by then.
  let answeredFirst: boolean | undefined;
  const selecting = selectModel(opened).finally(() => {
    answeredFirst = readFileSync(join(directory, 'scripted-claude-traffic.jsonl'), 'utf8').includes('"term":"answering"');
  });
  await until(async () => (await traffic()).some((entry) => entry.in?.includes('"set_model"')));
  await opened.close({ reason: 'shutdown' });
  await until(async () => term(await traffic(), 'answered'), 10_000);
  // The matched native reply confirms application even after close's caller returned.
  assert.equal((await selecting).status, 'completed');
  assert.equal(answeredFirst, true, 'the provider\'s shutdown rejected the request before Claude could answer it');
});

test('a setting write sent before close began is answered within close\'s deadline before close returns', { timeout: 30_000 }, async (t) => {
  // Claude holds a model selection a little, well inside close's deadline.
  const { instance, session, traffic } = await openRealPeer(t, { responses: { initialize: [withModel] }, steps: [
    { awaitControl: 'set_model' }, { pause: 300 }, { respond: 'set_model' },
  ] }, { limits: { interruptGraceMs: 3_000 } }, true);
  const opened = await session();
  let settled: string | undefined;
  const selecting = selectModel(opened).then((result) => { settled = result.status; return result; });
  await until(async () => (await traffic()).some((entry) => entry.in?.includes('"set_model"')));
  await opened.close({ reason: 'shutdown' });
  assert.equal(settled, 'completed', 'close returned before the answer it owed the write');
  await selecting;
  await instance.dispose();
});

test('dispose waits for a closed session\'s Claude Code that is still stopping, until its end is observed', { timeout: 30_000 }, async (t) => {
  const { instance, session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }],
    termGrace: 1_500 }, { limits: { interruptGraceMs: 100 } }, true);
  const opened = await session();
  const [pid] = await pids();
  assert.deepEqual(await opened.close({ reason: 'shutdown' }), { cleanup: 'owed' }, 'close returned with Claude Code\'s shutdown still running');
  assert.ok(alive(pid!), 'Claude Code is still in its shutdown grace when close returns');
  assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
  assert.equal(alive(pid!), false, 'dispose returned before Claude Code exited');
  assert.ok(term(await traffic(), 'stopped'));
});

test('a resume of a conversation still closing starts its Claude Code once the old one\'s end is observed, whatever a callback waits on', { timeout: 30_000 }, async (t) => {
  // The application's diagnostic callback never returns control to anyone waiting on it.
  const { instance, directory, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }],
    termGrace: 1_500 }, { limits: { interruptGraceMs: 100 }, onDiagnostic: () => new Promise(() => undefined) }, true);
  let binding: unknown;
  const first = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-reopened-1'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: (created: unknown) => { binding = created; } } as never);
  const [pid] = await pids();
  assert.deepEqual(await first.close({ reason: 'shutdown' }), { cleanup: 'owed' });
  assert.ok(alive(pid!), 'the old Claude Code is still in its shutdown grace when the resume begins');
  if (instance.adapter.resumption.kind !== 'supported') return assert.fail('resume is supported');
  const resumed = await instance.adapter.resumption.resumeSession({ sessionId: parseAgentSessionId('claude-reopened-2'), workingDirectory: directory,
    configuration: sessionConfiguration, binding } as never);
  assert.ok((await pids()).some((entry) => entry !== pid), 'the resume started its own Claude Code');
  assert.equal(alive(pid!), false, 'the resume started Claude Code while the old one was still shutting down');
  await resumed.close({ reason: 'shutdown' });
});

test('a close whose Claude Code exits within its deadline returns cleanup completed', { timeout: 30_000 }, async (t) => {
  const { session, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }], termGrace: 100 },
    { limits: { interruptGraceMs: 5_000 } }, true);
  const opened = await session();
  const [pid] = await pids();
  assert.deepEqual(await opened.close({ reason: 'shutdown' }), { cleanup: 'completed' });
  assert.equal(alive(pid!), false);
});

test('a restore close leaves undecided keeps its receipt open: Claude\'s answer during its shutdown settles it, reported after close returned', { timeout: 30_000 }, async (t) => {
  const unhandled = unhandledRejections(t);
  const diagnostics: unknown[] = [];
  // Plan mode is entered and the turn ends; Claude holds the restore past the turn's grace and close's, and answers it as it stops.
  const { instance, session } = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), accepted(1)] },
    steps: [{ respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' }, { write: result('prompt-1', 1) },
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { pause: 20_000 }, { respond: 'set_permission_mode' }],
  termGrace: 1_500, answersOnStop: true }, { onDiagnostic: (diagnostic) => diagnostics.push(diagnostic), limits: { interruptGraceMs: 500 } }, true);
  const codes = () => diagnostics.map((diagnostic) => (diagnostic as { reasonCode?: string }).reasonCode);
  const opened = await session();
  assert.equal(notRestored(await run(opened, 'turn-plan', 'plan')).length, 1, 'the turn warned at its grace');
  await opened.close({ reason: 'shutdown' });
  assert.equal(codes().includes('claude_code_mode_restored_after_close'), false, 'Claude had not answered when close returned');
  await until(() => codes().includes('claude_code_mode_restored_after_close'), 10_000);
  assert.equal(codes().includes('claude_code_mode_restore_ended_unconfirmed'), false);
  await instance.dispose();
  assert.deepEqual(unhandled, []);
});

test('dispose closes a session still open and waits for its Claude Code', { timeout: 30_000 }, async (t) => {
  const { instance, session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [{ pause: 20_000 }],
    termGrace: 500 }, { limits: { interruptGraceMs: 100 } }, true);
  await session();
  const [pid] = await pids();
  await instance.dispose();
  assert.equal(alive(pid!), false, 'dispose returned with the session\'s Claude Code still running');
  assert.ok(term(await traffic(), 'stopped'));
});

/** Collects unhandled rejections for the test's length. */
function unhandledRejections(t: { after: (fn: () => void) => void }): unknown[] {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown) => { seen.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  return seen;
}

test('an interrupt Claude fails to take stays owed: close sends it again until Claude ends the turn, and dispose waits for Claude Code', { timeout: 30_000 }, async (t) => {
  const unhandled = unhandledRejections(t);
  const answer = (index: number, failed: boolean) => ({ type: 'control_response', response: failed
    ? { subtype: 'error', request_id: `recorded-interrupt-${index}`, error: 'Interrupt failed' } : { subtype: 'success', request_id: `recorded-interrupt-${index}`, response: {} } });
  const { instance, session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')], interrupt: [answer(0, true), answer(1, false)] },
    steps: [{ awaitUser: 'prompt-1' }, { respond: 'interrupt' }, { respond: 'interrupt' }, { write: result('prompt-1', 1) }, { pause: 20_000 }] },
  { limits: { interruptGraceMs: 3_000 } }, true);
  const opened = await session();
  const [pid] = await pids();
  const turn = run(opened, 'turn-1', 'default').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 3_000, `close waited out its deadline (${Date.now() - started} ms): the second interrupt never went`);
  assert.equal(controlsIn(await traffic(), 'interrupt').length, 2, 'the interrupt Claude failed to take was sent again');
  assert.notEqual(outcome(await turn), undefined);
  await instance.dispose();
  assert.equal(alive(pid!), false);
  assert.deepEqual(unhandled, []);
});

test('Claude Code lost while close waits on its interrupt: close returns without its deadline, the turn ends, and dispose finds it gone', { timeout: 30_000 }, async (t) => {
  const unhandled = unhandledRejections(t);
  // Claude holds the interrupt, then its process dies.
  const { instance, session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { kill: 'SIGKILL' }, { respond: 'interrupt' }] },
  { limits: { interruptGraceMs: 5_000 } }, true);
  const opened = await session();
  const [pid] = await pids();
  const turn = run(opened, 'turn-1', 'default').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 2_500, `close took ${Date.now() - started} ms after Claude Code was gone, against a 5 s deadline`);
  assert.notEqual(outcome(await turn), undefined, 'the turn ended');
  await instance.dispose();
  assert.equal(alive(pid!), false);
  assert.deepEqual(unhandled, []);
});

test('Claude Code lost while a plan turn\'s restore waits at close: close returns in time, warns the mode was not restored, and dispose finds it gone', { timeout: 30_000 }, async (t) => {
  const unhandled = unhandledRejections(t);
  // Plan mode is entered and the turn runs; close interrupts it, Claude ends it, and dies holding the restore.
  const { instance, session, traffic, pids } = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), accepted(1)] },
    steps: [{ respond: 'set_permission_mode' }, { awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { write: result('prompt-1', 1) },
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { kill: 'SIGKILL' }, { respond: 'set_permission_mode' }] },
  { limits: { interruptGraceMs: 5_000 } }, true);
  const opened = await session();
  const [pid] = await pids();
  const planning = run(opened, 'turn-plan', 'plan').catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const started = Date.now();
  await opened.close({ reason: 'shutdown' });
  assert.ok(Date.now() - started < 2_500, `close took ${Date.now() - started} ms after Claude Code was gone, against a 5 s deadline`);
  assert.equal(notRestored(await planning).length, 1, 'the turn warned that plan mode was not ended');
  await instance.dispose();
  assert.equal(alive(pid!), false);
  assert.deepEqual(unhandled, []);
});

test('one plan restore outcome after both the reader and close caller leave', async (t) => {
  const reports: string[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), accepted(1)] },
    steps: [{ respond: 'set_permission_mode' }, { awaitUser: 'one' }, { write: result('one', 1) }, { awaitControl: 'set_permission_mode' },
      { awaitControl: 'set_permission_mode' }, { pause: 10_000 }, { respond: 'set_permission_mode' }], termGrace: 1_000, answersOnStop: true },
  { limits: { interruptGraceMs: 350 }, onDiagnostic: ({ operation, reasonCode }) => { if (operation === 'mode_restore') reports.push(reasonCode); } }, true);
  const session = await peer.session();
  const turnCaller = new AbortController();
  const turn = drain(session.startTurn({ turnId: parseAgentTurnId('restore-count'), interactionMode: 'plan',
    parts: [{ type: 'text', text: 'Go.' }], signal: turnCaller.signal }).outputs[Symbol.asyncIterator]());
  void turn.catch(() => undefined);
  await until(async () => controlsIn(await peer.traffic(), 'set_permission_mode').length === 2);
  const closeCaller = new AbortController();
  const close = session.close({ signal: closeCaller.signal });
  closeCaller.abort();
  turnCaller.abort();
  await close;
  await until(async () => (await peer.traffic()).some((row) => 'term' in row && row.term === 'stopped'));
  await peer.instance.dispose();
  assert.equal(reports.length, 1, reports.join(', '));
});

for (const direct of [true, false]) test(`one timely restore receipt after every joined close caller leaves, raw=${direct}`, async (t) => {
  const reports: string[] = [];
  const peer = await openRealPeer(t, {
    responses: { initialize: [launched('default')], set_permission_mode: [accepted(0), accepted(1)] },
    steps: [
      { respond: 'set_permission_mode' }, { awaitUser: 'one' }, { write: result('one', 1) },
      { awaitControl: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { pause: 800 }, { respond: 'set_permission_mode' },
    ],
    termGrace: 1_000, answersOnStop: true,
  }, {
    limits: { interruptGraceMs: 3_000 },
    onDiagnostic: ({ operation, reasonCode }) => { if (operation === 'mode_restore') reports.push(reasonCode); },
  }, direct);
  const session = await peer.session();
  const turnCaller = new AbortController();
  const turn = drain(session.startTurn({ turnId: parseAgentTurnId('joined-restore'), interactionMode: 'plan',
    parts: [{ type: 'text', text: 'Go.' }], signal: turnCaller.signal }).outputs[Symbol.asyncIterator]()).catch(() => undefined);
  await until(async () => controlsIn(await peer.traffic(), 'set_permission_mode').length === 2);

  const callers = [new AbortController(), new AbortController()];
  const closing = Promise.allSettled(callers.map(({ signal }) => session.close({ reason: 'shutdown', signal })));
  callers[1]!.abort(new DOMException('The second close caller left.', 'AbortError'));
  callers[0]!.abort(new DOMException('The first close caller left.', 'AbortError'));
  turnCaller.abort();
  assert.deepEqual(await closing, callers.map(({ signal }) => direct
    ? { status: 'fulfilled', value: { cleanup: 'owed' } }
    : { status: 'rejected', reason: signal.reason }));
  await until(() => reports.length > 0);
  await turn;
  await peer.instance.dispose();
  assert.deepEqual(reports, ['claude_code_abandoned_call_settled']);
  assert.equal(controlsIn(await peer.traffic(), 'set_permission_mode').length, 2);
});
