// ------------------------------------------------------------------------------------------------
//                controlledWrite.test.ts - Last-moment consent and the serialized Codex request
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';

import { codexControlSchema } from '../src/controlReceipt.js';
import { parseCodexControlReceipt } from '../src/index.js';
import { assertControlFrame, immutableControlFrame } from '../src/node/controls/wire.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { configuration, controls, pair, settings } from './support/controlledPeer.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { controlledObservation, observationThread, readState, turnActivity } from './support/selectionTurn.js';
import { approvedSession, submit, task } from './support/verifiedSession.js';

function priorItem(
  method: 'item/started' | 'item/completed' | 'item/agentMessage/delta',
  threadId: string, turn: { turnId?: string | null } = { turnId: 'prior' },
): CodexAppServerInboundMessage {
  return turnActivity(method, threadId, turn.turnId);
}

function scopedHook(method: 'hook/started' | 'hook/completed', threadId: string, scope: 'thread' | 'turn', nullId: boolean) {
  const run = { id: `${scope}-hook`, scope, eventName: scope === 'turn' ? 'userPromptSubmit' : 'sessionStart' };
  return { method, params: { threadId, run, ...(nullId && { turnId: null }) } };
}

function goalUpdate(threadId: string, tokensUsed: number, envelopeId: string | null = threadId, turnId: string | null = null) {
  const goal = { threadId, objective: 'private-goal', status: 'active', tokensUsed, tokenBudget: 500, timeUsedSeconds: 2 };
  return { method: 'thread/goal/updated', params: { ...(envelopeId !== null && { threadId: envelopeId }), turnId, goal } };
}

function realtimeItem(phase: 'started' | 'completed', threadId: string, content: CodexJsonObject) {
  const item = { id: 'prior-item', realtimeSessionId: 'prior-session', ...content };
  return { method: `thread/realtime/item/${phase}`, params: { threadId, item } };
}

const realtimeInput = { input: 'prior input', input_item_id: 'prior-input', source_event_ids: ['prior-event'] };
const accepted = { ...realtimeInput, type: 'turnInputAccepted', turn_id: 'prior', mode: 'start', handoff_id: 'prior-handoff' };
const promoted = { type: 'bemItemPromoted', turn_id: 'prior', item_id: 'prior-message', presentation: { type: 'wholeItem' } };

const priorSignals = [
  'command approval without turn ID',
  'started item without ID', 'started item with null ID', 'completed item without ID', 'completed item with null ID',
  'delta without ID', 'delta with null ID', 'diff without ID', 'prediction without source ID',
  'execCommandApproval', 'applyPatchApproval', 'thread/closed', 'thread/deleted', 'notLoaded',
  'thread/environment/connected', 'thread/environment/disconnected',
  'thread/readState/changed', 'thread/prediction/updated', 'thread/reverted', 'redacted delta ID', 'long delta ID',
  'turn hook started without ID', 'turn hook started with null ID',
  'turn hook completed without ID', 'turn hook completed with null ID',
  'goal with token usage', 'goal without envelope ID', 'goal with foreign envelope ID',
  'foreign goal with owned envelope ID', 'goal with a turn ID but no usage or envelope owner',
  'started turnInputAccepted', 'completed turnInputAccepted', 'started bemItemPromoted', 'completed bemItemPromoted',
  'completed bemItemPromoted with camelCase fields',
] as const;
const privateActivity = /private-revision|prior\b|\[redacted\]|x{32}|turn-hook|private-goal|peer-message|Progress/u;

