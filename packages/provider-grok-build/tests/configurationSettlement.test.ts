// ------------------------------------------------------------------------------------------------
//                configurationSettlement.test.ts - Native settings rollback and reuse fencing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { AcpRequestError } from '@agen-ai/acp-transport';
import { grokBuildConfigOption } from '@agen-ai/provider-grok-build/testing';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';

import {
  createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID, grokBuildTurnCommand,
} from './support/grokBuildAdapterTestHarness.js';

const selectModel = { selection: { key: 'model', expectedCatalogRevision: 1, expectedFieldRevision: 1,
  value: { fieldKind: 'single_select', optionId: 'grok-4.5' },
} } as const;

for (const rollbackWorks of [true, false]) {
  test(rollbackWorks ? 'a rejected selection restores the actual Grok model before another turn'
    : 'an unverified Grok rollback leaves an unsettled mutation and fences reuse', async (t) => {
    let nativeModel = 'grok-4.7';
    const modelsDuringPrompts: string[] = [];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
      sessionNew: { sessionId: GROK_BUILD_TEST_THREAD_ID,
        configOptions: [grokBuildConfigOption('model', nativeModel)],
      },
      onRequest(message) {
        if (message.method !== 'session/set_config_option') return undefined;
        const { value } = message.params as { value: string };
        if (value === 'grok-4.5') nativeModel = 'grok-4.6';
        if (value === 'grok-4.7' && rollbackWorks) nativeModel = value;
        return { configOptions: [grokBuildConfigOption('model', nativeModel)] };
      },
      async onPrompt(turn) {
        modelsDuringPrompts.push(nativeModel);
        return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
      },
    } });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    assert.equal(session.configuration.kind, 'selectable');
    const receipt = await session.configuration.applyConfigurationSelection(selectModel);
    const next = { ...grokBuildTurnCommand(), turnId: parseAgentTurnId('after-selection') };
    if (rollbackWorks) {
      assert.equal(receipt.status, 'failed');
      assert.equal(receipt.error?.code, 'grok_build_configuration_not_applied');
      const outputs = await Array.fromAsync(session.startTurn(next).outputs);
      const final = outputs.at(-1);
      assert.equal(final?.kind === 'event' && final.event.type, 'turn.completed');
      assert.deepEqual(modelsDuringPrompts, ['grok-4.7']);
    } else {
      assert.equal(receipt.status, 'accepted');
      await assert.rejects(async () => Array.fromAsync(session.startTurn(next).outputs),
        { reasonCode: 'grok_build_configuration_outcome_uncertain' });
      assert.deepEqual(modelsDuringPrompts, []);
      await session.close({ reason: 'other' });
      assert.deepEqual(harness.peer.terminations, [1]);
    }
  });
}

test('a newer Grok model update supersedes the configuration acknowledgement and triggers verified rollback', async (t) => {
  let model = 'grok-4.7';
  let setterId: string | number | undefined;
  const selected: string[] = [];
  const prompts: string[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
        const { id } = JSON.parse(String(chunk));
        if (id === undefined || id !== setterId) return callback(null, chunk);
        const update = { jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId: GROK_BUILD_TEST_THREAD_ID,
          update: { sessionUpdate: 'model_changed', model_id: model = 'grok-4.6' },
        } };
        callback(null, `${String(chunk)}${JSON.stringify(update)}\n`);
      } }));
      return { ...child, stdout };
    },
  }, script: {
    sessionNew: { sessionId: GROK_BUILD_TEST_THREAD_ID, configOptions: [grokBuildConfigOption('model', model)] },
    onRequest(message) {
      if (message.method !== 'session/set_config_option') return undefined;
      model = (message.params as { value: string }).value;
      selected.push(model);
      if (model === 'grok-4.5') setterId = message.id;
      return { configOptions: [grokBuildConfigOption('model', model)] };
    },
    async onPrompt(turn) {
      prompts.push(model);
      return { stopReason: 'end_turn', _meta: { promptId: turn.promptId } };
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const receipt = await session.configuration.applyConfigurationSelection(selectModel);
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.error?.code, 'grok_build_configuration_not_applied');
  const outputs = await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs);
  assert.equal(outputs.at(-1)?.kind, 'event');
  assert.deepEqual(selected, ['grok-4.5', 'grok-4.7']);
  assert.deepEqual(prompts, ['grok-4.7']);
});

test('an entered Grok configuration setter timeout reports one diagnostic and fences the session', async (t) => {
  const held = Promise.withResolvers<Record<string, never>>();
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    limits: { requestTimeoutMs: 500 }, onDiagnostic: (value) => diagnostics.push(value),
  }, script: { onRequest(message) { return message.method === 'session/set_config_option' ? held.promise : undefined; } } });
  t.after(async () => { held.resolve({}); await harness.cleanup(); });
  const session = await harness.createSession();
  const { configuration } = session;
  assert.equal(configuration.kind, 'selectable');
  await assert.rejects(async () => configuration.applyConfigurationSelection(selectModel), (error) =>
    error instanceof Error && error.cause instanceof AcpRequestError && error.cause.reasonCode === 'acp_request_deadline_exceeded');
  await assert.rejects(async () => Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs),
    { name: 'AgentProviderContractError', message: 'Provider session cannot be reused after an incomplete operation.' });
  assert.equal(harness.peer.received.some(({ method }) => method === 'session/prompt'), false);
  await session.close({ reason: 'other' });
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_configuration_timeout']);
});
