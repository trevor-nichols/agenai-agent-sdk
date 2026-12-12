// ------------------------------------------------------------------------------------------------
//                credentialConfigurationReads.test.ts - Codex's configuration is read before a process of its scope starts, until a read succeeds - Dependencies: processInstance, displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { createCodexProcessInstance } from './support/processInstance.js';

const readQuotaTwice = async (quota: { kind: string; query?: (input: { signal: AbortSignal }) => Promise<unknown> }) => {
  assert.ok(quota.kind === 'query_and_observe' && quota.query);
  for (let read = 0; read < 2; read += 1) await quota.query({ signal: new AbortController().signal });
};

test('a configuration read whose Codex cannot start is reported once, and read again before the next process of its scope', async (t) => {
  const codex = await createCodexProcessInstance(t, { spawn: (purpose) => purpose === 'probe' ? { kind: 'throw' } : { kind: 'answer' } });
  await readQuotaTwice(codex.instance.accountQuota as never);
  assert.deepEqual(codex.spawned.map(({ purpose }) => purpose), ['probe', 'account_quota', 'probe', 'account_quota']);
  assert.deepEqual(codex.diagnostics.map(({ reasonCode }) => reasonCode), ['codex_app_server_spawn_failed', 'codex_app_server_spawn_failed']);
});

test('a configuration read that succeeded is not repeated for its scope', async (t) => {
  const codex = await createCodexProcessInstance(t);
  await readQuotaTwice(codex.instance.accountQuota as never);
  assert.deepEqual(codex.spawned.map(({ purpose }) => purpose), ['probe', 'account_quota', 'account_quota']);
  assert.deepEqual(codex.diagnostics, []);
});

test('a Codex without config/read names no credentials there, so its scope is not probed again', async () => {
  const unknown = (request: { id: unknown }) => ({ id: request.id, error: {
    code: -32600, message: 'Invalid request: unknown variant `config/read`, expected one of `initialize`, `thread/start`',
  } }) as CodexAppServerInboundMessage;
  await withPlantingInstance({ harnessLogin: true, answers: { 'config/read': unknown } }, async (codex) => {
    await readQuotaTwice(codex.instance.accountQuota as never);
    // One scope probe, then each quota process asks its own read once, and Codex's refusal ends its hold.
    const asked = codex.processes.map((process) => process.sentMessages.filter((message) => 'method' in message && message.method === 'config/read').length);
    assert.deepEqual(asked, [1, 1, 1]);
  });
});

test("each Codex home's configuration is read before a session in it starts, even in the same working directory", async (t) => {
  const homes = ['/srv/codex-homes/configuration-a', '/srv/codex-homes/configuration-b'];
  let opened = 0;
  const harness = await createCodexTestInstance({
    processes: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('method' in message) || !('id' in message)) return;
      const id = message.id as CodexJsonRpcId;
      if (message.method === 'initialize') codex.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
      else if (message.method === 'config/read') codex.push({ id, result: { config: {} } });
      if (message.method === 'thread/start') codex.push({ id, result: { thread: { id: `thread-${message.id}` } } });
    }),
    options: { sessionHome: async () => ({ path: homes[opened++]!, release: async () => undefined }) },
  });
  t.after(() => harness.dispose());
  for (const sessionId of ['codex-configuration-a', 'codex-configuration-b']) {
    const session = await harness.adapter.createSession(codexSessionInput(harness, { sessionId }));
    await session.close({ reason: 'other' });
  }
  const probed = harness.spawned.flatMap(({ purpose, env }) => purpose === 'probe' ? [env.CODEX_HOME ?? null] : []);
  for (const home of homes) assert.equal(probed.filter((probe) => probe === home).length, 2, `${home}: its account, then its configuration`);
});
