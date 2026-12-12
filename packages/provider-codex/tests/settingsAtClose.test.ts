// ------------------------------------------------------------------------------------------------
//                settingsAtClose.test.ts - A close during a reopen, after a discarded process, with an operation queued, and while a plan turn ends - Dependencies: fixesProbedInstance, testing
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { DEFAULT_PRESET, PLAN_PRESET } from './support/turnPlanCodex.js';

const THREAD = 'thread-at-close';
const TURN = { id: 'native-at-close', items: [], status: 'inProgress' };
/** The requests that change what Codex's thread holds or runs. */
const WRITES = new Set(['thread/resume', 'turn/start', 'turn/interrupt', 'thread/settings/update', 'thread/compact/start']);

interface Script {
  /** The second process leaves its opening's configuration read unanswered, as Codex's limit lets the opening go on. */
  readonly holdReopenRead?: true;
  /** The first process exits as a plan turn lists collaboration modes, before its turn/start. */
  readonly exitAtModes?: true;
  /** Turns run until interrupted; Codex ends the turn before answering the interrupt, `replyDelayMs` later. */
  readonly running?: { readonly endFirst: boolean; readonly replyDelayMs?: number };
}

/** A resumed session on a scripted Codex whose thread approval policy starts at `on-request`. */
async function scripted(t: TestContext, script: Script = {}) {
  let processes = 0;
  let approval = 'on-request';
  const sent: { method: string; params: CodexJsonObject }[] = [];
  const reasons: string[] = [];
  const reopenRead = Promise.withResolvers<() => void>();
  const harness = await materializeProbedCodexInstance({
    session: () => {
      const generation = ++processes;
      return createScriptedCodexProcess([], (message, codex) => {
        if (!('method' in message) || !('id' in message)) return;
        const { id, method } = message;
        const params = (message.params ?? {}) as CodexJsonObject;
        if (WRITES.has(method)) sent.push({ method, params });
        if (method !== 'turn/interrupt' && typeof params.approvalPolicy === 'string') approval = params.approvalPolicy;
        const end = () => codex.push({ method: 'turn/completed', params: { threadId: THREAD, turn: { ...TURN, status: 'interrupted' } } });
        if (method === 'thread/resume') {
          codex.push({ id, result: { thread: { id: THREAD }, approvalPolicy: approval, approvalsReviewer: 'user', model: 'gpt-6.1-sol',
            reasoningEffort: 'medium', sandbox: { type: 'readOnly' }, activePermissionProfile: { id: ':read-only', extends: null } } });
        } else if (method === 'config/read') {
          if (script.holdReopenRead && generation === 2) reopenRead.resolve(() => codex.exit(1));
          else codex.push({ id, result: { config: CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config as CodexJsonObject, origins: {} } });
        } else if (method === 'collaborationMode/list') {
          if (script.exitAtModes && generation === 1) codex.exit(1);
          else codex.push({ id, result: { data: [PLAN_PRESET, DEFAULT_PRESET] } });
        } else if (method === 'turn/start') {
          codex.push({ id, result: { turn: TURN } });
          codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: TURN } });
          if (!script.running) end();
        } else if (method === 'turn/interrupt') {
          const reply = () => codex.push({ id, result: {} });
          if (!script.running?.endFirst) { reply(); end(); }
          else { end(); if (script.running.replyDelayMs) setTimeout(reply, script.running.replyDelayMs); else reply(); }
        } else if (method === 'thread/compact/start') {
          codex.push({ id, result: {} });
        } else codex.push({ id, result: method === 'thread/settings/update' ? {} : { userAgent: 'codex_cli_rs/0.167.2' } });
      });
    },
    options: { onDiagnostic: (diagnostic) => reasons.push(diagnostic.reasonCode), limits: { requestTimeoutMs: 1_000 } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  assert.equal(harness.adapter.resumption.kind, 'supported');
  const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
    configuration: codexTestConfiguration('at-close', { approval_policy: 'codex-default', sandbox_mode: 'codex-default', model: 'codex-default' }),
    binding: { conversationId: parseAgentProviderConversationId(THREAD) } });
  const start = (name: string, interactionMode: 'default' | 'plan' = 'default') =>
    session.startTurn({ turnId: parseAgentTurnId(name), parts: [{ type: 'text', text: 'Continue.' }], interactionMode });
  const settled = (outputs: AsyncIterable<AgentProviderOutput>) => Array.fromAsync(outputs).then(() => 'completed', (error: Error) => error.name);
  const count = (reason: string) => reasons.filter((each) => each === reason).length;
  return { session, sent, start, settled, reopenRead: reopenRead.promise, approval: () => approval,
    reports: () => ({ notRestored: count('codex_settings_not_restored'), notApplied: count('codex_settings_not_applied') }) };
}

