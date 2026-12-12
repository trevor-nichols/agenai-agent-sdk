// ------------------------------------------------------------------------------------------------
//                subagents.test.ts - Claude Code's own subagents, by run, from ingress (checklist 4, 5, 10)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { CLAUDE_CODE_STOP_CONFIRM_MS } from '../src/node/session/subagentStop.js';
import { openDriverInstance, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { settlesWithin, until } from './support/realPeer.js';
import { backgroundAgent, collaborationNodes } from './support/recordings.js';

const nodes = collaborationNodes;

test('a subagent stopped between turns is confirmed by Claude\'s own frames, read at ingress', { timeout: 30_000 }, async (t) => {
  const fixture = backgroundAgent([{ kind: 'client', action: 'stopTask' },
    { subtype: 'task_updated', task_id: 'task_background', run_id: 'run-1', patch: { status: 'killed' } },
    { subtype: 'task_notification', task_id: 'task_background', run_id: 'run-1', status: 'stopped', summary: 'Stopped on request.' }]);
  const { instance, directory, sdk } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Start a background check.', () => undefined);
  const running = nodes(turn.events).at(-1)!;
  assert.equal(running.status, 'running');
  if (session.collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const stopped = await session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: running.collaborationId, reason: 'user_requested' } });
  assert.equal(stopped.status, 'canceled');
  assert.equal(stopped.progress, 'Stopped on request.');
  assert.deepEqual(sdk.received.controls.filter((control) => control.action === 'stopTask').map((control) => control.args[0]), ['task_background']);
  await session.close({ reason: 'shutdown' });
});

