// ------------------------------------------------------------------------------------------------
//                pausedReader.test.ts - Frames the SDK decoded, withheld replies and aborts (checklist 4, 5; D55)
// ------------------------------------------------------------------------------------------------
// Through the real SDK and a scripted Claude Code peer. The SDK reads Claude Code's stdout into its own
// queue while the application's reader is paused: a close publishes every frame already decoded, in
// order, before the turn ends, and a prompt whose tool frame is decoded but unread opens on that tool's
// item with its proposed change, however long the pause. A close never waits on a withdrawal Claude
// withholds. A plan turn aborted while Claude acknowledges its mode writes no prompt and puts the mode back.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentEvent, type AgentRequest } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording } from './support/cliPeer.js';
import { approve } from './support/harness.js';
import {
  controlsIn, drain, INITIALIZE, notice, noticeTexts, openRealPeer, settlesWithin, until, userFramesIn,
} from './support/realPeer.js';

const turnId = parseAgentTurnId('turn-1');
const go = (extra: Record<string, unknown> = {}) => ({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }], ...extra }) as never;
type Payload = Record<string, any>;
const payload = (event: AgentEvent) => event.payload as Payload;

test('closing a paused turn publishes every frame the SDK already decoded, in order, before the turn ends', { timeout: 30_000 }, async (t) => {
  const notices = Array.from({ length: 60 }, (_, index) => ({ write: notice(index) }));
  const { session, traffic } = await openRealPeer(t, { steps: [{ awaitUser: 'prompt-1' }, ...notices], responses: { initialize: [INITIALIZE] } },
    { limits: { outputCapacity: 2, interruptGraceMs: 150 } }, true);
  const opened = await session();
  const execution = opened.startTurn(go());
  const reader = execution.outputs[Symbol.asyncIterator]();
  const first = await reader.next();
  assert.equal(!first.done && first.value.kind === 'event' ? first.value.event.type : undefined, 'turn.started');
  await until(async () => (await traffic()).filter((entry) => String(entry.line).includes('"notice 59"')).length === 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (opened.interruption.kind !== 'supported') return assert.fail('interruption is supported');
  await opened.interruption.interruptTurn({ turnId, reason: 'user_requested' });
  const closed = opened.close({ reason: 'shutdown' });
  const events = await drain(reader);
  await closed;
  assert.deepEqual(noticeTexts(events), Array.from({ length: 60 }, (_, index) => `notice ${index}`));
  assert.equal(events.at(-1)?.type, 'turn.completed');
});

test('a Write approval arriving while the reader is paused opens on its own item, after its proposed change, however long the pause', { timeout: 60_000 }, async (t) => {
  const { session } = await openRealPeer(t, peerFromRecording(loadClaudeCodeFixture('native-turn')).behavior.peer, { limits: { outputCapacity: 2 } });
  const opened = await session();
  const execution = opened.startTurn(go());
  const events: AgentEvent[] = [];
  const requests: AgentRequest[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event') continue;
    events.push(output.event);
    if (output.event.type !== 'request.opened') continue;
    const request = payload(output.event).request as AgentRequest;
    requests.push(request);
    void execution.resolveRequest({ resolution: approve('allow-once')(request)! });
    // After the Bash approval and past any subject timer: the Write's own frame is decoded and unread for the whole pause.
    if (requests.length === 1) await new Promise((resolve) => setTimeout(resolve, 2_500));
  }
  await opened.close({ reason: 'shutdown' });
  const write = requests.find((request): request is Extract<AgentRequest, { requestKind: 'approval' }> =>
    request.requestKind === 'approval' && request.subject.title === 'Write')!;
  const itemId = 'itemId' in write.subject ? write.subject.itemId : '';
  assert.doesNotMatch(itemId, /^claude-request-subject:/u, 'the approval opened on a synthetic subject');
  const change = events.findIndex((event) => event.type === 'content.delta' && payload(event).itemId === itemId
    && payload(event).streamKind === 'file_change_output');
  const at = events.findIndex((event) => event.type === 'request.opened' && payload(event).request.requestId === write.requestId);
  assert.ok(change >= 0 && change < at, 'the proposed change precedes the approval');
});

test('close starts the withdrawal of queued input and settles within its grace though Claude withholds the reply', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [
    { awaitUser: 'prompt-1' }, { awaitUser: null }, { awaitControl: 'interrupt' }, { awaitUser: null }, { respond: 'cancel_async_message' },
  ] }, { limits: { interruptGraceMs: 400 } });
  const opened = await session();
  const execution = opened.startTurn(go());
  const reader = execution.outputs[Symbol.asyncIterator]();
  await reader.next();
  // The registry stops the reader when the session closes.
  const drained = drain(reader).catch(() => []);
  if (opened.steering.kind !== 'supported') return assert.fail('steering is supported');
  const steered = opened.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Also check the logs.' }] });
  await until(async () => userFramesIn(await traffic()).length === 2);
  const { outcome, elapsed } = await settlesWithin(900, opened.close({ reason: 'shutdown' }));
  assert.equal(outcome, 'resolved', `close settled in ${elapsed} ms`);
  assert.equal(controlsIn(await traffic(), 'cancel_async_message').length, 1, 'the withdrawal was started');
  assert.equal((await steered).status, 'delivery_uncertain');
  await drained;
});

