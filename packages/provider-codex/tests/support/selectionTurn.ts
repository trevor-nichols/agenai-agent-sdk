// ------------------------------------------------------------------------------------------------
//                selectionTurn.ts - Ordinary sessions, controlled collector and selection assertions
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createControlReceipt } from '@agen-ai/provider-kit';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { codexControlSchema, parseCodexControlReceipt } from '../../src/controlReceipt.js';
import { codexControlFields, type CodexControlSelection } from '../../src/controlTypes.js';
import { createCodexControlObservation, matchesControlSettings } from '../../src/node/controls/observation.js';
import { matchesControlThread, matchesControlWorkspace, observeOpeningApproval, verifyControlOpening } from '../../src/node/controls/opening.js';
import type { CodexControlRuntime } from '../../src/node/controls/runtime.js';
import { admitControlWrite } from '../../src/node/controls/wire.js';
import { CODEX_RAW_DISPLAY } from '../../src/node/displayText.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import { createCodexTurnSelection } from '../../src/node/turn/selection.js';
import { createCodexSelectionWatch } from '../../src/node/turn/selectionWatch.js';
import { parseCodexTurnSelection } from '../../src/index.js';
import { codexSessionInput } from './codexHarness.js';
import { createSeamsInstance } from './seamsInstance.js';
import { createVerificationPeer } from './verificationPeer.js';

export function readState(threadId: string, firstUnread: CodexJsonObject | null) {
  return { method: 'thread/readState/changed', params: { threadId, readState: { revision: 'private-revision', firstUnread } } };
}

export function turnActivity(
  method: 'item/started' | 'item/completed' | 'item/agentMessage/delta' | 'item/tool/call'
    | 'thread/prediction/updated' | 'thread/readState/changed',
  threadId: string, turnId: string | null | undefined,
): CodexAppServerInboundMessage {
  if (method === 'thread/prediction/updated') return { method, params: {
    threadId, ...(turnId !== undefined && { sourceTurnId: turnId }), result: { type: 'completed', text: null },
  } };
  if (method === 'thread/readState/changed') return readState(threadId, { type: 'turn', ...(turnId !== undefined && { turnId }) });
  const id = 'peer-message';
  const params = { threadId, ...(turnId !== undefined && { turnId }) };
  if (method === 'item/tool/call') return { id: 'tool-callback', method, params: {
    ...params, callId: 'tool-call', tool: 'lookup', arguments: { query: 'private-query' },
  } };
  if (method === 'item/agentMessage/delta') return { method, params: { ...params, itemId: id, delta: 'Progress' } };
  const item = { id, type: 'agentMessage', text: method === 'item/started' ? '' : 'Progress' };
  return { method, params: { ...params, item, ...(method === 'item/started' ? { startedAtMs: 1 } : { completedAtMs: 2 }) } };
}

export function snapshot(threadId: string, id: string | null, model = 'private-model') {
  return { method: 'thread/started', params: { thread: {
    id: threadId, status: { type: 'active', activeFlags: [] }, turns: [{ id, status: 'inProgress' }], model,
  } } };
}

export function report(outputs: readonly AgentProviderOutput[], outcome = 'completed') {
  const terminals = outputs.flatMap((output) =>
    output.kind === 'event' && output.event.type === 'turn.completed' ? [{ event: output.event, evidence: output.evidence }] : []);
  assert.equal(terminals.length, 1);
  const { event, evidence } = terminals[0]!;
  assert.equal(event.payload.outcome, outcome);
  const selection = parseCodexTurnSelection(evidence);
  if (selection.kind === 'reported') {
    assert.equal(selection.threadId, event.providerRefs?.conversationId);
    assert.equal(selection.turnId, event.providerRefs?.turnId);
  }
  return selection;
}

export function unavailable(outputs: readonly AgentProviderOutput[], reason: string, outcome = 'completed') {
  const selection = report(outputs, outcome);
  assert.equal(selection.kind, 'unavailable');
  assert.equal(selection.reason, reason);
}

export async function ordinary(t: TestContext, schedule: Parameters<typeof createVerificationPeer>[0], turnSelectionEvidence = true) {
  const peer = createVerificationPeer({
    opening: { model: 'gpt-6-luna', modelProvider: 'openai', reasoningEffort: null }, ...schedule,
  });
  const fixture = await createSeamsInstance({ codex: peer.codex, options: { turnSelectionEvidence, env: {} } });
  t.after(async () => {
    await fixture.dispose();
    peer.assertClosed();
  });
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  const child = peer.processes.find(({ purpose }) => purpose === 'session')!.scripted;
  return { session, child, peer, fixture };
}

