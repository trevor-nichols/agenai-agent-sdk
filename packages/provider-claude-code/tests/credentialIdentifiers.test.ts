// ------------------------------------------------------------------------------------------------
//                credentialIdentifiers.test.ts - Machine identifiers pass verbatim (checklist 6)
// ------------------------------------------------------------------------------------------------
// A declared secret inside Claude's own conversation id (reported after /clear), the message uuid a
// fork anchors to, or a task id: the turn completes, the ids are published verbatim, and resume, fork
// and stop reach Claude's own ids. Only an optional identifier that equals a protected value as a whole
// is left out, with a content-free warning, and the turn still completes.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { pool } from './support/credentialRuns.js';
import { openTestInstance, openTestSession, runTestTurn, sessionConfiguration } from './support/harness.js';
import { producible, replayProgram } from './support/program.js';
import { REPLAY_SUITE_MS, replayFixture, timerFailures, type ReplayResult } from './support/replay.js';
import { backgroundAgent, collaborationNodes, editedRecording } from './support/recordings.js';

const NEXT = '7d6a2f1e-1c0b-4c2e-9d3f-5a4b3c2d1e0f';
const MESSAGE = '9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const afterClear = editedRecording('structured-output', (events) => [...events.slice(0, 38),
  { kind: 'message', message: { type: 'conversation_reset', new_conversation_id: NEXT, reason: 'clear', session_id: events[7]!.message.session_id } },
  { kind: 'message', message: { type: 'user', uuid: MESSAGE, session_id: NEXT, parent_tool_use_id: null,
    message: { role: 'user', content: [{ type: 'text', text: 'after clear' }] } } },
  ...events.slice(38)]);
const completed = (events: readonly AgentEvent[]) => events.at(-1)!.payload as { outcome: string };
const refusals = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'runtime.warning'
  && (event.payload as { code: string }).code === 'claude_code_identifier_refused');

test('a declared secret inside Claude\'s conversation id and message uuid round-trips verbatim, and resume and fork reach them', { timeout: 30_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, [afterClear, 'structured-output', 'structured-output'],
    { extraSecretValues: ['4c2e-9d3f', '4a3b-8c2d'] });
  const opened = await openTestSession(instance, directory);
  const turn = await runTestTurn(opened.session as never, 'Go.', () => undefined);
  await opened.session.close({ reason: 'shutdown' });
  assert.equal(completed(turn.events).outcome, 'completed');
  assert.deepEqual(refusals(turn.events), []);
  assert.deepEqual(turn.events.at(-1)!.providerRefs, { conversationId: NEXT, historyAnchor: `claude-fork-v2:${NEXT}:${MESSAGE}` });
  if (instance.adapter.branching.kind !== 'through_turn' || instance.adapter.resumption.kind !== 'supported') return assert.fail('resume and fork are supported');
  const branched = await instance.adapter.branching.branchSession({
    sessionId: parseAgentSessionId('claude-forked'), workingDirectory: directory, configuration: sessionConfiguration,
    source: { sessionId: parseAgentSessionId('claude-session-1'), binding: opened.binding as never,
      throughTurn: { turnId: parseAgentTurnId('turn-1'), historyAnchor: `claude-fork-v2:${NEXT}:${MESSAGE}` as never } },
    onBindingCreated: () => undefined,
  });
  assert.deepEqual([sdk.received.options[1]!.resume, sdk.received.options[1]!.resumeSessionAt], [NEXT, MESSAGE]);
  await branched.close({ reason: 'shutdown' });
  const resumed = await instance.adapter.resumption.resumeSession({ sessionId: parseAgentSessionId('claude-resumed'), workingDirectory: directory,
    configuration: sessionConfiguration, binding: { ...(opened.binding as object), conversationId: NEXT } as never });
  assert.equal(sdk.received.options[2]!.resume, NEXT);
  assert.equal((resumed.binding as { conversationId: string }).conversationId, NEXT);
  await resumed.close({ reason: 'shutdown' });
});

