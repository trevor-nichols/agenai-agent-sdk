// ------------------------------------------------------------------------------------------------
//                processTransportSession.test.ts - Sessions over the live Codex process transport - Dependencies: Codex harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId, type AgentSessionConfiguration } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { CODEX_RECORDED_USER_AGENT, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance, type CodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

/** Answers by method, so the same process serves an API-key login or none. */
function liveTurnProcess() {
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('id' in message) || !('method' in message)) return;
    const replies: Readonly<Record<string, readonly CodexAppServerInboundMessage[]>> = {
      'initialize': [{ id: message.id, result: { userAgent: CODEX_RECORDED_USER_AGENT } }],
      'account/login/start': [
        { id: message.id, result: { type: 'apiKey' } },
        { method: 'account/login/completed', params: { loginId: null, success: true, error: null } },
      ],
      'config/read': [{ id: message.id, result: { config: {} } }],
      'thread/start': [{ id: message.id, result: { thread: { id: 'thread-live-1' } } }],
      'turn/start': [
        { id: message.id, result: { turn: { id: 'turn-live-1', status: 'inProgress' } } },
        { method: 'turn/started', params: { threadId: 'thread-live-1', turn: { id: 'turn-live-1' } } },
        { method: 'turn/completed', params: { threadId: 'thread-live-1', turn: { id: 'turn-live-1', status: 'completed' } } },
      ],
    };
    for (const reply of replies[message.method] ?? []) codex.push(reply);
  });
}

async function runTurn(harness: CodexTestInstance, configuration: AgentSessionConfiguration) {
  const session = await harness.adapter.createSession(codexSessionInput(harness, {
    sessionId: 'codex-process-session', configuration,
  }));
  try {
    const outputs = await Array.fromAsync(readProviderOutputs(session.startTurn({
      turnId: parseAgentTurnId('codex-process-turn'),
      interactionMode: 'default',
      summary: 'summarize the workspace',
      parts: [{ type: 'text', text: 'summarize the workspace' }],
    }).outputs));
    return outputs.flatMap((output) => output.kind === 'event' ? [output.event.type] : []);
  } finally {
    await session.close({ reason: 'other' });
  }
}

test('Codex adapter runs a turn through the live process transport seam', async (t) => {
  const codex = liveTurnProcess();
  const harness = await createCodexTestInstance({ processes: [codex], configuration: { credentials: { apiKey: 'sk-test' } } });
  t.after(() => harness.dispose());

  assert.deepEqual(await runTurn(harness, codexTestConfiguration('codex-process-native-settings', {
    approval_policy: 'never',
    approvals_reviewer: 'auto_review',
    sandbox_mode: 'danger-full-access',
  })), ['turn.started', 'usage.observed', 'turn.completed']);
  const params = (method: string) => codex.sentMessages
    .flatMap((message) => 'method' in message && message.method === method ? [message.params] : []);
  assert.deepEqual(params('thread/start'), [{
    approvalPolicy: 'never',
    approvalsReviewer: 'auto_review',
    sandbox: 'danger-full-access',
    serviceName: 'agen_ai_provider_codex',
    cwd: harness.workingDirectory,
    historyMode: 'legacy',
  }]);
  assert.deepEqual(params('turn/start'), [{
    threadId: 'thread-live-1',
    input: [{ type: 'text', text: 'summarize the workspace' }],
    cwd: harness.workingDirectory,
    approvalPolicy: 'never',
    approvalsReviewer: 'auto_review',
  }]);
});

test('Codex adapter passes selected provider runtime config to process transport', async (t) => {
  const env = { HOME: '/Users/member', PATH: '/usr/bin' };
  const homePath = '/Users/member/.codex-agenai';
  const harness = await createCodexTestInstance({ processes: [liveTurnProcess()], configuration: { homePath, env } });
  t.after(() => harness.dispose());

  assert.deepEqual(await runTurn(harness, codexTestConfiguration('codex-process-configuration-home')),
    ['turn.started', 'usage.observed', 'turn.completed']);
  assert.deepEqual(harness.spawned.map(({ purpose, cwd, env: childEnv }) => [purpose, cwd, childEnv]), [
    ['probe', harness.workingDirectory, { ...env, CODEX_HOME: homePath }],
    ['session', harness.workingDirectory, { ...env, CODEX_HOME: homePath }],
  ]);
});
