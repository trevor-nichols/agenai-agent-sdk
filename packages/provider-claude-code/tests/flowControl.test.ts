// ------------------------------------------------------------------------------------------------
//                flowControl.test.ts - Ingress reads on; publication pauses at capacity; controls while paused (checklist 4)
// ------------------------------------------------------------------------------------------------
// Ingress reads every frame the SDK decodes whatever the application reads; past capacity only
// publication pauses, instead of dropping or failing: frames between turns past the idle capacity, and
// a paused reader mid-turn, lose nothing, and the terminal result still arrives. With the reader paused
// at capacity every control the session exposes settles, a control confirmed by native frames with its
// honest unsettled status, and none sends a withdrawal.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId, type AgentCollaborationNode, type AgentEvent } from '@agen-ai/agent-protocol';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openDriverInstance, openTestInstance, openTestSession, runTestTurn, sessionConfiguration } from './support/harness.js';
import { backgroundAgent, editedRecording, type RecordedEvent } from './support/recordings.js';

const notices = (session: string, count: number, from = 0): RecordedEvent[] => Array.from({ length: count }, (_, index) => ({
  kind: 'message', message: { type: 'system', subtype: 'informational', content: `notice ${from + index}`, session_id: session,
    uuid: `00000000-0000-4000-8000-${String(from + index).padStart(12, '0')}` },
}));
const noticeCount = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'runtime.warning'
  && (event.payload as { code: string }).code === 'claude_code_informational').length;

/** Resolves once `pulled` has not grown for `quietMs`: the provider read everything Claude Code wrote so far. */
async function quiet(pulled: () => number, quietMs = 250): Promise<number> {
  let last = -1;
  while (pulled() !== last) {
    last = pulled();
    await new Promise((resolve) => setTimeout(resolve, quietMs));
  }
  return last;
}

test('frames between turns past the idle capacity are read at once and held; the next turn publishes every one, none dropped', { timeout: 60_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => [...events.slice(0, 2),
    ...notices(events[7]!.message.session_id as string, 513), ...events.slice(2)]);
  const { instance, directory, sdk } = await openTestInstance(t, [fixture], { limits: { idleCapacity: 50 } });
  const { session } = await openTestSession(instance, directory);
  const read = await quiet(() => sdk.received.pulled[0] ?? 0);
  assert.ok(read >= 513, `ingress read past the idle capacity (pulled ${read})`);
  const turn = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  assert.equal(noticeCount(turn.events), 513);
  assert.equal(turn.events.some((event) => (event.payload as { code?: string }).code === 'claude_code_idle_updates_dropped'), false);
  assert.equal(turn.events.at(-1)?.type, 'turn.completed');
  await session.close({ reason: 'shutdown' });
});

test('a reader paused after turn.started: ingress reads all 20,001 frames while publication waits, then the reader receives all of them and the result', { timeout: 120_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => [...events.slice(0, 8),
    ...notices(events[7]!.message.session_id as string, 20_001), ...events.slice(8)]);
  const { instance, directory, sdk } = await openTestInstance(t, [fixture], { limits: { outputCapacity: 100 } });
  const { session } = await openTestSession(instance, directory);
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(first.done ? undefined : first.value.kind === 'event' ? first.value.event.type : first.value.kind, 'turn.started');
  const read = await quiet(() => sdk.received.pulled[0] ?? 0);
  assert.ok(read > 20_001, `ingress read past the output capacity (pulled ${read})`);
  const events: AgentEvent[] = [];
  for (let next = await reader.next(); !next.done; next = await reader.next()) if (next.value.kind === 'event') events.push(next.value.event);
  assert.equal(noticeCount(events), 20_001);
  assert.equal(events.at(-1)?.type, 'turn.completed');
  await session.close({ reason: 'shutdown' });
});

/** A background subagent starts, then `flood` notices arrive before the turn's result. */
function floodAfterSubagent(flood: number): ClaudeCodeSdkFixture {
  const fixture = backgroundAgent([]);
  const events = [...fixture.events] as RecordedEvent[];
  const result = events.findIndex((event) => event.kind === 'message' && (event.message as { type?: string }).type === 'result');
  const session = (events[result]!.message as { session_id: string }).session_id;
  // As Claude Code's stream does, it stays open after the turn until the session closes, so a control's report still reaches the provider.
  const ending = events.slice(result).filter((event) => event.kind !== 'end');
  return { ...fixture, events: [...events.slice(0, result), ...notices(session, flood), ...ending, { kind: 'client', action: 'close' }, { kind: 'end' }] } as never;
}