test('withdrawal, a stop or a competing turn at final consent records neither a turn write nor a dispatch', async (t) => {
  const events = ['interrupt', 'close', 'running', 'completed', 'terminal only', 'active then idle',
    'item/started', 'item/completed', ...priorSignals] as const;
  // Measure the successful peer's reads up to its first input. Do not depend on how often discovery rechecks consent.
  async function run(withdrawAt?: number, competing?: typeof events[number]) {
    const { approve, adapter, host, peer, instance } = await controls(t);
    const { launch, input } = await approve({ ...pair, collaboration: 'default' });
    const session = await adapter.createSession(input);
    const { interruption } = session;
    assert.equal(interruption.kind, 'supported');
    let stop: Promise<unknown> | undefined;
    let reads = 0;
    const pending = submit(session, {
      onProviderExecutionStarted() {
        host.readApproval = () => {
          if (!peer.writes('turn/start').length && ++reads === withdrawAt) {
            if (!competing) return null;
            if (competing === 'interrupt' || competing === 'close') {
              stop = Promise.resolve(competing === 'interrupt'
                ? interruption.interruptTurn({ turnId: task.turnId, reason: 'user_requested' })
                : session.close({ reason: 'other' }));
              return launch.approval;
            }
            const child = peer.processes.find(entry => entry.purpose === 'session')!;
            const threadId = session.binding.conversationId;
            if (competing === 'active then idle') {
              for (const type of ['active', 'idle']) {
                child.scripted.push({ method: 'thread/status/changed', params: { threadId, status: { type } } });
              }
            } else if (competing === 'running' || competing === 'completed' || competing === 'terminal only') {
              if (competing !== 'terminal only') child.scripted.push({ method: 'turn/started', params: {
                threadId, turn: { id: 'prior', status: 'inProgress' },
              } });
              if (competing !== 'running') child.scripted.push({ method: 'turn/completed', params: {
                threadId, turn: { id: 'prior', status: 'completed' },
              } });
            } else {
              child.scripted.push(priorEvent(competing, threadId));
              if (competing === 'thread/closed' || competing === 'thread/deleted' || competing === 'notLoaded') {
                child.scripted.push({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } });
              }
            }
          }
          return launch.approval;
        };
      },
    });
    if (withdrawAt === undefined) await pending;
    else await assert.rejects(pending);
    if (competing === 'interrupt' || competing === 'close') {
      assert.ok(stop);
      const result = await settleWithin(stop, 'the reentrant stop');
      if (competing === 'interrupt') assert.deepEqual(result, { status: 'canceled' });
    }
    await session.close({ reason: 'other' });
    await instance.dispose();
    peer.assertClosed();
    const receipt = parseCodexControlReceipt(launch.receipt());
    const sent = receipt.observations.some(fact => fact.kind === 'sent' && fact.destination.startsWith('turn/start.'));
    const dispatched = receipt.observations.some(fact => fact.kind === 'dispatch');
    assert.equal(receipt.cleanup, 'confirmed');
    if (competing === 'interrupt') assert.equal(receipt.refusal?.code, 'canceled');
    assert.equal(peer.writes('turn/interrupt').length, 0);
    assert.deepEqual({ sent, dispatched, writes: peer.writes('turn/start').length, send: receipt.send }, withdrawAt === undefined
      ? { sent: true, dispatched: true, writes: 1, send: 'settled' }
      : { sent: false, dispatched: false, writes: 0, send: 'refused' });
    assert.doesNotMatch(JSON.stringify(receipt), privateActivity);
    return reads;
  }
  const reads = await run();
  assert.ok(reads > 0);
  await run(reads);
  for (const event of events) {
    await t.test(event, async () => { await run(reads, event); });
  }
});

const priorEvents = [
  'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta', 'turn/diff/updated', 'hook/started',
  'item/commandExecution/requestApproval', ...priorSignals,
] as const;