test('a refused subagent stop releases the caller and is sent again at close', async (t) => {
  const refusal = Object.assign(new Error('test refusal'), { errorClass: 'control_request_failed' });
  const fixture = backgroundAgent([{ kind: 'client', action: 'stopTask' }]);
  const { instance, directory, sdk } = await openDriverInstance(t, [fixture], {}, {
    holdReads: (action) => action === 'stopTask' ? Promise.reject(refusal) : undefined,
  });
  const { session } = await openTestSession(instance as never, directory);
  const turn = await runTestTurn(session as never, 'Start a background check.', () => undefined);
  const collaboration = session.collaboration;
  if (collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const collaborationId = nodes(turn.events).at(-1)!.collaborationId;
  const stop = () => Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', collaborationId, reason: 'user_requested' } }));
  await assert.rejects(stop());
  await assert.rejects(stop());
  await session.close({ reason: 'shutdown' });
  assert.equal(sdk.received.controls.filter((control) => control.action === 'stopTask').length, 3);
});

test('Claude\'s notification summary reaches the finished node even after task_updated reports the end', { timeout: 20_000 }, async (t) => {
  const fixture = backgroundAgent([
    { subtype: 'task_updated', task_id: 'task_background', run_id: 'run-1', patch: { status: 'completed' } },
    { subtype: 'task_notification', task_id: 'task_background', run_id: 'run-1', status: 'completed', summary: 'Checked: nothing to fix.' },
  ], 'local_agent', [{ subtype: 'status', status: null }]);
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  await runTestTurn(session as never, 'Start a background check.', () => undefined);
  const second = await runTestTurn(session as never, 'Did it finish?', () => undefined, 'turn-2');
  const finished = nodes(second.events).find((node) => node.terminalAt)!;
  assert.equal(finished.status, 'completed');
  assert.equal(finished.progress, 'Checked: nothing to fix.');
  await session.close({ reason: 'shutdown' });
});

test('a task Claude resumes under a new run is a new running node, never the finished one reopened', { timeout: 20_000 }, async (t) => {
  const fixture = backgroundAgent([
    { subtype: 'task_notification', task_id: 'task_background', run_id: 'run-1', status: 'completed', summary: 'First run done.' },
  ], 'local_agent', [
    { subtype: 'task_started', task_id: 'task_background', run_id: 'run-2', task_type: 'local_agent', description: 'Background check, again' },
  ]);
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  await runTestTurn(session as never, 'Start a background check.', () => undefined);
  const second = await runTestTurn(session as never, 'And now?', () => undefined, 'turn-2');
  const late = nodes(second.events);
  const finished = late.find((node) => node.status === 'completed')!;
  const resumed = late.find((node) => node.status === 'running')!;
  assert.equal(finished.progress, 'First run done.');
  assert.notEqual(resumed.collaborationId, finished.collaborationId);
  assert.equal(resumed.outcome, undefined);
  assert.equal(resumed.terminalAt, undefined);
  assert.notEqual((second.events.at(-1)!.payload as { outcome: string }).outcome, undefined);
  await session.close({ reason: 'shutdown' });
});

test('a task type a newer release adds keeps its subagent node and later updates', { timeout: 20_000 }, async (t) => {
  const fixture = backgroundAgent([
    { subtype: 'task_progress', task_id: 'task_background', run_id: 'run-1', description: 'Still checking.' },
  ], 'local_agent_v2');
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Start a background check.', () => undefined);
  const second = nodes(turn.events);
  assert.ok(second.some((node) => node.title === 'general-purpose'), 'the subagent has its node');
  await session.close({ reason: 'shutdown' });
});

test('a stop repeated while Claude withholds its stop_task reply past the confirmation deadline joins the first, and close settles both', { timeout: 30_000 }, async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => release());
  const fixture = backgroundAgent([{ kind: 'client', action: 'stopTask' }]);
  const { instance, directory, sdk } = await openTestInstance(t, [fixture], {}, { holdReads: (action) => (action === 'stopTask' ? held : undefined) });
  const { session } = await openTestSession(instance, directory);
  t.after(() => session.close({ reason: 'shutdown' }));
  const turn = await runTestTurn(session as never, 'Start a background check.', () => undefined);
  const running = nodes(turn.events).at(-1)!;
  const collaboration = session.collaboration;
  if (collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const stop = () => Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: running.collaborationId, reason: 'user_requested' } }));
  const first = stop();
  first.catch(() => undefined);
  await delay(CLAUDE_CODE_STOP_CONFIRM_MS + 500);
  const second = stop();
  second.catch(() => undefined);
  assert.equal(sdk.received.controls.filter((control) => control.action === 'stopTask').length, 1, 'one stop_task');
  await session.close({ reason: 'shutdown' });
  const settled = await settlesWithin(500, Promise.allSettled([first, second]));
  assert.equal(settled.outcome, 'resolved', 'every caller settles at close');
});

test('a stop asked once close began sends Claude no stop_task', { timeout: 30_000 }, async (t) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  t.after(async () => release());
  // Without the registry, whose own guard refuses controls once close was asked, so the provider's is the one tested.
  const fixture = backgroundAgent([], 'local_agent', [{ kind: 'client', action: 'interrupt' }]);
  const { instance, directory, sdk } = await openDriverInstance(t, [fixture], { limits: { interruptGraceMs: 1_500 } },
    { holdReads: (action) => (action === 'interrupt' ? held : undefined) });
  const { session } = await openTestSession(instance as never, directory);
  const running = nodes((await runTestTurn(session as never, 'Start a background check.', () => undefined)).events).at(-1)!;
  const collaboration = session.collaboration;
  if (collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const second = runTestTurn(session as never, 'And now?', () => undefined, 'turn-2').catch(() => undefined);
  await until(() => sdk.received.userMessages.length === 2);
  // Close waits on Claude's withheld interrupt reply, so the session is closing while its query is still live.
  const closed = session.close({ reason: 'shutdown' });
  await until(() => sdk.received.controls.some((control) => control.action === 'interrupt'));
  await assert.rejects(Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: running.collaborationId,
    reason: 'user_requested' } })));
  assert.deepEqual(sdk.received.controls.filter((control) => control.action === 'stopTask'), [], 'no stop_task once close began');
  release();
  await closed;
  await second;
});
