// ------------------------------------------------------------------------------------------------
//                environmentClient.test.ts - Native environment read and invalidation coverage - Dependencies: client, environment/invalidations
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';

import { CodexAppServerClient } from '../src/node/client.js';
import { CODEX_ENVIRONMENT_INVALIDATION_MAX_SUBSCRIBERS } from '../src/node/environment/invalidations.js';
import type { CodexAppServerRequest } from '../src/node/protocol.js';
import { createScriptedCodexAppServerTransport, type ScriptedCodexAppServerTransport } from '../src/node/transport.js';

function createClient(transport: ScriptedCodexAppServerTransport): CodexAppServerClient {
  return new CodexAppServerClient({ transport, idPrefix: 'codex-environment-client-test' });
}

async function waitForSentMethod(transport: ScriptedCodexAppServerTransport, method: string): Promise<CodexAppServerRequest> {
  const deadline = Date.now() + 1_000;
  while (true) {
    const request = [...transport.sentMessages].reverse().find((message): message is CodexAppServerRequest => (
      'id' in message && 'method' in message && message.method === method
    ));
    if (request) return request;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('Codex client sends the pinned native environment read request shapes', async (t) => {
  const transport = createScriptedCodexAppServerTransport();
  const client = createClient(transport);
  t.after(() => client.close());

  let skillReadStarts = 0;
  const skills = client.listSkills({
    cwds: ['/workspace/a', '/workspace/b'], forceReload: true, onProviderExecutionStarted: () => { skillReadStarts += 1; },
  });
  assert.equal(skillReadStarts, 1);
  const skillsRequest = await waitForSentMethod(transport, 'skills/list');
  assert.deepEqual(skillsRequest.params, { cwds: ['/workspace/a', '/workspace/b'], forceReload: true });
  transport.push({ id: skillsRequest.id, result: { data: [] } });
  assert.deepEqual(await skills, { data: [] });

  let extraRootStarts = 0;
  const extraRoots = client.setSkillExtraRoots({
    extraRoots: ['/workspace/a/.agents/skills'], signal: new AbortController().signal,
    onProviderExecutionStarted: () => { extraRootStarts += 1; },
  });
  assert.equal(extraRootStarts, 1);
  const extraRootsRequest = await waitForSentMethod(transport, 'skills/extraRoots/set');
  assert.deepEqual(extraRootsRequest.params, { extraRoots: ['/workspace/a/.agents/skills'] });
  transport.push({ id: extraRootsRequest.id, result: { ok: true } });
  assert.deepEqual(await extraRoots, { ok: true });

  const installedPlugins = client.listInstalledPlugins({ cwds: ['/workspace/a'] });
  const installedPluginsRequest = await waitForSentMethod(transport, 'plugin/installed');
  assert.deepEqual(installedPluginsRequest.params, { cwds: ['/workspace/a'] });
  transport.push({ id: installedPluginsRequest.id, result: { marketplaces: [] } });
  assert.deepEqual(await installedPlugins, { marketplaces: [] });

  const plugin = client.readPlugin({
    pluginName: 'qualification-package', marketplacePath: '/workspace/a/.agents/plugins/marketplace.json', remoteMarketplaceName: null,
  });
  const pluginRequest = await waitForSentMethod(transport, 'plugin/read');
  assert.deepEqual(pluginRequest.params, {
    pluginName: 'qualification-package', marketplacePath: '/workspace/a/.agents/plugins/marketplace.json', remoteMarketplaceName: null,
  });
  transport.push({ id: pluginRequest.id, result: { plugin: {} } });
  assert.deepEqual(await plugin, { plugin: {} });

  const apps = client.listInstalledApps({ forceRefresh: false, threadId: null });
  const appsRequest = await waitForSentMethod(transport, 'app/installed');
  assert.deepEqual(appsRequest.params, { forceRefresh: false, threadId: null });
  transport.push({ id: appsRequest.id, result: { apps: [] } });
  assert.deepEqual(await apps, { apps: [] });

  const appMetadata = client.readApps({ appIds: ['calendar', 'mail'], includeTools: true, threadId: 'thread-1' });
  const appMetadataRequest = await waitForSentMethod(transport, 'app/read');
  assert.deepEqual(appMetadataRequest.params, { appIds: ['calendar', 'mail'], includeTools: true, threadId: 'thread-1' });
  transport.push({ id: appMetadataRequest.id, result: { apps: [], missingAppIds: ['calendar', 'mail'] } });
  assert.deepEqual(await appMetadata, { apps: [], missingAppIds: ['calendar', 'mail'] });

  const mcp = client.listMcpServerStatus({ cursor: 'cursor-1', detail: 'full', limit: 10, threadId: 'thread-1' });
  const mcpRequest = await waitForSentMethod(transport, 'mcpServerStatus/list');
  assert.deepEqual(mcpRequest.params, { cursor: 'cursor-1', detail: 'full', limit: 10, threadId: 'thread-1' });
  transport.push({ id: mcpRequest.id, result: { data: [], nextCursor: null } });
  assert.deepEqual(await mcp, { data: [], nextCursor: null });

  const defaultDetailMcp = client.listMcpServerStatus({ signal: new AbortController().signal });
  const defaultDetailRequest = await waitForSentMethod(transport, 'mcpServerStatus/list');
  assert.deepEqual(defaultDetailRequest.params, { detail: 'toolsAndAuthOnly' });
  transport.push({ id: defaultDetailRequest.id, result: { data: [] } });
  assert.deepEqual(await defaultDetailMcp, { data: [] });
});

test('Codex invalidation subscriptions stay separate from request and turn messages', async (t) => {
  const transport = createScriptedCodexAppServerTransport();
  const client = createClient(transport);
  const controller = new AbortController();
  const iterator = client.subscribeEnvironmentInvalidations({ signal: controller.signal })[Symbol.asyncIterator]();
  t.after(async () => {
    await iterator.return?.();
    controller.abort();
    await client.close();
  });

  const first = iterator.next();
  transport.push({ method: 'skills/changed', params: {} });
  assert.deepEqual(await first, { done: false, value: 'skills/changed' });

  const request = client.readConfig();
  const requestMessage = await waitForSentMethod(transport, 'config/read');
  const turnResult = client.startTurn({ threadId: 'thread-1', input: [] });
  const turnRequest = await waitForSentMethod(transport, 'turn/start');

  const second = iterator.next();
  transport.push({ method: 'app/list/updated', params: { data: [] } });
  assert.deepEqual(await second, { done: false, value: 'app/list/updated' });

  const turnStarted = { method: 'turn/started', params: { threadId: 'thread-1', turn: { id: 'turn-1' } } } as const;
  transport.push(turnStarted);
  assert.deepEqual([await client.readMessage(), await client.readMessage(), await client.readMessage()], [
    { method: 'skills/changed', params: {} }, { method: 'app/list/updated', params: { data: [] } }, turnStarted,
  ]);

  transport.push({ id: requestMessage.id, result: { ok: true } });
  transport.push({ id: turnRequest.id, result: { turn: { id: 'turn-1' } } });
  assert.deepEqual(await request, { ok: true });
  assert.deepEqual(await turnResult, { turn: { id: 'turn-1' } });
});

test('Codex invalidations coalesce to one latest event per native kind', async (t) => {
  const transport = createScriptedCodexAppServerTransport();
  const client = createClient(transport);
  t.after(() => client.close());
  const iterator = client.subscribeEnvironmentInvalidations()[Symbol.asyncIterator]();

  transport.push({ method: 'skills/changed', params: { revision: 1 } });
  transport.push({ method: 'skills/changed', params: { revision: 2 } });
  transport.push({ method: 'app/list/updated', params: { revision: 1 } });
  transport.push({ method: 'app/list/updated', params: { revision: 2 } });
  for (let index = 0; index < 4; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));

  const invalidations = [await iterator.next(), await iterator.next()];
  assert.deepEqual(invalidations.map((entry) => entry.value).sort(), ['app/list/updated', 'skills/changed']);

  const pending = iterator.next();
  await iterator.return?.();
  assert.deepEqual(await pending, { done: true, value: undefined });
});

test('Codex invalidation subscriptions enforce bounded capacity and abort cleanup', async (t) => {
  const transport = createScriptedCodexAppServerTransport();
  const client = createClient(transport);
  const subscriptions: ReturnType<CodexAppServerClient['subscribeEnvironmentInvalidations']>[] = [];
  t.after(async () => {
    for (const subscription of subscriptions) subscription.close();
    await client.close();
  });
  for (let index = 0; index < CODEX_ENVIRONMENT_INVALIDATION_MAX_SUBSCRIBERS; index += 1) {
    subscriptions.push(client.subscribeEnvironmentInvalidations());
  }
  assert.throws(() => client.subscribeEnvironmentInvalidations(), /subscription capacity is exhausted/u);
  subscriptions.shift()?.close();

  const controller = new AbortController();
  const iterator = client.subscribeEnvironmentInvalidations({ signal: controller.signal })[Symbol.asyncIterator]();
  const pending = iterator.next();
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort();
  assert.deepEqual(await pending, { done: true, value: undefined });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  const closedController = new AbortController();
  const closedIterator = client.subscribeEnvironmentInvalidations({ signal: closedController.signal })[Symbol.asyncIterator]();
  const closedPending = closedIterator.next();
  await client.close();
  assert.deepEqual(await closedPending, { done: true, value: undefined });
  assert.equal(getEventListeners(closedController.signal, 'abort').length, 0);
});