function priorEvent(method: typeof priorEvents[number], threadId: string): CodexAppServerInboundMessage {
  const params = { threadId, turnId: 'prior' };
  switch (method) {
    case 'execCommandApproval': return { id: 'prior-command', method, params: {
      conversationId: threadId, callId: 'prior-command-call', command: ['ls'], cwd: '/prior', parsedCmd: [],
    } };
    case 'applyPatchApproval': return { id: 'prior-patch', method, params: {
      conversationId: threadId, callId: 'prior-patch-call', fileChanges: { 'prior.txt': { type: 'add', content: 'prior output' } },
    } };
    case 'thread/closed':
    case 'thread/deleted': return { method, params: { threadId } };
    case 'thread/environment/connected':
    case 'thread/environment/disconnected': return { method, params: { threadId, environmentId: 'prior-executor' } };
    case 'notLoaded': return { method: 'thread/status/changed', params: { threadId, status: { type: 'notLoaded' } } };
    case 'turn/completed': return { method, params: { threadId, turn: { id: 'prior', status: 'completed' } } };
    case 'turn/diff/updated': return { method, params: { ...params, diff: 'prior diff' } };
    case 'diff without ID': return { method: 'turn/diff/updated', params: { threadId, diff: 'prior diff' } };
    case 'prediction without source ID': return turnActivity('thread/prediction/updated', threadId, undefined);
    case 'thread/readState/changed':
    case 'thread/prediction/updated': return turnActivity(method, threadId, 'prior');
    case 'thread/reverted': return { method, params: { threadId } };
    case 'started item without ID': return priorItem('item/started', threadId, {});
    case 'started item with null ID': return priorItem('item/started', threadId, { turnId: null });
    case 'completed item without ID': return priorItem('item/completed', threadId, {});
    case 'completed item with null ID': return priorItem('item/completed', threadId, { turnId: null });
    case 'delta without ID': return priorItem('item/agentMessage/delta', threadId, {});
    case 'delta with null ID': return priorItem('item/agentMessage/delta', threadId, { turnId: null });
    case 'redacted delta ID': return priorItem('item/agentMessage/delta', threadId, { turnId: '[redacted]' });
    case 'long delta ID': return priorItem('item/agentMessage/delta', threadId, { turnId: 'x'.repeat(513) });
    case 'hook/started': return { method, params: { ...params, run: { id: 'prior-hook' } } };
    case 'turn hook started without ID': return scopedHook('hook/started', threadId, 'turn', false);
    case 'turn hook started with null ID': return scopedHook('hook/started', threadId, 'turn', true);
    case 'turn hook completed without ID': return scopedHook('hook/completed', threadId, 'turn', false);
    case 'turn hook completed with null ID': return scopedHook('hook/completed', threadId, 'turn', true);
    case 'goal with token usage': return goalUpdate(threadId, 1);
    case 'goal without envelope ID': return goalUpdate(threadId, 12, null);
    case 'goal with foreign envelope ID': return goalUpdate(threadId, 12, 'prior-foreign');
    case 'foreign goal with owned envelope ID': return goalUpdate('prior-foreign', 12, threadId);
    case 'goal with a turn ID but no usage or envelope owner': return goalUpdate(threadId, 0, null, 'prior');
    case 'started turnInputAccepted': return realtimeItem('started', threadId, accepted);
    case 'completed turnInputAccepted': return realtimeItem('completed', threadId, accepted);
    case 'started bemItemPromoted': return realtimeItem('started', threadId, promoted);
    case 'completed bemItemPromoted': return realtimeItem('completed', threadId, promoted);
    case 'completed bemItemPromoted with camelCase fields': return realtimeItem('completed', threadId, {
      type: promoted.type, turnId: 'prior', itemId: 'prior-message', presentation: promoted.presentation,
    });
    case 'command approval without turn ID':
      return { id: 'prior-missing', method: 'item/commandExecution/requestApproval',
        params: { threadId, itemId: 'prior-item', command: 'pnpm test' } };
    case 'item/commandExecution/requestApproval':
      return { id: 'request', method, params: { ...params, itemId: 'prior-item', command: 'pnpm test' } };
    default: return priorItem(method, threadId);
  }
}