test('once close began, neither a steer nor a new prompt reaches Claude: both are refused', { timeout: 30_000 }, async (t) => {
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }] },
    { limits: { interruptGraceMs: 400 } });
  const opened = await session();
  const reader = opened.startTurn(go()).outputs[Symbol.asyncIterator]();
  await reader.next();
  const drained = drain(reader).catch(() => []);
  await until(async () => userFramesIn(await traffic()).length === 1);
  const closed = opened.close({ reason: 'shutdown' });
  const steering = opened.steering;
  if (steering.kind !== 'supported') return assert.fail('steering is supported');
  const refusal = async (call: () => unknown) => {
    try { await call(); return 'accepted'; } catch (error) { return (error as { code?: string }).code; }
  };
  const steered = await refusal(() => steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Also check the logs.' }] }));
  const next = await refusal(() => opened.startTurn(go({ turnId: parseAgentTurnId('turn-after-close') })));
  await closed;
  await drained;
  assert.deepEqual([steered, next], ['session_unusable', 'session_unusable']);
  assert.equal(userFramesIn(await traffic()).length, 1, 'only the running turn\'s own prompt reached Claude');
});

test('a plan turn aborted while Claude acknowledges plan mode writes no prompt and puts the mode back', { timeout: 30_000 }, async (t) => {
  // Claude answers plan mode only after the environment read that follows the abort: the third `mcp_status`, after the
  // opening's and the turn's own configuration reads.
  const { session, traffic } = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [
    { awaitControl: 'set_permission_mode' }, { awaitControl: 'mcp_status' }, { awaitControl: 'mcp_status' }, { awaitControl: 'mcp_status' },
    { respond: 'set_permission_mode' }, { awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' },
  ] });
  const opened = await session();
  const controller = new AbortController();
  const execution = opened.startTurn(go({ interactionMode: 'plan', signal: controller.signal }));
  const reader = execution.outputs[Symbol.asyncIterator]();
  const settled = drain(reader).then((events) => events, () => 'rejected' as const);
  await until(async () => controlsIn(await traffic(), 'set_permission_mode').length === 1);
  controller.abort(new Error('the application canceled the turn'));
  if (opened.environment.kind === 'unsupported') return assert.fail('the environment is readable');
  // Claude acknowledges plan mode only after the abort.
  await opened.environment.readEnvironment({ signal: new AbortController().signal, environmentId: 'session' } as never).catch(() => undefined);
  const events = await settled;
  if (events !== 'rejected') assert.equal(events.some((event) => event.type === 'turn.started'), false);
  await until(async () => controlsIn(await traffic(), 'set_permission_mode').length === 2);
  assert.deepEqual(controlsIn(await traffic(), 'set_permission_mode').map((request) => request.mode), ['plan', 'default']);
  assert.equal(userFramesIn(await traffic()).length, 0, 'no prompt reached Claude');
  await opened.close({ reason: 'shutdown' });
});
