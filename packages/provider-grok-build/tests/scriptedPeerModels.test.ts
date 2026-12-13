// ------------------------------------------------------------------------------------------------
//                scriptedPeerModels.test.ts - Grok model refreshes across the scripted peer's wire
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { AcpRemoteError, createAcpClient } from '@agen-ai/acp-transport';
import { createScriptedGrokBuildProcess } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAcpExtensionRegistry } from '../src/node/acpExtensions.js';
import { GROK_BUILD_TEST_THREAD_ID } from './support/grokBuildAdapterTestHarness.js';
import { initializeWith, recordedModelRow, type GrokBuildRow } from './support/grokBuildReasoningEfforts.js';
import { A, X, modelState, withoutEffort } from './support/grokBuildWritePaths.js';

function reportedEffort(result: unknown) {
  return (result as { configOptions: { id: string; currentValue: string }[] })
    .configOptions.find(({ id }) => id === 'reasoning_effort')?.currentValue;
}

// W9, W13 (T15): a source-derived refresh feeds the default load and selector resolution.
for (const route of ['authenticate', 'prompt', 'injected stale rows'] as const) {
  test(`a scripted Grok refresh feeds the next load and effort selector (${route})`, { timeout: 5_000 }, async (t) => {
    const narrow = withoutEffort(A);
    const refreshed = modelState(A, narrow);
    const stale = route === 'injected stale rows';
    const peer = createScriptedGrokBuildProcess({
      initialize: initializeWith(modelState(A)),
      // Injected inconsistent evidence: announce updated rows while retaining the peer's old catalog.
      ...stale ? { injectStaleModelsOnRefresh: true } : {},
      onRequest(message, notify) {
        if (route !== 'prompt' && message.method === 'authenticate') notify('_x.ai/models/update', refreshed);
        return undefined;
      },
      async onPrompt({ notify }) {
        notify('_x.ai/models/update', refreshed);
        return { stopReason: 'end_turn' };
      },
    });
    const cwd = '/fixture/workspace';
    const child = peer.processFactory({ command: 'scripted-grok', args: [], cwd, env: {} });
    const refreshes: unknown[] = [];
    const client = createAcpClient({ stdout: child.stdout, stdin: child.stdin, schemaProfile: 'v0.11.4', schemaChannel: 'unstable',
      extensions: createGrokBuildAcpExtensionRegistry(),
      notificationHandlers: {
        '_x.ai/models/update': ({ params }) => { refreshes.push(params); },
        '_x.ai/session_notification': () => undefined,
        'session/update': () => undefined,
      },
    });
    t.after(async () => { try { await client.dispose(); } finally { await child.terminate(); } });
    await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    await client.request('authenticate', { methodId: 'cached_token' });
    const sessionId = GROK_BUILD_TEST_THREAD_ID;
    if (route === 'prompt') {
      await client.request('session/new', { cwd, mcpServers: [] });
      await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Refresh the model list' }] });
    }
    const loaded = await client.request('session/load', { sessionId, cwd, mcpServers: [] });
    const row = (loaded as { models: { availableModels: GrokBuildRow[] } }).models.availableModels.find(({ modelId }) => modelId === A);
    const setEffort = (value: string) => client.request('session/set_config_option', { sessionId, configId: 'reasoning_effort', value });
    const [selected] = await Promise.allSettled([setEffort(X)]);
    if (selected.status === 'rejected' && !(selected.reason instanceof AcpRemoteError)) throw selected.reason;
    const outcome = selected.status === 'fulfilled' ? reportedEffort(selected.value) : selected.reason.code;
    assert.deepEqual(refreshes, [refreshed]);
    assert.deepEqual({ row, outcome }, stale ? { row: recordedModelRow(A), outcome: X } : { row: narrow, outcome: -32602 });
    assert.equal(reportedEffort(await setEffort('high')), 'high');
  });
}