for (const method of priorEvents) {
  test(`${method} before binding disproves freshness even after idle`, async t => {
    const run = await controls(t, { beforeOpening: (_, threadId) => [
      priorEvent(method, threadId), { method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } },
    ] });
    const { launch, input } = await run.approve();
    await assert.rejects(async () => run.adapter.createSession(input));
    await run.instance.dispose();
    run.peer.assertClosed();
    assert.equal(launch.receipt().cleanup, 'confirmed');
    assert.equal(run.peer.writes('turn/start').length, 0);
    assert.equal(launch.receipt().send, 'refused');
    assert.equal(launch.receipt().ids.turnId, undefined);
    assert.doesNotMatch(JSON.stringify(launch.receipt()), privateActivity);
  });
}

test('unrelated items, idle goals and startup hooks preserve a fresh opening', async t => {
  const startup = (threadId: string): CodexAppServerInboundMessage[] => [
    priorItem('item/started', 'another-thread'), priorItem('item/completed', 'another-thread'),
    readState(threadId, null), readState(threadId, { type: 'threadStart' }),
    goalUpdate(threadId, 0), goalUpdate(threadId, 0, null),
    realtimeItem('started', threadId, { type: 'realtimeSessionStarted' }),
    realtimeItem('started', threadId, { type: 'transcriptSegment', role: 'user', text: 'prior speech' }),
    realtimeItem('completed', threadId, { type: 'frame', channels: { voice_transcript: { role: 'user', text: 'prior speech' } } }),
    realtimeItem('completed', threadId, { ...realtimeInput, type: 'sessionInputSaved', reason: 'chunk' }),
    realtimeItem('completed', threadId, { type: 'realtimeSessionClosed', outcome: 'ended' }),
    ...priorSignals.map(signal => priorEvent(signal, 'another-thread')),
    { method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } },
    { method: 'hook/started', params: { threadId, turnId: null, run: { id: 'userStart', eventName: 'sessionStart' } } },
    { method: 'hook/completed', params: { threadId, run: { id: 'agentStart', eventName: 'sessionStart' } } },
    scopedHook('hook/started', threadId, 'thread', false), scopedHook('hook/completed', threadId, 'thread', true),
    { id: 'standalone', method: 'mcpServer/elicitation/request', params: {
      threadId, turnId: null, serverName: 'tickets', mode: 'form', message: 'Create the ticket?',
      requestedSchema: { type: 'object', properties: { title: { type: 'string' } } },
    } },
    { method: 'item/futureNotice', params: { threadId } },
    { method: 'future/notice', params: { threadId, turnId: 'unknown' } },
  ];
  const run = await controls(t, { beforeOpening: (_, threadId) => startup(threadId) });
  const { input, launch } = await run.approve();
  const session = await run.adapter.createSession(input);
  const child = run.peer.processes.find(entry => entry.purpose === 'session')!.scripted;
  for (const frame of startup(session.binding.conversationId)) child.push(frame);
  await submit(session, { interactionMode: launch.interactionMode });
  await session.close({ reason: 'other' });
  assert.equal(launch.receipt().terminal, 'completed');
  assert.doesNotMatch(JSON.stringify(launch.receipt()), privateActivity);
  assert.equal(run.peer.writes('turn/start').length, 1);
});

test('only the fresh opening guard budgets candidate threads for prior items', async t => {
  const beforeOpening = () => Array.from({ length: 65 }, (_, id) => priorItem('item/completed', `candidate-${id}`));
  const run = await controls(t, { beforeOpening });
  const { input } = await run.approve();
  await assert.rejects(async () => run.adapter.createSession(input));
  assert.equal(run.peer.writes('turn/start').length, 0);

  const { session, peer } = await approvedSession(t, {
    beforeOpening: (_, threadId) => [...beforeOpening(), priorItem('item/completed', threadId),
      priorItem('item/agentMessage/delta', threadId, {}),
      realtimeItem('started', threadId, accepted), realtimeItem('completed', threadId, promoted)],
  });
  await submit(session);
  await session.close({ reason: 'other' });
  assert.equal(peer.writes('turn/start').length, 1);
});