test('with the reader paused at capacity every control settles promptly, an unconfirmed stop rejects, and none withdraws input', { timeout: 60_000 }, async (t) => {
  const { instance, directory, sdk } = await openTestInstance(t, [floodAfterSubagent(500)], { limits: { outputCapacity: 10 } });
  const { session } = await openTestSession(instance, directory);
  const turnId = parseAgentTurnId('turn-1');
  const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Start a background check.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  let node: AgentCollaborationNode | undefined;
  while (!node) {
    const next = await reader.next();
    if (next.done) return assert.fail('the subagent node was published');
    if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') node = (next.value.event.payload as { node: AgentCollaborationNode }).node;
  }
  await quiet(() => sdk.received.pulled[0] ?? 0);
  const within = <Result>(label: string, work: Result | Promise<Result>) => Promise.race([Promise.resolve(work),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} waited on the paused reader`)), 2_000))]);
  if (session.steering.kind !== 'supported' || session.collaboration.kind !== 'supported' || session.configuration.kind !== 'selectable'
    || session.interruption.kind !== 'supported' || session.environment.kind === 'unsupported') return assert.fail('the controls are supported');
  const prompts = sdk.received.userMessages.length;
  const steered = await within('steering', (session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Also check the logs.' }] })));
  assert.equal(steered.status, 'rejected');
  assert.equal(sdk.received.userMessages.length, prompts, 'nothing reached Claude, so nothing is left to settle');
  const inspected = await within('inspect', session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: node.collaborationId } }));
  assert.equal(inspected.collaborationId, node.collaborationId);
  const catalog = await within('catalog', session.configuration.listConfiguration());
  const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
  const applied = await within('configuration', session.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode',
    expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'acceptEdits' } } }));
  assert.equal(applied.status, 'completed');
  await within('environment', session.environment.readEnvironment({ signal: new AbortController().signal, environmentId: 'session' } as never));
  const interrupted = await within('interrupt', (session.interruption.interruptTurn({ turnId, reason: 'user_requested' })));
  assert.equal(interrupted.status, 'accepted');
  await assert.rejects(within('stop', session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: node.collaborationId, reason: 'user_requested' } })), /did not confirm/);
  await within('close', session.close({ reason: 'shutdown' }));
  assert.deepEqual(sdk.received.controls.filter((control) => control.action === 'cancelAsyncMessage'), []);
  assert.ok(sdk.received.controls.some((control) => control.action === 'stopTask'));
});

test('a stop repeated before its terminal frame joins the first until Claude\'s own frames settle it: one stop_task', { timeout: 60_000 }, async (t) => {
  const { instance, directory, sdk } = await openDriverInstance(t, [floodAfterSubagent(500)], { limits: { outputCapacity: 10 } });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-session-1'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined });
  const execution = session.startTurn({ turnId: parseAgentTurnId('turn-1'), interactionMode: 'default', parts: [{ type: 'text', text: 'Start a background check.' }] } as never);
  const reader = execution.outputs[Symbol.asyncIterator]();
  let node: AgentCollaborationNode | undefined;
  while (!node) {
    const next = await reader.next();
    if (next.done) return assert.fail('the subagent node was published');
    if (next.value.kind === 'event' && next.value.event.type === 'collaboration.updated') node = (next.value.event.payload as { node: AgentCollaborationNode }).node;
  }
  await quiet(() => sdk.received.pulled[0] ?? 0);
  const collaboration = session.collaboration;
  if (collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  const stop = () => collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: node.collaborationId, reason: 'user_requested' } });
  await assert.rejects(Promise.resolve(stop()), /did not confirm/);
  await assert.rejects(Promise.resolve(stop()), /did not confirm/);
  assert.equal(sdk.received.controls.filter((control) => control.action === 'stopTask').length, 1);
  await session.close({ reason: 'shutdown' });
});

test('between turns past the idle capacity the router pauses: a stop Claude accepted returns at once, and the next turn publishes every held frame', { timeout: 60_000 }, async (t) => {
  const held = Array.from({ length: 60 }, (_, index) => ({ subtype: 'informational', content: `notice ${index}`,
    uuid: `00000000-0000-4000-8000-${String(700 + index).padStart(12, '0')}` }));
  const { instance, directory, sdk } = await openDriverInstance(t, [backgroundAgent(held, 'local_agent', [{ subtype: 'informational', content: 'second turn' }])],
    { limits: { idleCapacity: 10 } });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-session-idle'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined });
  const first = await runTestTurn(session as never, 'Start a background check.', approve('allow-once'));
  const node = first.events.findLast((event) => event.type === 'collaboration.updated')!.payload as { node: AgentCollaborationNode };
  await quiet(() => sdk.received.pulled[0] ?? 0);
  if (session.collaboration.kind !== 'supported') return assert.fail('collaboration is supported');
  await assert.rejects(Promise.race([session.collaboration.controlCollaboration({ control: { action: 'stop', collaborationId: node.node.collaborationId, reason: 'user_requested' } }),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('the stop waited on frames the router holds')), 2_000))]), /did not confirm/);
  const second = await runTestTurn(session as never, 'Continue.', approve('allow-once'), 'turn-2');
  // The 60 held frames, then the second turn's own notice.
  assert.equal(noticeCount(second.events), 61);
  await session.close({ reason: 'shutdown' });
});
