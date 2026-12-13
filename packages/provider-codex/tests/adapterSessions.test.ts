// ------------------------------------------------------------------------------------------------
//                adapterSessions.test.ts - Codex session ownership, cleanup and login through the public driver - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

/** A session process that answers every request from the recordings. */
function respondingProcess() {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, codex) => {
    for (const answer of respond(message)) codex.push(answer);
  });
}

function sessionProcess(threadId: string) {
  return createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { platformFamily: 'linux' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: threadId } } },
  ]);
}

function progressOf(output: AgentProviderOutput): string {
  if (output.kind === 'authentication') return output.progress.status;
  if (output.kind === 'lifecycle') return output.lifecycle.type;
  return output.kind;
}

// ------------------------------------------------------------------------------------------------
//                Session Ownership And Cleanup
// ------------------------------------------------------------------------------------------------

test('Codex API-key sessions select native copied history while ChatGPT retains its native default', async (t) => {
  for (const [credentials, historyMode] of [[{ apiKey: 'sk-test' }, 'legacy'], ['harness-login', undefined]] as const) {
    const codex = respondingProcess();
    const harness = await createCodexTestInstance({ processes: [codex], configuration: { credentials } });
    t.after(() => harness.dispose());
    await harness.adapter.createSession(codexSessionInput(harness));
    const start = codex.sentMessages.find((message) => 'method' in message && message.method === 'thread/start');
    assert.ok(start && 'params' in start);
    assert.equal(start.params?.historyMode, historyMode);
  }
});

test('managed Codex adapters isolate sessions and dispose only owned clients', async (t) => {
  const primaryCodex = sessionProcess('thread-primary');
  const secondaryCodex = sessionProcess('thread-secondary');
  const primary = await createCodexTestInstance({ processes: [primaryCodex], instanceId: 'codex-primary' });
  const secondary = await createCodexTestInstance({ processes: [secondaryCodex], instanceId: 'codex-secondary' });
  t.after(() => secondary.dispose());

  const primarySession = await primary.adapter.createSession(codexSessionInput(primary));
  const secondarySession = await secondary.adapter.createSession(codexSessionInput(secondary));
  assert.equal(primarySession.binding.conversationId, 'thread-primary');
  assert.equal(secondarySession.binding.conversationId, 'thread-secondary');

  await primary.dispose();
  assert.equal(primaryCodex.killed(), true);
  assert.equal(secondaryCodex.killed(), false);
  await secondary.dispose();
  assert.equal(secondaryCodex.killed(), true);
});

test('Codex session cleanup remains retryable after a transient close failure', async (t) => {
  const codex = sessionProcess('thread-close');
  let releases = 0;
  const harness = await createCodexTestInstance({
    processes: [codex],
    options: {
      sessionHome: async () => ({
        path: join(tmpdir(), 'codex-session-home'),
        async release() {
          releases += 1;
          if (releases === 1) throw new Error('transient close failure');
        },
      }),
    },
  });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));

  await assert.rejects(Promise.resolve(session.close({ reason: 'other' })), /transient close failure/u);
  assert.equal(releases, 1);
  await session.close({ reason: 'other' });
  await session.close({ reason: 'other' });
  assert.equal(releases, 2);
  assert.equal(codex.killed(), true);
});

// ------------------------------------------------------------------------------------------------
//                Authentication
// ------------------------------------------------------------------------------------------------

test('Codex authentication emits only bounded neutral progress', async (t) => {
  const login = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { platformFamily: 'linux' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: {
      loginId: 'login-123', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH',
      email: 'user@example.com',
    } },
    { method: 'account/login/completed', params: {
      loginId: 'login-123', success: true, error: null, login: 'raw-login-handle',
    } },
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [login] });
  t.after(() => harness.dispose());
  const { authentication } = harness.adapter;
  assert.equal(authentication.kind, 'supported');
  if (authentication.kind !== 'supported') return;

  const outputs = await Array.fromAsync(authentication.start({ attemptId: 'codex-auth-attempt', flow: 'device_code' }));
  assert.deepEqual(outputs.map(progressOf), ['process.started', 'process.ready', 'awaiting_user', 'completed']);
  const progress = outputs.flatMap((output) => output.kind === 'authentication' ? [output.progress] : []);
  assert.deepEqual(progress[0]?.interaction, {
    kind: 'device_code', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'ABCD-EFGH',
  });
  assert.equal(progress[0]?.providerLoginId, 'login-123');
  assert.equal(progress.at(-1)?.accountLabel, 'ChatGPT Plus Subscription');
  assert.deepEqual(login.sentMessages.flatMap((message) => 'method' in message && message.method === 'account/login/start'
    ? [message.params] : []), [{ type: 'chatgptDeviceCode' }]);
  assert.deepEqual(harness.spawned.map(({ purpose }) => purpose), ['probe', 'probe', 'login', 'probe'], 'the configuration and the account before the login, then the account after it');
  assert.equal(login.killed(), true);
  const serialized = JSON.stringify(outputs);
  assert.equal(serialized.includes('user@example.com'), false);
  assert.equal(serialized.includes('raw-login-handle'), false);
});