test('live progress can disprove attribution without becoming a turn boundary', () => {
  const { threadId, turnId } = observationThread;
  const foreign = { threadId, turnId: 'prior' };
  const cases: [CodexAppServerInboundMessage, 'ambiguous_turn' | 'protected' | 'reported'][] = [
    [priorEvent('turn/diff/updated', threadId), 'ambiguous_turn'],
    [{ method: 'turn/plan/updated', params: { ...foreign, plan: [] } }, 'ambiguous_turn'],
    [{ method: 'thread/tokenUsage/updated', params: foreign }, 'ambiguous_turn'],
    [priorEvent('thread/prediction/updated', threadId), 'ambiguous_turn'],
    [priorEvent('prediction without source ID', threadId), 'ambiguous_turn'],
    [turnActivity('thread/prediction/updated', threadId, '[redacted]'), 'protected'],
    [turnActivity('thread/prediction/updated', threadId, turnId), 'reported'],
    [priorEvent('thread/prediction/updated', 'child'), 'reported'],
    [priorEvent('thread/readState/changed', threadId), 'ambiguous_turn'],
    [readState(threadId, { type: 'turn' }), 'ambiguous_turn'],
    [readState(threadId, { type: 'threadStart' }), 'reported'],
    [readState(threadId, null), 'reported'],
    [turnActivity('thread/readState/changed', threadId, turnId), 'reported'],
    [priorEvent('thread/readState/changed', 'child'), 'reported'],
    [priorEvent('hook/started', threadId), 'ambiguous_turn'],
    [goalUpdate(threadId, 1, threadId, 'prior'), 'ambiguous_turn'],
    [goalUpdate(threadId, 1, 'child', 'prior'), 'ambiguous_turn'],
    [priorEvent('started item without ID', threadId), 'ambiguous_turn'],
    [priorEvent('delta with null ID', threadId), 'ambiguous_turn'],
    [priorEvent('redacted delta ID', threadId), 'protected'],
    [priorEvent('long delta ID', threadId), 'protected'],
    [realtimeItem('started', threadId, accepted), 'ambiguous_turn'],
    [realtimeItem('completed', threadId, promoted), 'ambiguous_turn'],
    [priorEvent('completed bemItemPromoted with camelCase fields', threadId), 'ambiguous_turn'],
    [realtimeItem('started', threadId, { ...accepted, turn_id: turnId, turnId: 'prior' }), 'ambiguous_turn'],
    [realtimeItem('started', threadId, { ...accepted, turn_id: turnId }), 'reported'],
    [realtimeItem('completed', threadId, { ...promoted, turn_id: turnId }), 'reported'],
    [realtimeItem('completed', threadId, { type: 'realtimeSessionClosed', outcome: 'ended' }), 'reported'],
    [realtimeItem('started', 'child', accepted), 'reported'],
    [goalUpdate(threadId, 1), 'reported'],
    [scopedHook('hook/completed', threadId, 'thread', true), 'reported'],
    [{ method: 'item/futureNotice', params: foreign }, 'reported'],
  ];
  for (const [event, expected] of cases) {
    const run = controlledObservation();
    const label = JSON.stringify(event);
    run.dispatch();
    run.update({ model: 'chosen', modelProvider: 'openai', effort: 'low' });
    run.watch.received(event);
    run.reply();
    assert.equal(run.invalidated(), expected !== 'reported', label);
    run.boundary('turn/completed');
    const { legacy, receipt, reports } = run.finish();
    if (expected === 'reported') {
      assert.equal(legacy.kind, 'reported', label);
      assert.equal(receipt.invalidation, undefined, label);
    } else {
      assert.deepEqual(legacy, { kind: 'unavailable', reason: expected }, label);
      assert.equal(receipt.invalidation?.code, expected === 'protected' ? 'incomplete' : 'ambiguous', label);
      assert.deepEqual(reports, [], label);
      assert.deepEqual(receipt.ids, { sessionId: threadId }, label);
    }
    assert.doesNotMatch(JSON.stringify(receipt), privateActivity);
  }
});