// ------------------------------------------------------------------------------------------------
//                Drive the controlled collector directly through the same ingress watch
// ------------------------------------------------------------------------------------------------

const baseSelection = {
  model: 'chosen', reasoningEffort: 'low', approvalPolicy: 'on-request', approvalsReviewer: 'user',
  access: { kind: 'sandbox', mode: 'read-only' }, serviceTier: { kind: 'listed', id: 'fast' }, collaboration: 'default',
} as const satisfies CodexControlSelection;
const threadId = 'owned-thread';
const turnId = 'first-turn';
const sandbox = { type: 'readOnly', networkAccess: false };
const active = { id: threadId, status: { type: 'active' }, turns: [], model: 'chosen', modelProvider: 'openai',
  reasoningEffort: 'low' };
const opening = {
  thread: { id: threadId }, model: 'chosen', reasoningEffort: 'high', approvalPolicy: 'on-request',
  approvalsReviewer: 'user', sandbox, serviceTier: 'priority',
};

export const observationThread = { threadId, turnId, sandbox, active, opening };

export function controlledObservation(
  protects: (value: unknown) => boolean = () => false, summary?: CodexControlSelection['summary'],
) {
  const selection = { ...baseSelection, ...(summary !== undefined && { summary }) };
  const observer = createControlReceipt(codexControlSchema, {
    proposalRevision: 'proposal', launchId: 'launch', runtime: { route: 'chatgpt', version: 'fixture' }, selection,
  });
  const controls: CodexControlRuntime = {
    selection, observer, workingDirectory: '/fixture', sessionId: parseAgentSessionId('session'),
    expiresAtMs: Date.now() + 60_000, check() {}, reserveSend: observer.dispatch,
    menu: {
      version: 1, fields: codexControlFields, inherit: [], features: {}, exclusions: [],
      models: [{ id: 'picker', model: 'chosen', label: 'Chosen', isDefault: true, serviceTiers: ['fast'],
        supportedReasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' }],
      approvalPolicies: ['on-request'], approvalsReviewers: ['user'], sandboxModes: ['read-only'],
      permissionProfiles: [], collaborationModes: [{ mode: 'default' }], webSearchModes: [],
    },
  };
  let invalidated = false;
  const watch = createCodexSelectionWatch();
  watch.guardThread({
    matchesScope: (settings) => (settings.modelProvider === undefined || settings.modelProvider === 'openai')
      && matchesControlWorkspace(controls, settings),
    matchesSettings: (settings) => matchesControlSettings(controls, settings),
    matchesThread: (thread) => matchesControlThread(controls, thread),
    observeOpeningApproval: (early, data, source) => observeOpeningApproval(controls, early, data, source),
    invalidate() { invalidated = true; }, observe() {}, busy() {},
  });
  const observation = createCodexControlObservation(controls, CODEX_RAW_DISPLAY, protects, (id) => id === 'child',
    () => { invalidated = true; });
  const collector = createCodexTurnSelection(threadId, async () => null, observation);
  watch.sent({ id: 'opening', method: 'thread/start' });
  admitControlWrite(controls, 'thread/start');
  function dispatch(response: CodexJsonObject = opening) {
    watch.received({ id: 'opening', result: response });
    verifyControlOpening(controls, response, protects, CODEX_RAW_DISPLAY);
    assert.equal(invalidated, false);
    admitControlWrite(controls, 'turn/start');
    watch.start(collector, 'request', { threadId, model: 'chosen', effort: 'low', ...(summary !== undefined && { summary }) });
  }
  function finish(admission: 'checked_before_send' | 'invalidated' = 'checked_before_send') {
    const legacy = collector.report(turnId, admission);
    watch.end(collector);
    observer.settle('completed');
    observer.cleanup('confirmed');
    const receipt = parseCodexControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
    return { legacy, receipt, reports: receipt.observations.flatMap((entry) => entry.kind === 'reported'
      && entry.source !== 'thread/start' ? [entry] : []) };
  }
  return {
    watch, dispatch, finish, observer, controls, invalidated: () => invalidated,
    update: (threadSettings: CodexJsonObject, owner = threadId) => watch.received({
      method: 'thread/settings/updated', params: { threadId: owner, threadSettings },
    }),
    reply: (id = turnId) => watch.received({ id: 'request', result: { turn: { id } } }),
    snapshot: (id = turnId) => watch.received({ method: 'thread/started', params: { thread: {
      ...active, model: 'private-model', turns: [{ id, status: 'inProgress' }],
    } } }),
    boundary: (method: 'turn/started' | 'turn/completed', id = turnId) => watch.received({
      method, params: { threadId, turn: { id } },
    }),
  };
}
