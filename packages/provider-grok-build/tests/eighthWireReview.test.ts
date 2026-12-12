// ------------------------------------------------------------------------------------------------
//                eighthWireReview.test.ts - Grok configuration snapshots and write admission
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform, Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { GrokBuildProcess, GrokBuildProcessFactory } from '@agen-ai/provider-grok-build/node';
import { GROK_BUILD_RECORDED_INITIALIZE, grokBuildConfigOption, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import { grokBuildModelState } from '../src/node/effectiveSettings.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

const recorded = GROK_BUILD_RECORDED_INITIALIZE().initialize as { _meta: { modelState: unknown } };
const effectiveSettings = { ...grokBuildModelState(recorded._meta.modelState), permissionModes: ['default', 'plan'] };
const selection = (key: string, optionId: string) => ({
  key, expectedCatalogRevision: 1, expectedFieldRevision: 1,
  value: { fieldKind: 'single_select' as const, optionId },
});

function appendSnapshot(child: GrokBuildProcess, target: () => string | number | undefined, options: () => GrokBuildJson[]) {
  const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
    const { id } = JSON.parse(String(chunk));
    if (id === undefined || id !== target()) return callback(null, chunk);
    const after = { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'config_option_update', configOptions: options(),
    } } };
    callback(null, `${String(chunk)}${JSON.stringify(after)}\n`);
  } }));
  return { ...child, stdout };
}

test('a full Grok configuration snapshot withdraws a previously acknowledged permission mode', async (t) => {
  let loadId: string | number | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { effectiveSettings, provider: {
    processFactory(launch) { return appendSnapshot(harness.peer.processFactory(launch), () => loadId, () => []); },
  }, script: {
    onRequest(message) {
      if (message.method !== 'session/load' || loadId !== undefined) return undefined;
      loadId = message.id;
      return { configOptions: [grokBuildConfigOption('permission_mode', 'plan')] };
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const receipt = await session.configuration.applyConfigurationSelection({ selection: selection('permission_mode', 'plan') });
  assert.deepEqual([receipt.status, receipt.error?.code], ['failed', 'grok_build_permission_mode_not_confirmed']);
  await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs);
  assert.deepEqual(harness.peer.launches.at(-1)?.args, ['agent', 'stdio']);
});

test('Grok model setting and rollback both use the advertised selector id', async (t) => {
  const configId = 'native-model-selector';
  const option = (value: string) => ({ ...grokBuildConfigOption(configId, value) as Record<string, GrokBuildJson>, category: 'model' });
  let setterId: string | number | undefined;
  let model = 'grok-4.7';
  const submitted: string[][] = [];
  const prompts: string[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    processFactory(launch) { return appendSnapshot(harness.peer.processFactory(launch), () => setterId, () => [option(model = 'grok-4.6')]); },
  }, script: {
    sessionNew: { sessionId, configOptions: [option(model)] },
    onRequest(message) {
      if (message.method !== 'session/set_config_option') return undefined;
      const { configId: id, value } = message.params as { configId: string; value: string };
      submitted.push([id, value]);
      model = value;
      if (value === 'grok-4.5') setterId = message.id;
      return { configOptions: [option(model)] };
    },
    async onPrompt(turn) { prompts.push(model); return done(turn); },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const receipt = await session.configuration.applyConfigurationSelection({ selection: selection('model', 'grok-4.5') });
  assert.equal(receipt.status, 'failed');
  assert.deepEqual(submitted, [[configId, 'grok-4.5'], [configId, 'grok-4.7']]);
  await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs);
  assert.deepEqual(prompts, ['grok-4.7']);
});

for (const operation of ['model selection', 'compaction'] as const) {
  test(`a Grok ${operation} aborted before the write leaves no execution, output, or session fence`, { timeout: 6_000 }, async (t) => {
    const release = Promise.withResolvers<void>();
    const processFactory: GrokBuildProcessFactory = (launch) => {
      const child = harness.peer.processFactory(launch);
      const stdin = new Writable({ write(chunk, _encoding, callback) {
        const { method } = JSON.parse(String(chunk));
        child.stdin.write(chunk, (error) => {
          if (method === 'session/new' && !error) void release.promise.then(() => callback());
          else callback(error);
        });
      } });
      return { ...child, stdin };
    };
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { processFactory } });
    t.after(async () => { release.resolve(); await harness.cleanup(); });
    const session = await harness.createSession();
    assert.equal(session.configuration.kind, 'selectable');
    assert.equal(session.operations.kind, 'supported');
    const controller = new AbortController();
    const callback = { started: 0, outputs: 0 };
    const execution = { signal: controller.signal, onProviderExecutionStarted() { callback.started += 1; } };
    const pending = operation === 'model selection'
      ? Promise.resolve(session.configuration.applyConfigurationSelection({ ...execution, selection: selection('model', 'grok-4.5') }))
      : Promise.resolve(session.operations.invokeOperation({ ...execution,
        invocation: { invocationId: parseAgentOperationInvocationId('aborted-compact'),
          operationId: parseAgentOperationId('compact-context'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('aborted-compact-observation'),
        onOutput() { callback.outputs += 1; },
      }));
    const rejection = assert.rejects(pending, { name: 'AbortError' });
    await setTimeout(100);
    controller.abort();
    release.resolve();
    await rejection;
    assert.deepEqual(callback, { started: 0, outputs: 0 });
    assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/set_config_option' || method === 'session/prompt'), []);
    const output = (await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs)).at(-1);
    assert.equal(output?.kind === 'event' && output.event.type === 'turn.completed' && output.event.payload.outcome, 'completed');
    assert.equal(harness.peer.launches.length, 1);
  });
}