/** A completed turn that leaves `never` on the thread, which the close returns to `on-request`. */
async function neverAccepted(codex: Awaited<ReturnType<typeof scripted>>) {
  await applySelection(codex.session, 'approval_policy', 'never');
  assert.equal(await settleWithin(codex.settled(codex.start('first').outputs), 'the first turn'), 'completed');
  assert.equal(codex.approval(), 'never');
}

// ------------------------------------------------------------------------------------------------
//                A Close During a Reopen
// ------------------------------------------------------------------------------------------------

test('a close during a sandbox reopen waits for the replacement and restores through it; the replacement carries no waiting selection, which the close reports not applied', async (t) => {
  const codex = await scripted(t, { holdReopenRead: true });
  await neverAccepted(codex);
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const reopening = codex.settled(codex.start('reopen').outputs);
  await settleWithin(codex.reopenRead, 'the replacement to read its configuration');
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'the close');
  assert.equal(await settleWithin(reopening, 'the stopped turn'), 'ProviderTurnNotStartedError');
  const after = codex.sent.slice(cutoff);
  assert.deepEqual({ methods: after.map(({ method }) => method), resumeSandbox: after[0]?.params.sandbox, restore: after[1]?.params,
    thread: codex.approval(), reports: codex.reports() },
  { methods: ['thread/resume', 'thread/settings/update'], resumeSandbox: undefined, restore: { threadId: THREAD, approvalPolicy: 'on-request' },
    thread: 'on-request', reports: { notRestored: 0, notApplied: 1 } });
});

test('a close during a reopen with nothing to restore stops the replacement: nothing is written, and the waiting selection is reported not applied', async (t) => {
  const codex = await scripted(t, { holdReopenRead: true });
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const reopening = codex.settled(codex.start('reopen').outputs);
  await settleWithin(codex.reopenRead, 'the replacement to read its configuration');
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'the close');
  assert.equal(await settleWithin(reopening, 'the stopped turn'), 'ProviderTurnNotStartedError');
  assert.deepEqual({ after: codex.sent.slice(cutoff), reports: codex.reports() }, { after: [], reports: { notRestored: 0, notApplied: 1 } });
});

test('a close during a reopen whose replacement exits before reaching the thread reaches it through a process of its own and restores', async (t) => {
  const codex = await scripted(t, { holdReopenRead: true });
  await neverAccepted(codex);
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const reopening = codex.settled(codex.start('reopen').outputs);
  const exit = await settleWithin(codex.reopenRead, 'the replacement to read its configuration');
  const cutoff = codex.sent.length;
  const closing = codex.session.close({ reason: 'other' });
  exit();
  await settleWithin(closing, 'the close');
  await settleWithin(reopening, 'the stopped turn');
  // The new process's resume carries the thread's routing alone; the selection no request carried stays unapplied.
  assert.deepEqual({ after: codex.sent.slice(cutoff).map(({ method, params }) => [method, Object.keys(params).sort()]), thread: codex.approval(), reports: codex.reports() },
    { after: [['thread/resume', ['cwd', 'threadId']], ['thread/settings/update', ['approvalPolicy', 'threadId']]], thread: 'on-request', reports: { notRestored: 0, notApplied: 1 } });
});