function partial(threadId: string, threadSettings: CodexJsonObject) {
  return { method: 'thread/settings/updated', params: { threadId, threadSettings } };
}

for (const [field, changed, original] of [
  ['approvalPolicy', 'never', 'on-request'], ['approvalsReviewer', 'auto_review', 'user'],
] as const) {
  test(`an inherited ${field} must remain on the approved menu`, async t => {
    const run = await controls(t, {
      opening: { [field]: changed },
      reads: { 'configRequirements/read': () => ({ result: { requirements: {
        allowedApprovalPolicies: ['on-request'], allowedApprovalsReviewers: ['user'],
      } } }) },
    });
    const { input, launch } = await run.approve(pair);
    await assert.rejects(async () => run.adapter.createSession(input));
    assert.equal(launch.receipt().refusal?.field, field);
    assert.equal(run.peer.writes('turn/start').length, 0);
  });

  for (const stage of ['before reply', 'restored before reply', 'rechecking after reply'] as const) {
    test(`inherited ${field} drift ${stage} prevents input`, async t => {
      let waiting: string | undefined;
      let injected = false;
      const run = await controls(t, {
        beforeOpening(_, id) {
          if (stage === 'rechecking after reply') {
            waiting = id;
            return [];
          }
          injected = true;
          const frames = [partial(id, { [field]: changed }), partial(id, { effort: 'low' })];
          if (stage === 'restored before reply') frames.push(partial(id, { [field]: original }));
          return frames;
        },
        reads: { 'config/read': () => {
          const id = waiting;
          if (!id) return configuration();
          waiting = undefined;
          injected = true;
          return { ...configuration(), before: [partial(id, { [field]: changed }), partial(id, { [field]: original })] };
        } },
      });
      const { input, launch } = await run.approve(pair);
      await assert.rejects(async () => run.adapter.createSession(input));
      assert.ok(injected);
      assert.equal(run.peer.writes('thread/start').length, 1);
      assert.equal(run.peer.writes('turn/start').length, 0);
      assert.equal(parseCodexControlReceipt(launch.receipt()).send, 'refused');
    });
  }
}

test('consistent partial approval defaults admit one turn and unrelated changes have no authority', async t => {
  const run = await controls(t, {
    beforeOpening: (_, id) => [
      partial(id, { approvalPolicy: 'on-request' }), partial('other', { approvalPolicy: 'never' }),
      partial(id, { approvalsReviewer: 'auto_review' }), partial('other', { approvalsReviewer: 'user' }),
      partial('other', { approvalPolicy: 'on-request' }), partial(id, { effort: 'low' }),
    ],
    opening: { approvalsReviewer: 'auto_review' },
    turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { approvalsReviewer: 'auto_review' })] }),
  });
  const { receipt } = await run.execute(pair);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.invalidation, undefined);
  assert.equal(run.peer.writes('turn/start').length, 1);
  for (const method of ['thread/start', 'turn/start']) {
    const { params } = run.peer.writes(method)[0]!;
    assert.ok(!Object.hasOwn(params!, 'approvalPolicy') && !Object.hasOwn(params!, 'approvalsReviewer'));
  }
});

test('the admitted frame detaches and freezes nested wire values before the last consent read', () => {
  const settings = { model: pair.model, reasoning_effort: pair.reasoningEffort, developer_instructions: null };
  const params = { collaborationMode: { mode: 'default', settings }, input: [{ type: 'text', text: 'Continue.' }] };
  const request = { id: '1', method: 'turn/start', params };
  const expected = JSON.stringify(request);
  const frame = immutableControlFrame(request);
  settings.reasoning_effort = 'high';
  params.input.push({ type: 'text', text: 'Late addition' });
  assert.equal(JSON.stringify(frame), expected);
  assert.ok(Object.isFrozen(frame));
  assert.ok(Object.isFrozen(frame.params?.input));
  assert.ok(Object.isFrozen(frame.params?.collaborationMode));
});

