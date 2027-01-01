// ------------------------------------------------------------------------------------------------
//                controlledRequests.test.ts - One controlled Grok turn with a pending native decision
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { GROK_BUILD_PROVIDER_KEY, parseGrokBuildControlReceipt } from '../src/index.js';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '../src/node/index.js';
import { createScriptedGrokBuildProcess, grokBuildConfigOption, type GrokBuildJson, type GrokBuildPeerTurn } from '../src/testing/index.js';
import { done, grokAnswers, select } from './support/grokBuildRequestTestSupport.js';

type Fault = 'none' | 'revoked' | 'authority' | 'withdrawn' | 'callback' | 'queued' | 'aborted'
  | 'prompt-match' | 'prompt-empty' | 'prompt-drift' | 'prompt-meta-drift' | 'legacy-drift' | 'queue-drift'
  | 'model-drift' | 'ownership-drift' | 'catalog-drift' | 'permission-drift' | 'related'
  | 'nested-workspace' | 'nested-permission' | 'nested-foreign' | 'nested-match' | 'global-catalog';

type PromptScript = (turn: GrokBuildPeerTurn, primary: string, whilePending: (fn: () => void, timing?: 'queued') => void) => Promise<void>;

async function run(t: TestContext, fault: Fault, optionId: string, script?: PromptScript) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'grok-controlled-answer-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const homePath = join(root, 'state');
  const workingDirectory = join(root, 'trial');
  mkdirSync(homePath);
  mkdirSync(workingDirectory);
  const binaryPath = join(root, 'grok');
  writeFileSync(binaryPath, `#!/bin/sh
case "$*" in
  --version) echo 'grok 2.0.31 (6601fc1d2a9d, public 1.0.122) [unified]' ;;
  --help) echo '  --permission-mode <MODE>
       Permission mode [possible values: default, acceptEdits, auto, dontAsk, bypassPermissions, plan]' ;;
  'agent --help') echo '   --no-leader' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const reservationId = randomUUID();
  const model = 'grok-test';
  const configOptions = [grokBuildConfigOption('model', model)];
  const nestedCatalog = fault.startsWith('nested-');
  const explicitMode = fault === 'permission-drift' || fault === 'related' || nestedCatalog;
  let notifyWhilePending: (() => void) | undefined;
  let notifyWhileQueued: (() => void) | undefined;
  const peer = createScriptedGrokBuildProcess({
    initialize: {
      protocolVersion: 1, _meta: { agentVersion: '2.0.31' }, authMethods: [{ id: 'cached_token', name: 'Login' }],
      agentCapabilities: { sessionCapabilities: { close: {} } },
    },
    onRequest({ method, params }): GrokBuildJson | undefined {
      const input = params as { _meta: { sessionId: string }; sessionId: string };
      switch (method) {
        case '_x.ai/auth/info': return { methodId: 'cached_token', principalId: 'scripted' };
        case 'session/new': return { sessionId: input._meta.sessionId, configOptions };
        case '_x.ai/session/info': return { sessionId: input.sessionId, cwd: workingDirectory,
          context: { toolCallCount: 0 }, turnIndex: 0, model };
        case '_x.ai/models/list': return { currentModelId: model, availableModels: [{ modelId: model, name: model }] };
        case 'session/set_config_option': return { configOptions };
        case 'session/close': return {};
      }
    },
    async onPrompt(turn) {
      if (script) {
        await script(turn, reservationId, (fn, timing) => {
          if (timing === 'queued') notifyWhileQueued = fn;
          else notifyWhilePending = fn;
        });
        return done(turn);
      }
      const native = { sessionId: reservationId };
      if (fault === 'prompt-drift' || fault === 'prompt-meta-drift' || fault === 'legacy-drift' || fault === 'queue-drift'
        || fault === 'prompt-match' || fault === 'prompt-empty') {
        notifyWhilePending = () => {
          const id = fault === 'prompt-empty' ? null : turn.promptId;
          turn.notify('session/update', { ...native,
            runningPromptId: fault === 'prompt-drift' ? 'another-prompt' : id,
            update: { sessionUpdate: 'session_info_update',
              _meta: { 'x.ai/runningPromptId': fault === 'prompt-meta-drift' ? 'another-prompt' : id,
                'x.ai/sessionConfig': { turnIndex: 1, runningPromptId: fault === 'legacy-drift' ? 'another-prompt' : id } } },
          });
          if (id === null) turn.notify('_x.ai/queue/changed', { ...native, entries: [], runningPromptId: null });
          turn.notify('_x.ai/queue/changed', { ...native, entries: [],
            ...(id && { runningKind: 'prompt', runningPromptId: fault === 'queue-drift' ? 'another-prompt' : id }),
          });
        };
      }
      if (fault === 'related') {
        const child = { sessionId: randomUUID(), cwd: '/child' };
        turn.notify('session/update', { ...native, update: {
          sessionUpdate: 'session_info_update', _meta: { 'x.ai/runningPromptId': turn.promptId },
        } });
        turn.notify('_x.ai/session_notification', { ...native, update: {
          sessionUpdate: 'subagent_spawned', parent_session_id: reservationId, child_session_id: child.sessionId,
        } });
        turn.notify('session/update', { sessionId: child.sessionId, update: {
          sessionUpdate: 'session_info_update', runningPromptId: 'child-prompt', _meta: { 'x.ai/sessionDetail': child },
        } });
        turn.notify('_x.ai/queue/changed', { sessionId: child.sessionId, entries: [], runningKind: 'prompt', runningPromptId: 'child-prompt' });
        turn.notify('session/update', { ...native, update: {
          sessionUpdate: 'tool_call', toolCallId: 'edit-1', title: 'Edit', rawInput: child, _meta: { cwd: '/tool' },
        } });
      }
      if (fault === 'ownership-drift') notifyWhilePending = () => turn.notify('session/update', {
        ...native, update: { sessionUpdate: 'session_info_update', _meta: { 'x.ai/sessionDetail': { sessionId: randomUUID() } } },
      });
      if (fault === 'catalog-drift' || explicitMode || fault === 'global-catalog') notifyWhilePending = () => {
        const catalog = { currentModelId: model, availableModels: [{ modelId: model, name: model, _meta: { cwd: '/catalog' } }] };
        if (fault === 'global-catalog') return turn.notify('_x.ai/models/update', { result: catalog });
        const detail = {
          sessionId: fault === 'nested-foreign' ? randomUUID() : reservationId,
          cwd: fault === 'catalog-drift' || fault === 'nested-workspace' ? '/other' : workingDirectory,
          permissionMode: fault === 'permission-drift' || fault === 'nested-permission' ? 'bypassPermissions' : 'default',
        };
        turn.notify('_x.ai/models/update', {
          ...(!nestedCatalog && native), result: { ...catalog, _meta: { 'x.ai/sessionDetail': detail } },
        });
      };
      if (fault === 'model-drift') turn.notify('_x.ai/session_notification', {
        ...native, _meta: { 'x.ai/sessionDetail': { currentModelId: 'other' } },
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Still running.' } },
      });
      if (optionId === 'question') {
        await turn.request('_x.ai/ask_user_question', { ...native, questions: [{ question: 'What color?' }] });
      } else if (optionId === 'approve' || optionId === 'abandon') {
        await turn.request('_x.ai/exit_plan_mode', { ...native, planContent: 'Make a change.' });
      } else if (optionId === 'trust' || optionId === 'reject') {
        await turn.request('_x.ai/folder_trust/request', { ...native,
          cwd: workingDirectory, workspace: workingDirectory, configKinds: ['hooks'],
        });
      } else await turn.request('session/request_permission', {
        sessionId: reservationId, toolCall: { toolCallId: 'edit-1', title: 'Edit', kind: 'edit' },
        options: [
          { optionId: 'reject-once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Deny', kind: 'reject_once' },
          { optionId: 'never', name: 'Remember denial', kind: 'reject_always' },
        ],
      }, { acknowledge: false });
      return done(turn);
    },
  });
  const instanceId = parseAgentInstanceId('controlled-grok');
  const sessionId = parseAgentSessionId('controlled-answer');
  let approval: ReturnType<GrokBuildControlledProviderOptions['readApproval']> = null;
  let authority = 'first';
  let duringApproval: (() => void) | undefined;
  const provider = createGrokBuildControlledProvider({
    version: 1, env: { HOME: root }, binaryPath, homePath, clientInfo: { name: 'test', version: '1' },
    credentials: 'harness-login', readAuthority: () => authority,
    readApproval() { duringApproval?.(); return approval; }, processFactory: peer.processFactory,
  });
  const instance = await provider.driver.materialize({ instanceId, providerKey: GROK_BUILD_PROVIDER_KEY, driverConfiguration: {} });
  const discovery = await provider.discover({ instanceId, workingDirectory });
  assert.equal(discovery.kind, 'available');
  const prepared = provider.prepare({ discovery, sessionId, expiresAtMs: Date.now() + 30_000,
    selection: { reservationId, model, ...(explicitMode && { permissionMode: 'default' as const }) },
  });
  assert.equal(prepared.kind, 'ready');
  const { launch } = prepared;
  approval = launch.approval;
  const session = await instance.adapter.createSession({
    workingDirectory, sessionId, configuration: launch.sessionConfiguration, onBindingCreated() {},
  });
  const turn = session.startTurn({
    parts: [{ type: 'text', text: 'Request a decision.' }], turnId: parseAgentTurnId('decision'), interactionMode: launch.interactionMode,
  });
  const outcomes = [];
  const events = [];
  const usage = [];
  let text = '';
  try {
    for await (const output of turn.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event.type);
      if (output.event.type === 'content.delta') text += output.event.payload.delta;
      if (output.event.type === 'usage.observed' && output.event.payload.measurement.kind === 'snapshot') {
        usage.push(output.event.payload.measurement.counters);
      }
      if (output.event.type !== 'request.opened') continue;
      assert.equal(launch.receipt().send, 'dispatched');
      const { request } = output.event.payload;
      const controller = new AbortController();
      if (fault === 'revoked') launch.revoke();
      if (fault === 'withdrawn') approval = null;
      if (fault === 'authority') authority = 'changed';
      if (fault === 'callback') duringApproval = () => launch.revoke();
      if (notifyWhilePending) {
        notifyWhilePending();
        notifyWhilePending = undefined;
        await new Promise(resolve => setImmediate(resolve));
      }
      const resolution = request.requestKind === 'elicitation' ? {
        requestKind: 'elicitation', disposition: 'answered', requestId: request.requestId,
        answers: [{ kind: 'text', fieldId: request.fields[0]!.fieldId, value: 'red' }],
      } as const : optionId === 'cancel'
        ? { requestKind: 'approval', disposition: 'canceled', requestId: request.requestId } as const : select(request, optionId);
      const answer = turn.resolveRequest({ resolution, signal: controller.signal });
      if (notifyWhileQueued) {
        queueMicrotask(notifyWhileQueued);
        notifyWhileQueued = undefined;
      }
      if (fault === 'queued') queueMicrotask(launch.revoke);
      if (fault === 'aborted') queueMicrotask(() => controller.abort());
      outcomes.push((await answer).status);
    }
  } finally {
    await session.close({ reason: 'shutdown' });
    await instance.dispose();
  }
  const receipt = parseGrokBuildControlReceipt(launch.receipt());
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.ok(receipt.observations.some(fact => fact.kind === 'reported' && fact.field === 'promptResult' && fact.value === 'end_turn'));
  assert.ok(receipt.observations.some(fact => fact.kind === 'reported' && fact.field === 'promptUsage'));
  assert.equal(peer.terminations.length, 2);
  assert.equal(peer.received.filter(message => message.method === 'session/close').length, 2);
  assert.equal(peer.received.filter(message => message.method === 'session/prompt').length, 1);
  assert.equal(events.filter(event => event === 'turn.completed').length, 1);
  return { outcomes, events, text, usage, receipt, answers: grokAnswers(peer.received) };
}

for (const fault of ['revoked', 'authority', 'withdrawn', 'callback', 'queued'] as const) {
  test(`controlled pending permission never writes a grant after consent loss — ${fault}`, { timeout: 6_000 }, async t => {
    const result = await run(t, fault, 'reject-once');
    assert.deepEqual(result.outcomes, ['rejected']);
    assert.deepEqual(result.answers, fault === 'queued'
      ? [{ code: -32800, message: 'Request cancelled' }] : [{ outcome: { outcome: 'cancelled' } }]);
    assert.ok(result.receipt.invalidation);
    assert.equal(result.events.filter(event => event === 'request.unavailable').length, 1);
  });
}

test('valid consent permits exactly one positive response under its native option ID', { timeout: 6_000 }, async t => {
  const result = await run(t, 'none', 'reject-once');
  assert.deepEqual(result.outcomes, ['delivered']);
  assert.deepEqual(result.answers, [{ outcome: { outcome: 'selected', optionId: 'reject-once' } }]);
  assert.equal(result.receipt.invalidation, undefined);
});

test('a contradictory primary header blocks a grant while the same prompt drains to completion', { timeout: 6_000 }, async t => {
  const result = await run(t, 'model-drift', 'reject-once');
  assert.deepEqual(result.outcomes, ['rejected']);
  assert.deepEqual(result.answers, [{ outcome: { outcome: 'cancelled' } }]);
  assert.equal(result.receipt.invalidation?.field, 'model');
  assert.equal(result.receipt.fields.find(field => field.field === 'model')?.outcome, 'mismatch');
});

for (const fault of ['prompt-match', 'prompt-empty', 'nested-match', 'global-catalog'] as const) {
  test(`a compatible active prompt report permits the pending grant — ${fault}`, { timeout: 6_000 }, async t => {
    const result = await run(t, fault, 'reject-once');
    assert.equal(result.receipt.ids.turnId, 'agenai-turn-decision');
    assert.deepEqual(result.outcomes, ['delivered']);
    assert.deepEqual(result.answers, [{ outcome: { outcome: 'selected', optionId: 'reject-once' } }]);
    assert.equal(result.receipt.invalidation, undefined);
  });
}

for (const fault of ['ownership-drift', 'catalog-drift', 'permission-drift', 'nested-workspace', 'nested-permission', 'nested-foreign',
  'prompt-drift', 'prompt-meta-drift', 'legacy-drift', 'queue-drift'] as const) {
  test(`late session conflict blocks a pending grant without losing settlement — ${fault}`, { timeout: 6_000 }, async t => {
    const result = await run(t, fault, 'reject-once');
    assert.deepEqual(result.outcomes, ['rejected']);
    assert.deepEqual(result.answers, [{ outcome: { outcome: 'cancelled' } }]);
    assert.equal(result.receipt.invalidation?.code, 'mismatch');
    assert.doesNotMatch(JSON.stringify(result.receipt), /another-prompt/u);
    if (fault === 'permission-drift' || fault === 'nested-permission') assert.equal(result.receipt.invalidation?.field, 'permissionMode');
  });
}

test('late ownership checks leave child session and tool workspaces independent', { timeout: 6_000 }, async t => {
  const result = await run(t, 'related', 'reject-once');
  assert.deepEqual(result.outcomes, ['delivered']);
  assert.deepEqual(result.answers, [{ outcome: { outcome: 'selected', optionId: 'reject-once' } }]);
  assert.equal(result.receipt.invalidation, undefined);
  assert.equal(result.receipt.fields.find(field => field.field === 'permissionMode')?.outcome, 'unavailable');
});

function spawn(turn: GrokBuildPeerTurn, parent: string, child: string, prompt?: string, envelopePrompt?: string) {
  turn.notify('_x.ai/session_notification', { sessionId: parent, ...(envelopePrompt && { _meta: { promptId: envelopePrompt } }), update: {
    sessionUpdate: 'subagent_spawned', subagent_id: child, parent_session_id: parent, child_session_id: child,
    ...(prompt !== undefined && { parent_prompt_id: prompt }),
  } });
}

// The parent routes child decisions by x.ai/requestingSessionId (v1.0.77/subagent-permission.json).
function ask(turn: GrokBuildPeerTurn, sessionId: string, {
  requestingSessionId, toolCallId = randomUUID(), promptId,
}: { requestingSessionId?: string; toolCallId?: string; promptId?: string }) {
  return turn.request('session/request_permission', {
    sessionId, ...(promptId && { _meta: { promptId } }), toolCall: { toolCallId, title: 'Edit', kind: 'edit',
      ...(requestingSessionId && { _meta: { 'x.ai/requestingSessionId': requestingSessionId } }) },
    options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }],
  }, { acknowledge: false });
}

function completion(promptId: string, modelCalls: number) {
  return { sessionUpdate: 'turn_completed', prompt_id: promptId, stop_reason: 'end_turn',
    usage: { inputTokens: 3, outputTokens: 2, modelCalls, modelUsage: { 'grok-test': {} } } };
}

for (const [frame, decision] of [
  ['message', 'yes'], ['completion', 'yes'], ['completion', 'no'], ['completion', 'cancel'],
  ['params._meta.prompt_id', 'yes'], ['params._meta.prompt_id', 'no'],
  ['update._meta.prompt_id', 'yes'], ['update._meta.prompt_id', 'no'],
  ['tool_call', 'yes'], ['tool_call', 'no'], ['tool_call_update', 'yes'], ['tool_call_update', 'no'],
  ['pending_interaction', 'yes'], ['pending_interaction', 'no'], ['interaction_resolved', 'yes'], ['interaction_resolved', 'no'],
  ['prompt_complete', 'no'], ['promptId', 'yes'], ['prompt_id', 'yes'],
] as const) {
  test(`controlled prompt attribution during a pending decision — ${frame}, ${decision}`, { timeout: 6_000 }, async t => {
    const conflict = frame !== 'promptId' && frame !== 'prompt_id';
    const interaction = frame === 'pending_interaction' || frame === 'interaction_resolved';
    const otherTool = interaction || frame === 'tool_call' || frame === 'tool_call_update';
    const result = await run(t, 'none', decision, async (turn, sessionId, whilePending) => {
      const content = (text: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
      whilePending(() => {
        if (frame === 'prompt_complete') turn.notify('_x.ai/session/prompt_complete', {
          sessionId, _meta: { promptId: 'background' }, promptId: turn.promptId, stopReason: 'end_turn', agentResult: null,
        });
        else if (frame === 'completion' || frame === 'params._meta.prompt_id' || frame === 'update._meta.prompt_id') {
          const claim = { _meta: { [frame === 'completion' ? 'promptId' : 'prompt_id']: 'background' } };
          const nested = frame === 'update._meta.prompt_id';
          turn.notify('_x.ai/session_notification', {
            sessionId, ...(!nested && claim), update: { ...completion(turn.promptId, 99), ...(nested && claim) },
          });
        } else if (otherTool) {
          const claim = { sessionId, _meta: { promptId: 'background' } };
          const update = { sessionUpdate: frame, prompt_id: turn.promptId };
          if (interaction) turn.notify('_x.ai/session_notification', { ...claim,
            update: { ...update, tool_call_id: 'other-edit', ...(frame === 'pending_interaction' && { kind: 'permission' }) },
          });
          else turn.notify('session/update', { ...claim, update: { ...update, toolCallId: 'other-edit', title: 'Other edit' } });
        } else turn.notify('session/update', { sessionId, ...(conflict ? { _meta: { promptId: 'background' } } : { [frame]: 'background' }),
          update: { ...content('Unrelated text'), ...(conflict && { prompt_id: turn.promptId }) },
        });
      });
      await ask(turn, sessionId, { toolCallId: 'primary-edit' });
      if (otherTool) turn.notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'other-edit', status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Unrelated tool output' } }],
      } });
      turn.notify('session/update', { sessionId, update: content('Primary text') });
      turn.notify('_x.ai/session_notification', { sessionId, update: completion('background', 1) });
      turn.notify('_x.ai/session_notification', { sessionId, update: completion(turn.promptId, 2) });
    });
    const blocked = conflict && decision === 'yes';
    // The pending permission and primary text are the only items, even after a sparse tool update.
    if (otherTool) assert.equal(result.events.filter(event => event === 'item.started').length, 2);
    assert.deepEqual(result.outcomes, [blocked ? 'rejected' : 'delivered']);
    assert.deepEqual(result.answers, [{ outcome: blocked || decision === 'cancel'
      ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: decision } }]);
    assert.equal(result.receipt.invalidation?.code, conflict ? 'mismatch' : undefined);
    assert.equal(result.text, 'Primary text');
    assert.deepEqual(result.usage.map(counters => counters.modelCalls), [1, 3].map(value =>
      ({ kind: 'at_least', value, reasons: ['coverage_unknown'] })));
  });
}

// An unambiguous background prompt can still conflict with the requested primary tool.
for (const [phase, sessionUpdate, location] of [
  ['before request', 'tool_call', 'params._meta.promptId'],
  ['before request', 'tool_call_update', 'update.prompt_id'],
  ['before request', 'tool_call', 'mixed claims'],
  ['before request', 'tool_call', 'request._meta.promptId'],
  ['while pending', 'tool_call', 'update.promptId'],
  ['while pending', 'tool_call_update', 'update._meta.promptId'],
  ['queued', 'tool_call_update', 'params._meta.promptId'],
] as const) {
  test(`a foreign prompt on the requested primary tool blocks grants — ${phase}, ${location}`, { timeout: 6_000 }, async t => {
    const result = await run(t, 'none', 'yes', async (turn, primary, whilePending) => {
      const promptId = 'another-prompt';
      const conflict = () => turn.notify('session/update', {
        sessionId: primary, ...((location === 'params._meta.promptId' || location === 'mixed claims') && { _meta: { promptId } }),
        update: {
          sessionUpdate, toolCallId: 'edit-1', title: 'Edit',
          ...(location === 'update.prompt_id' && { prompt_id: promptId }),
          ...(location === 'mixed claims' && { prompt_id: turn.promptId }),
          ...(location === 'update.promptId' && { promptId }),
          ...(location === 'update._meta.promptId' && { _meta: { promptId } }),
        },
      });
      const direct = location === 'request._meta.promptId';
      if (!direct) {
        if (phase === 'before request') conflict();
        else whilePending(conflict, phase === 'queued' ? 'queued' : undefined);
      }
      await ask(turn, primary, { toolCallId: 'edit-1', ...(direct && { promptId }) });
      turn.notify('session/update', { sessionId: primary, update: {
        sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', status: 'completed',
      } });
      await ask(turn, primary, { toolCallId: 'edit-2' });
    });
    assert.deepEqual(result.outcomes, phase === 'before request' ? [] : ['rejected']);
    assert.equal(result.events.filter(event => event === 'item.started').length, phase === 'before request' ? 0 : 1);
    assert.equal(result.events.filter(event => event === 'request.opened').length, phase === 'before request' ? 0 : 1);
    const cancel = { outcome: { outcome: 'cancelled' } };
    assert.deepEqual(result.answers, [phase === 'queued' ? { code: -32800, message: 'Request cancelled' } : cancel, cancel]);
    assert.equal(result.receipt.invalidation?.code, 'mismatch');
    assert.doesNotMatch(JSON.stringify(result.receipt), /another-prompt|edit-1/u);
  });
}

test('matching and omitted tool prompt IDs both permit the pending grant', { timeout: 6_000 }, async t => {
  const result = await run(t, 'none', 'yes', async (turn, sessionId, whilePending) => {
    for (const toolCallId of ['matched', 'omitted']) {
      const matched = toolCallId === 'matched';
      turn.notify('session/update', { sessionId, ...(matched && { _meta: { promptId: turn.promptId } }),
        update: { sessionUpdate: 'tool_call', toolCallId, title: 'Edit', kind: 'edit' },
      });
      whilePending(() => turn.notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', ...(matched && { prompt_id: turn.promptId }),
      } }));
      await ask(turn, sessionId, { toolCallId });
      turn.notify('session/update', { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' } });
    }
  });
  assert.deepEqual(result.outcomes, ['delivered', 'delivered']);
  assert.deepEqual(result.answers, Array(2).fill({ outcome: { outcome: 'selected', optionId: 'yes' } }));
  assert.equal(result.receipt.invalidation, undefined);
});

for (const followup of ['sparse update', 'matching primary ID', 'repeated call'] as const) {
  test(`background tool output stays off the controlled turn — ${followup}`, { timeout: 6_000 }, async t => {
    const result = await run(t, 'none', 'yes', async (turn, sessionId) => {
      const toolCallId = 'wake-tool';
      turn.notify('session/update', { sessionId, _meta: { promptId: 'background' }, update: {
        sessionUpdate: 'tool_call', toolCallId, title: 'Background edit', kind: 'edit',
      } });
      turn.notify('session/update', { sessionId, update: {
        ...(followup === 'repeated call' ? { sessionUpdate: 'tool_call', title: 'Background edit' } : { sessionUpdate: 'tool_call_update' }),
        toolCallId, status: 'completed',
        ...(followup === 'matching primary ID' && { prompt_id: turn.promptId }),
        content: [{ type: 'content', content: { type: 'text', text: 'Background output' } }],
      } });
    });
    assert.deepEqual(result.events.filter(type => type.startsWith('item.')), []);
    assert.equal(result.receipt.invalidation, undefined);
  });
}

test('other tools keep background usage and child tool IDs have an independent scope', { timeout: 6_000 }, async t => {
  const result = await run(t, 'none', 'yes', async (turn, primary, whilePending) => {
    const child = randomUUID();
    spawn(turn, primary, child, turn.promptId);
    turn.notify('session/update', { sessionId: child, _meta: { promptId: 'child-prompt' }, update: {
      sessionUpdate: 'tool_call', toolCallId: 'parent-edit', title: 'Edit',
    } });
    whilePending(() => {
      turn.notify('session/update', { sessionId: primary, _meta: { promptId: 'background' }, update: {
        sessionUpdate: 'tool_call', toolCallId: 'other-edit', title: 'Background edit',
      } });
      turn.notify('_x.ai/session_notification', { sessionId: primary, update: completion('background', 1) });
    });
    await ask(turn, primary, { toolCallId: 'parent-edit' });
    await ask(turn, primary, { requestingSessionId: child, toolCallId: 'other-edit' });
  });
  assert.deepEqual(result.outcomes, ['delivered', 'delivered']);
  assert.deepEqual(result.answers, Array(2).fill({ outcome: { outcome: 'selected', optionId: 'yes' } }));
  assert.deepEqual(result.usage.map(counters => counters.modelCalls), [{ kind: 'at_least', value: 1, reasons: ['coverage_unknown'] }]);
  assert.equal(result.receipt.invalidation, undefined);
});

for (const source of ['parent', 'envelope', 'mixed', 'subagent_spawned', 'subagent_progress', 'subagent_finished'] as const) {
  test(`a conflicting parent prompt blocks pending and child grants — ${source}`, { timeout: 6_000 }, async t => {
    const result = await run(t, 'none', 'yes', async (turn, primary, whilePending) => {
      const child = randomUUID();
      if (source === 'parent' || source === 'envelope' || source === 'mixed') {
        const parent = source === 'parent' ? 'another-prompt' : source === 'mixed' ? turn.promptId : undefined;
        whilePending(() => spawn(turn, primary, child, parent, source === 'parent' ? turn.promptId : 'another-prompt'));
      } else {
        if (source !== 'subagent_spawned') spawn(turn, primary, child, turn.promptId);
        whilePending(() => turn.notify('_x.ai/session_notification', {
          sessionId: primary, _meta: { promptId: turn.promptId }, update: {
            sessionUpdate: source, subagent_id: child, parent_session_id: primary, child_session_id: child,
            parent_prompt_id: turn.promptId, _meta: { prompt_id: 'another-prompt' },
          },
        }));
      }
      await ask(turn, primary, { requestingSessionId: primary });
      await ask(turn, primary, { requestingSessionId: child });
    });
    assert.deepEqual(result.outcomes, ['rejected']);
    assert.deepEqual(result.answers, Array(2).fill({ outcome: { outcome: 'cancelled' } }));
    assert.equal(result.receipt.invalidation?.code, 'mismatch');
    assert.doesNotMatch(JSON.stringify(result.receipt), /another-prompt/u);
  });
}

test('children can omit or match the primary prompt and a grandchild belongs to its immediate parent', { timeout: 6_000 }, async t => {
  const result = await run(t, 'none', 'yes', async (turn, primary) => {
    const child = randomUUID();
    const nested = randomUUID();
    const sibling = randomUUID();
    spawn(turn, primary, child, turn.promptId, turn.promptId);
    await ask(turn, primary, { requestingSessionId: child });
    turn.notify('_x.ai/queue/changed', { sessionId: child, entries: [], runningKind: 'prompt', runningPromptId: 'child-prompt' });
    spawn(turn, child, nested, 'child-prompt', 'child-prompt');
    await ask(turn, primary, { requestingSessionId: nested });
    spawn(turn, primary, sibling);
    await ask(turn, primary, { requestingSessionId: sibling });
  });
  assert.deepEqual(result.outcomes, ['delivered', 'delivered', 'delivered']);
  assert.deepEqual(result.answers, Array(3).fill({ outcome: { outcome: 'selected', optionId: 'yes' } }));
  assert.equal(result.receipt.invalidation, undefined);
});

test('revocation preserves one-shot denial and cancel but blocks remembered settings changes', { timeout: 6_000 }, async t => {
  const denial = await run(t, 'revoked', 'no');
  assert.deepEqual(denial.outcomes, ['delivered']);
  assert.deepEqual(denial.answers, [{ outcome: { outcome: 'selected', optionId: 'no' } }]);
  const cancel = await run(t, 'revoked', 'cancel');
  assert.deepEqual(cancel.outcomes, ['delivered']);
  assert.deepEqual(cancel.answers, [{ outcome: { outcome: 'cancelled' } }]);
  const remembered = await run(t, 'revoked', 'never');
  assert.deepEqual(remembered.outcomes, ['rejected']);
  assert.deepEqual(remembered.answers, [{ outcome: { outcome: 'cancelled' } }]);
});

test('a queued answer canceled by the caller is refused before stdin', { timeout: 6_000 }, async t => {
  const result = await run(t, 'aborted', 'reject-once');
  assert.deepEqual(result.outcomes, ['rejected']);
  assert.deepEqual(result.answers, [{ code: -32800, message: 'Request cancelled' }]);
});

test('late consent loss prevents plan approval, trust grants and question answers, preserving declines', { timeout: 6_000 }, async t => {
  for (const optionId of ['approve', 'trust', 'question']) {
    const blocked = await run(t, 'queued', optionId);
    assert.deepEqual(blocked.outcomes, ['rejected']);
    assert.deepEqual(blocked.answers, [{ code: -32800, message: 'Request cancelled' }]);
  }
  for (const optionId of ['abandon', 'reject']) {
    const declined = await run(t, 'revoked', optionId);
    assert.deepEqual(declined.outcomes, ['delivered']);
    assert.deepEqual(declined.answers, [{ outcome: optionId === 'abandon' ? 'abandoned' : 'reject' }]);
  }
});