test('a stop during a reopen stops the replacement too: nothing reaches the thread, and the next turn reopens with the selection', async (t) => {
  const codex = await scripted(t, { holdReopenRead: true });
  await applySelection(codex.session, 'sandbox_mode', 'danger-full-access');
  const reopening = codex.settled(codex.start('stopped').outputs);
  await settleWithin(codex.reopenRead, 'the replacement to read its configuration');
  const cutoff = codex.sent.length;
  assert.equal(codex.session.interruption.kind, 'supported');
  assert.deepEqual(await codex.session.interruption.interruptTurn({ turnId: parseAgentTurnId('stopped'), reason: 'user_requested' }), { status: 'canceled' });
  assert.equal(await settleWithin(reopening, 'the stopped turn'), 'ProviderTurnNotStartedError');
  const stopped = codex.sent.length;
  assert.equal(await settleWithin(codex.settled(codex.start('next').outputs), 'the next turn'), 'completed');
  assert.deepEqual({ stop: codex.sent.slice(cutoff, stopped), next: codex.sent.slice(stopped).map(({ method, params }) => [method, params.sandbox]) },
    { stop: [], next: [['thread/resume', 'danger-full-access'], ['turn/start', undefined]] });
});

test('a close after a discarded process restores through a process of its own, resumed with routing only, and reports the selection no request carried', async (t) => {
  const codex = await scripted(t, { exitAtModes: true });
  await neverAccepted(codex);
  await applySelection(codex.session, 'model', 'gpt-6-luna');
  assert.equal(await settleWithin(codex.settled(codex.start('lost-process', 'plan').outputs), 'the failed turn'), 'CodexAppServerProcessTransportError');
  const cutoff = codex.sent.length;
  await settleWithin(codex.session.close({ reason: 'other' }), 'the close');
  assert.deepEqual({ after: codex.sent.slice(cutoff).map(({ method, params }) => [method, Object.keys(params as object).sort()]), reports: codex.reports() }, {
    after: [['thread/resume', ['cwd', 'threadId']], ['thread/settings/update', ['approvalPolicy', 'threadId']]],
    reports: { notRestored: 0, notApplied: 1 },
  });
});

// ------------------------------------------------------------------------------------------------
//                Nothing but the Close's Restore
// ------------------------------------------------------------------------------------------------

for (const due of [true, false]) {
  test(`an operation queued as the close begins is abandoned before anything is written (${due ? 'a restore due' : 'nothing to restore'})`, async (t) => {
    const codex = await scripted(t);
    if (due) await neverAccepted(codex);
    assert.equal(codex.session.operations.kind, 'supported');
    let started = 0;
    const operation = Promise.resolve(codex.session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('queued-compaction'), operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID),
        expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('queued-compaction'),
      onProviderExecutionStarted: () => { started++; },
    })).then(() => 'applied', (error: Error) => error.message);
    const cutoff = codex.sent.length;
    await settleWithin(codex.session.close({ reason: 'other' }), 'the close');
    assert.match(await settleWithin(operation, 'the queued operation'), /closed/u);
    assert.deepEqual({ started, after: codex.sent.slice(cutoff).map(({ method }) => method) },
      { started: 0, after: due ? ['thread/settings/update'] : [] });
  });
}

for (const running of [{ endFirst: false }, { endFirst: true }, { endFirst: true, replyDelayMs: 40 }]) {
  test(`a plan turn closed while it runs writes one restore, plan mode with it, however Codex orders its end and the interrupt's answer (${JSON.stringify(running)})`, async (t) => {
    const codex = await scripted(t, { running });
    await applySelection(codex.session, 'approval_policy', 'never');
    const events: string[] = [];
    const reading = (async () => {
      for await (const output of codex.start('running-plan', 'plan').outputs) {
        if (output.kind !== 'event') continue;
        events.push(output.event.type === 'runtime.warning' ? (output.event.payload as { code: string }).code : output.event.type);
      }
    })();
    await waitUntil(() => events.includes('turn.started'), 'the plan turn to start');
    const cutoff = codex.sent.length;
    await settleWithin(codex.session.close({ reason: 'other' }), 'the close');
    await settleWithin(reading, 'the turn to end');
    const after = codex.sent.slice(cutoff);
    assert.deepEqual({ methods: after.map(({ method }) => method), approval: after[1]?.params.approvalPolicy,
      mode: (after[1]?.params.collaborationMode as CodexJsonObject | undefined)?.mode, ended: events.includes('turn.completed'),
      warned: events.includes('codex_plan_mode_not_restored') },
    { methods: ['turn/interrupt', 'thread/settings/update'], approval: 'on-request', mode: 'default', ended: true, warned: false });
  });
}