test('an optional identifier equal to a protected value is left out with one content-free warning, and the turn completes', { timeout: 30_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, [afterClear], { extraSecretValues: [NEXT] });
  const opened = await openTestSession(instance, directory);
  const turn = await runTestTurn(opened.session as never, 'Go.', () => undefined);
  await opened.session.close({ reason: 'shutdown' });
  assert.equal(completed(turn.events).outcome, 'completed');
  assert.equal(refusals(turn.events).length, 1);
  assert.deepEqual(turn.events.at(-1)!.providerRefs ?? {}, {}, 'the conversation id and the anchor holding it are both optional');
  assert.ok(!JSON.stringify(turn.events).includes(NEXT));
});

test('a subagent whose task id holds a declared secret is published verbatim, and stopping it reaches Claude\'s own task', { timeout: 30_000 }, async (t) => {
  const fixture = backgroundAgent([{ kind: 'client', action: 'stopTask' },
    { subtype: 'task_updated', task_id: 'task_background', run_id: 'run-1', patch: { status: 'killed' } },
    { subtype: 'task_notification', task_id: 'task_background', run_id: 'run-1', status: 'stopped', summary: 'Stopped on request.' }]);
  const { instance, directory, sdk } = await openTestInstance(t, [fixture], { extraSecretValues: ['background'] });
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Start it.', () => undefined);
  const running = collaborationNodes(turn.events).at(-1)!;
  assert.match(running.collaborationId, /^claude-task:task_background:/u);
  if (session.collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const stopped = await session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: running.collaborationId, reason: 'user_requested' } });
  assert.equal(stopped.status, 'canceled');
  assert.deepEqual(sdk.received.controls.filter((control) => control.action === 'stopTask').map((control) => control.args[0]), ['task_background']);
  await session.close({ reason: 'shutdown' });
});

test('a declared secret "1" beside the application\'s turn id "1": every recording completes, and the application\'s ids are never omitted', { timeout: REPLAY_SUITE_MS }, async () => {
  const names = listClaudeCodeFixtures();
  const events = (result: ReplayResult) => (result.outputs as readonly { kind?: string; event?: AgentEvent }[])
    .filter((output) => output.kind === 'event').map((output) => output.event!);
  const applicationIds = (result: ReplayResult) => events(result).map((event) => `${event.sessionId}/${event.turnId ?? ''}`).sort();
  const outcomes = (result: ReplayResult) => events(result).filter((event) => event.type === 'turn.completed').map((event) => (event.payload as { outcome: string }).outcome);
  const failures: string[] = [];
  await pool(names, 6, async (name) => {
    const fixture = producible(loadClaudeCodeFixture(name));
    const program = { ...replayProgram(fixture), turnId: (index: number) => String(index + 1) };
    const run = (options: object) => replayFixture(structuredClone(fixture), options, { program });
    const [baseline, planted] = [await run({}), await run({ extraSecretValues: ['1'] })];
    const timers = timerFailures(name, { baseline, planted });
    if (timers.length > 0) { failures.push(...timers); return; }
    if (planted.errors.length > baseline.errors.length) failures.push(`${name}: ${String((planted.errors.at(-1) as Error)?.message).slice(0, 160)}`);
    if (JSON.stringify(outcomes(planted)) !== JSON.stringify(outcomes(baseline))) failures.push(`${name}: outcomes ${outcomes(planted).join(',')}`);
    if (JSON.stringify(applicationIds(planted)) !== JSON.stringify(applicationIds(baseline))) failures.push(`${name}: the application's session or turn ids changed`);
    const bindings = (result: ReplayResult) => JSON.stringify(result.returned.filter((value) => (value as { conversationId?: unknown } | undefined)?.conversationId !== undefined));
    if (bindings(planted) !== bindings(baseline)) failures.push(`${name}: the binding changed`);
    // A refusal warning belongs to its turn: it is published before that turn's terminal event.
    const published = events(planted);
    for (const [index, event] of published.entries()) {
      if (event.type !== 'runtime.warning' || (event.payload as { code: string }).code !== 'claude_code_identifier_refused') continue;
      const terminal = published.findIndex((entry) => entry.type === 'turn.completed' && entry.turnId === event.turnId);
      if (event.turnId === undefined || terminal < index) failures.push(`${name}: a refusal warning after its turn ended`);
    }
  });
  assert.deepEqual(failures, []);
});
