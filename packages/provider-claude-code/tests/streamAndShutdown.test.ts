import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { inEffect, launched, result, run, select } from './support/planPeer.js';
import { controlsIn, INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, until, userFramesIn } from './support/realPeer.js';

test('a recorded Edit cut after the last native input field keeps its path and diff', async (t) => {
  const recording = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/native-turn.json', 'utf8'));
  const frames = recording.events.slice(0, 87).flatMap(({ message }: { message?: { type: string } }) =>
    message?.type === 'stream_event' ? [{ ...message, session_id: PEER_SESSION }] : []);
  assert.match(JSON.stringify(frames.at(-1)), /new_string.*beta/);
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, ...frames.map((write: object) => ({ write })), { kill: 'SIGKILL' },
  ] }, {}, true);
  const events = await run(await peer.session(), 'review-edit-cut', 'default');
  const item = events.filter(({ payload }) => (payload as { itemId?: string }).itemId === 'claude-tool:toolu_fake0005');
  assert.equal(item.at(-1)?.type, 'item.completed');
  assert.match(JSON.stringify(item.at(-1)), /"status":"failed"/);
  assert.ok(item.some((event) => event.type === 'item.updated' && event.payload.summary?.includes('-alpha\n+beta')), 'edit visible before teardown');
  assert.match(JSON.stringify(item), /notes\.txt/, JSON.stringify(item));
  assert.match(JSON.stringify(item), /alpha/, JSON.stringify(item));
  assert.match(JSON.stringify(item), /beta/, JSON.stringify(item));
});

test('caller abandonment does not announce interrupt settlement before Claude answers', async (t) => {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { pause: 1000 }, { respond: 'interrupt' }, { pause: 2000 }] },
    { onDiagnostic: (value) => diagnostics.push(value), limits: { interruptGraceMs: 175 } }, true);
  const session = await peer.session();
  const turn = run(session, 'review-interrupt-late', 'default');
  const observed = turn.catch(() => []);
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  assert.equal(session.interruption.kind, 'supported');
  const caller = new AbortController();
  const reply = session.interruption.interruptTurn({ turnId: parseAgentTurnId('review-interrupt-late'), signal: caller.signal } as never);
  await until(async () => (await peer.traffic()).some((entry) => entry.in?.includes('"interrupt"')));
  const joined = session.interruption.interruptTurn({ turnId: parseAgentTurnId('review-interrupt-late'), signal: AbortSignal.abort() } as never);
  caller.abort();
  assert.deepEqual([(await reply).status, (await joined).status], ['accepted', 'accepted']);
  await new Promise<void>((resolve) => setTimeout(resolve, 325));
  const late = () => diagnostics.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled' && entry.operation === 'interrupt');
  const alreadyAnswered = (await peer.traffic()).some((entry) => entry.out === 'response:interrupt:0');
  assert.equal(alreadyAnswered, false);
  assert.deepEqual(late(), [], 'the control request still awaits its first reply');
  await until(() => late().length > 0);
  await session.close({ reason: 'shutdown' });
  await observed;
  assert.deepEqual(late().map((entry) => entry.outcome), ['answered']);
});

test('an already-aborted setting selection sends no write through the candidate', async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitControl: 'set_permission_mode' }, { respond: 'set_permission_mode' }, { pause: 300 }] }, {}, true);
  const session = await peer.session();
  assert.equal(session.configuration.kind, 'selectable');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
  assert.ok(field);
  const configuration = session.configuration;
  const outcome = await Promise.resolve().then(() => configuration.applyConfigurationSelection({
    selection: { key: field.key, expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision,
      value: { fieldKind: 'single_select', optionId: 'plan' } },
    signal: AbortSignal.abort(),
  } as never)).catch(() => ({ status: 'aborted' }));
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  const setter = (await peer.traffic()).filter((entry) => entry.in?.includes('"set_permission_mode"'));
  assert.deepEqual([outcome.status, setter.length], ['aborted', 0]);
});

test('a native status updates the catalog while the mode setter awaits its own reply', async (t) => {
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitControl: 'set_permission_mode' },
    { write: { type: 'system', subtype: 'status', permissionMode: 'acceptEdits', status: null,
      session_id: PEER_SESSION, uuid: peerUuid(50000) } },
    { awaitUser: 'prompt-1' }, { respond: 'set_permission_mode' }, { write: result('prompt-1', 1) },
  ] }, {}, true);
  const opened = await peer.session();
  let status: string | undefined;
  const selection = select(opened, 'acceptEdits').then((receipt) => { status = receipt.status; return receipt.status; });
  await until(async () => (await inEffect(opened)).shown === 'Claude Code default (acceptEdits)');
  assert.equal(status, undefined);
  await run(opened, 'release-mode-reply', 'default');
  assert.equal(await selection, 'completed');
});