test('the workspace-write opening guard rejects even a cwd equal to the approved process directory', async (t) => {
  const run = await controls(t);
  const choice = await run.choose({
    ...pair, access: { kind: 'sandbox', mode: 'workspace-write' }, approvalPolicy: 'on-request', approvalsReviewer: 'user',
  }, ['access']);
  const result = run.controller.prepare(choice);
  assert.equal(result.kind, 'ready');
  run.approvals.set(choice.sessionId, result.launch.approval);
  const { selection, runtime, revision, scope, expiresAtMs } = result.launch.proposal;
  const observer = createControlReceipt(codexControlSchema, {
    proposalRevision: revision, launchId: 'opening', runtime, selection,
  });
  const binding = {
    ...scope, selection, expiresAtMs, menu: choice.discovery.menu, observer, check() {}, reserveSend: observer.dispatch,
  };
  const params = {
    serviceName: 'fixture', model: pair.model, sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  };
  const opening = immutableControlFrame({ id: '1', method: 'thread/start', params });
  assertControlFrame(binding, opening.method, opening.params);
  const changed = immutableControlFrame({ ...opening, params: { ...params, cwd: run.workingDirectory } });
  assert.throws(() => assertControlFrame(binding, changed.method, changed.params), (error: unknown) =>
    error instanceof ControlError && error.reason.phase === 'open' && error.reason.code === 'mismatch');
});

for (const extra of ['none', 'root', 'network', 'parent'] as const) {
  test(`trusted workspace-write checks resolved permission boundaries (${extra})`, async (t) => {
    const sandbox = {
      type: 'workspaceWrite', networkAccess: extra === 'network',
      writableRoots: extra === 'root' ? ['/private-fixture'] : [], excludeSlashTmp: false, excludeTmpdirEnvVar: false,
    };
    const activePermissionProfile = { id: ':workspace', extends: extra === 'parent' ? ':other' : null };
    const run = await controls(t, {
      reads: { 'config/read': ({ params }) => configuration({ values: {
        projects: { [String(params.cwd)]: { trust_level: 'trusted' } },
      } }) },
      opening: { sandbox, activePermissionProfile },
      turn: ({ threadId }) => ({ afterReceipt: [settings(threadId, { sandboxPolicy: sandbox, activePermissionProfile })] }),
    });
    const { input, launch } = await run.approve({ ...pair, access: { kind: 'sandbox', mode: 'workspace-write' } }, ['access']);
    if (extra === 'none') {
      const session = await run.adapter.createSession(input);
      await submit(session);
      await session.close({ reason: 'other' });
      assert.equal(launch.receipt().terminal, 'completed');
      assert.equal(run.peer.writes('turn/start').length, 1);
      assert.equal(run.peer.writes('turn/start')[0]?.params?.sandboxPolicy, undefined);
    } else {
      await assert.rejects(async () => run.adapter.createSession(input));
      assert.equal(launch.receipt().refusal?.field, 'access');
      assert.equal(run.peer.writes('turn/start').length, 0);
    }
    assert.equal(run.peer.writes('thread/start')[0]?.params?.sandbox, 'workspace-write');
    assert.doesNotMatch(JSON.stringify(launch.receipt()), /private-fixture|:other/u);
  });
}

test('parallel owners using the same host session ID retain independent approved efforts', async (t) => {
  const left = await controls(t);
  const right = await controls(t, { turn: ({ threadId }) => ({
    afterReceipt: [settings(threadId, { effort: 'future' })],
  }) });
  const outcomes = await Promise.all([left.execute(), right.execute({ ...pair, reasoningEffort: 'future' })]);
  assert.deepEqual([left, right].map(({ peer }) => peer.writes('turn/start').map(({ params }) => params?.effort)),
    [['low'], ['future']]);
  assert.deepEqual(outcomes.map(({ receipt }) => receipt.fields.find((row) => row.field === 'reasoningEffort')?.outcome),
    ['matched', 'matched']);
});
