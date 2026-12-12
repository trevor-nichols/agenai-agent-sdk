// ------------------------------------------------------------------------------------------------
//                turnSettingsResumedEffort.test.ts - A thread with no effort of its own returns to its model's default, one with its own keeps it - Dependencies: fixesProbedInstance, turnSettingsSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentProviderConversationId } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { applySelection, warnings } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { completedTurn, projectConfiguration, runTurn, scriptedSession, sent, THREAD, UNSET } from './support/turnSettingsSession.js';

const UNKNOWN_UPDATE = { code: -32600, message: 'Invalid request: unknown variant `thread/settings/update`, expected one of `initialize`, `thread/start`, `turn/start`' };

/**
 * Codex 0.167.2 keeping one thread's settings across processes, answering `thread/resume` with `reasoningEffort: null`
 * for none; `offered` false is a Codex without `thread/settings/update`, so only turns return settings.
 */
function processes(offered: boolean) {
  const thread = { approvalPolicy: 'on-request', sandbox: 'readOnly', model: 'gpt-6.1-sol', effort: null as string | null };
  let turns = 0;
  return Object.assign(() => createScriptedCodexProcess([], (message, codex) => {
    if (!('id' in message) || !('method' in message)) return;
    if (message.method === 'config/read') { codex.push({ id: message.id, result: UNSET } as CodexAppServerInboundMessage); return; }
    if (message.method === 'thread/settings/update' && !offered) { codex.push({ id: message.id, error: UNKNOWN_UPDATE }); return; }
    const params = message.params as CodexJsonObject | undefined;
    if (typeof params?.approvalPolicy === 'string') thread.approvalPolicy = params.approvalPolicy;
    if (typeof params?.model === 'string') thread.model = params.model;
    if (typeof params?.effort === 'string') thread.effort = params.effort;
    if (message.method === 'turn/start') { for (const reply of completedTurn(message.id, `turn-${++turns}`)) codex.push(reply); return; }
    codex.push({ id: message.id, result: message.method === 'thread/resume'
      ? { thread: { id: THREAD }, approvalPolicy: thread.approvalPolicy, sandbox: { type: thread.sandbox }, model: thread.model, reasoningEffort: thread.effort, approvalsReviewer: 'user' }
      : message.method === 'thread/settings/update' ? {} : { userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown' } });
  }), { thread });
}

/** A session resuming the scripted thread, which has no effort of its own. */
async function resumed(t: TestContext, offered: boolean) {
  const scripted = processes(offered);
  const harness = await materializeProbedCodexInstance({ probeAnswers: { 'config/read': UNSET }, session: scripted });
  t.after(() => harness.dispose());
  if (harness.adapter.resumption.kind !== 'supported') throw new Error('Codex sessions must resume.');
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
    configuration: codexTestConfiguration('review-effort', {}), binding: { conversationId: parseAgentProviderConversationId(THREAD) } });
  t.after(() => session.close({ reason: 'other' }));
  /** Each turn's model and effort, and what each configuration change's `thread/settings/update` returned. */
  const writes = () => ({
    turns: sent(harness.sessions, 'turn/start').map(({ model, effort }) => [model, effort]),
    updates: sent(harness.sessions, 'thread/settings/update').map(({ model, effort }) => [model, effort]),
  });
  return { session, thread: scripted.thread, writes };
}

test('a resumed thread with no effort of its own returns to it under Codex default', async (t) => {
  // A selection is never acted on before a request carries it: the next turn returns the effort, offered the update or not.
  const expected = { turns: [[undefined, undefined], [undefined, 'high'], [undefined, 'low'], [undefined, undefined]], updates: [] };
  for (const offered of [true, false]) {
    await t.test(offered ? 'Codex offers thread/settings/update' : 'Codex lacks thread/settings/update', async (child) => {
      const { session, thread, writes } = await resumed(child, offered);
      await runTurn(session, 'e-1');
      await applySelection(session, 'reasoning_effort', 'high');
      await runTurn(session, 'e-2');
      await applySelection(session, 'reasoning_effort', 'codex-default');
      const events = [...await runTurn(session, 'e-3'), ...await runTurn(session, 'e-4')];
      assert.deepEqual({ ...writes(), warnings: warnings(events), effort: thread.effort }, { ...expected, warnings: [], effort: 'low' });
    });
  }
});

test('the model default effort it returned to follows each model a later turn runs, as Codex keeps a written effort', async (t) => {
  const expected = { turns: [[undefined, 'high'], [undefined, 'low'], ['gpt-6-sol', 'medium'], ['gpt-6.1-sol', 'low'], [undefined, undefined]], updates: [] };
  for (const offered of [true, false]) {
    await t.test(offered ? 'Codex offers thread/settings/update' : 'Codex lacks thread/settings/update', async (child) => {
      const { session, thread, writes } = await resumed(child, offered);
      await applySelection(session, 'reasoning_effort', 'high');
      await runTurn(session, 'm-1');
      await applySelection(session, 'reasoning_effort', 'codex-default');
      await runTurn(session, 'm-2');
      await applySelection(session, 'model', 'gpt-6-sol');
      await runTurn(session, 'm-3');
      await applySelection(session, 'model', 'codex-default');
      const events = [...await runTurn(session, 'm-4'), ...await runTurn(session, 'm-5')];
      assert.deepEqual({ ...writes(), warnings: warnings(events), thread },
        { ...expected, warnings: [], thread: { approvalPolicy: 'on-request', sandbox: 'readOnly', model: 'gpt-6.1-sol', effort: 'low' } });
    });
  }
});

test('a thread with an effort of its own keeps it when Codex default returns to it and a later model does not list it', async (t) => {
  const { harness, session, thread } = await scriptedSession(t, 'own-effort', 'started', {}, { configRead: () => projectConfiguration({ model_reasoning_effort: 'ultra' }) });
  await applySelection(session, 'reasoning_effort', 'high');
  await runTurn(session, 'o-2');
  await applySelection(session, 'reasoning_effort', 'codex-default');
  await runTurn(session, 'o-3');
  await applySelection(session, 'model', 'gpt-6-luna');
  const events = await runTurn(session, 'o-4');
  const written = [...sent(harness.sessions, 'turn/start'), ...sent(harness.sessions, 'thread/settings/update')].map(({ effort }) => effort).filter((effort) => effort !== undefined);

  assert.deepEqual({ written, warnings: warnings(events), thread }, { written: ['high', 'ultra'], warnings: [], thread: { approvalPolicy: 'on-request', sandbox: 'read-only', model: 'gpt-6-luna', effort: 'ultra' } });
});

test("a restored model default that is not the thread's own effort returns to that effort when the model returns", async (t) => {
  const { harness, session, thread } = await scriptedSession(t, 'restored-default', 'started', {}, { configRead: () => projectConfiguration({ model_reasoning_effort: 'ultra' }) });
  await applySelection(session, 'model', 'gpt-6-luna');
  await applySelection(session, 'reasoning_effort', 'high');
  await runTurn(session, 'd-2');
  // gpt-6-luna does not list `ultra`, so Codex default writes its default effort, `medium`, which is not the thread's own.
  await applySelection(session, 'reasoning_effort', 'codex-default');
  await runTurn(session, 'd-3');
  await applySelection(session, 'model', 'codex-default');
  const events = await runTurn(session, 'd-4');
  const turns = sent(harness.sessions, 'turn/start').slice(1).map(({ model, effort }) => [model, effort]);

  assert.deepEqual({ turns, warnings: warnings(events), thread: [thread.model, thread.effort] },
    { turns: [['gpt-6-luna', 'high'], ['gpt-6-luna', 'medium'], ['gpt-6.1-sol', 'ultra']], warnings: [], thread: ['gpt-6.1-sol', 'ultra'] });
});