test('a streamed TaskCreate publishes the subject from its full assistant frame', async (t) => {
  const recording = JSON.parse(readFileSync('fixtures/claude-code-2.1.328/sdk/native-turn.json', 'utf8'));
  const toolId = 'toolu_fake0001';
  const frames = recording.events.slice(0, 19).flatMap(({ message }: { message?: Record<string, any> }) =>
    message?.type === 'stream_event' || (message?.type === 'assistant' && message.message.content.some((block: { id?: string }) => block.id === toolId))
      ? [structuredClone(message)] : []);
  const subject = 'Recover the native planning subject';
  let delta = false;
  for (const message of frames) {
    message.session_id = PEER_SESSION;
    const block = message.event?.content_block;
    if (block?.id === toolId) block.name = 'TaskCreate';
    if (message.event?.delta?.type === 'input_json_delta') {
      message.event.delta.partial_json = delta ? '' : JSON.stringify({ subject, description: 'Observe the requested plan.' });
      delta = true;
    }
    for (const block of message.message?.content ?? []) {
      if (block.id === toolId) {
        block.name = 'TaskCreate';
        block.input = { subject, description: 'Observe the requested plan.' };
      }
    }
  }
  assert.ok(delta && frames.some((frame: { type: string }) => frame.type === 'assistant'));
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, ...frames.map((write: object) => ({ write })), { write: result('prompt-1', 1) }] }, {}, true);
  const events = await run(await peer.session(), 'review-native-plan', 'default');
  const plan = events.filter(({ type }) => type === 'turn.plan.updated').map(({ payload }) => payload);
  assert.match(JSON.stringify(plan), new RegExp(subject), JSON.stringify(plan));
});

test('close reserves teardown time even when an earlier public interrupt is already pending', async (t) => {
  const graceMs = 1200;
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitControl: 'interrupt' }, { respond: 'interrupt' }, { pause: 5000 }] },
    { limits: { interruptGraceMs: graceMs } }, true);
  const session = await peer.session();
  const turnId = parseAgentTurnId('review-close-reserve');
  let completedAt = -1;
  const read = (async () => {
    try {
      for await (const output of session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Work.' }] } as never).outputs) {
        if (output.kind === 'event' && output.event.type === 'turn.completed') completedAt = performance.now();
      }
    } catch { /* The owning close can end the output. */ }
  })();
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  assert.equal(session.interruption.kind, 'supported');
  const start = performance.now();
  const interruption = session.interruption.interruptTurn({ turnId } as never);
  const close = session.close({ reason: 'shutdown' });
  await Promise.all([read, interruption, close]);
  assert.ok(completedAt >= start && completedAt - start < graceMs * 0.9, `teardown published at ${Math.round(completedAt - start)} ms of a ${graceMs} ms close`);
});

test('query stays open to accept a model acknowledgement during shutdown grace', async (t) => {
  const diagnostics: ClaudeCodeDiagnostic[] = [];
  const model = { value: 'claude-sonnet-test', displayName: 'Sonnet (test)', description: 'Available.' };
  const initialize = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, models: [model] } } };
  const peer = await openRealPeer(t, { responses: { initialize: [initialize] },
    steps: [{ awaitControl: 'set_model' }, { pause: 10000 }, { respond: 'set_model' }], termGrace: 350, answersOnStop: true },
    { limits: { interruptGraceMs: 150 }, onDiagnostic: (entry) => diagnostics.push(entry) }, true);
  const session = await peer.session();
  assert.equal(session.configuration.kind, 'selectable');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'model')!;
  assert.equal(field.fieldKind, 'single_select');
  const optionId = field.options.find((option) => option.optionId !== 'claude-default')!.optionId;
  const caller = new AbortController();
  const selection = session.configuration.applyConfigurationSelection({ signal: caller.signal, selection: { key: field.key,
    expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId } } } as never);
  await until(async () => (await peer.traffic()).some((entry) => entry.in?.includes('"set_model"')));
  caller.abort();
  assert.equal((await selection).status, 'accepted');
  await session.close({ reason: 'shutdown' });
  const settled = () => diagnostics.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled' && entry.operation === 'model');
  await until(() => settled().length > 0, 10000);
  assert.deepEqual(settled().map((entry) => entry.outcome), ['answered']);
});

test('a refused withdrawal is retried for the same queued input at close', async (t) => {
  const cancel = (cancelled: boolean) => ({ type: 'control_response',
    response: { subtype: 'success', request_id: 'recorded-cancel', response: { cancelled } } });
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')], cancel_async_message: [cancel(false), cancel(true)] },
    steps: [{ awaitUser: 'prompt-1' }, { awaitUser: 'steer' }, { write: result('prompt-1', 1) }] }, {}, true);
  const opened = await peer.session();
  const turn = run(opened, 'refused-withdrawal', 'default');
  await until(async () => userFramesIn(await peer.traffic()).length === 1);
  if (opened.steering.kind !== 'supported') return assert.fail('steering is supported');
  const steered = await opened.steering.steerTurn({ turnId: parseAgentTurnId('refused-withdrawal'), parts: [{ type: 'text', text: 'Queued.' }] });
  assert.equal(steered.status, 'delivery_uncertain');
  await turn;
  await opened.close({ reason: 'shutdown' });
  const withdrawals = controlsIn(await peer.traffic(), 'cancel_async_message');
  assert.equal(withdrawals.length, 2);
  assert.deepEqual(withdrawals[0], withdrawals[1]);
});
