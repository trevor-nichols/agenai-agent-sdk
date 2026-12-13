// ------------------------------------------------------------------------------------------------
//                nativeSurfaceEnvironment.test.ts - Codex's plugin and connector details and connector invalidation through the public driver - Dependencies: environmentFixture
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonValue } from '../src/node/protocol.js';
import { createEnvironmentSession } from './support/environmentFixture.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const PLUGIN = { id: 'docs@local', name: 'docs', version: '1.2.0', localVersion: null, installed: true, enabled: true };
const marketplacePath = (workingDirectory: string) => `${workingDirectory}/.agents/plugins/marketplace.json`;

function answer(request: CodexAppServerRequest, workingDirectory: string): CodexJsonValue | undefined {
  switch (request.method) {
    case 'plugin/installed':
      return { marketplaces: [{ name: 'local', path: marketplacePath(workingDirectory), plugins: [PLUGIN] }], marketplaceLoadErrors: [] };
    case 'plugin/read':
      return { plugin: {
        summary: PLUGIN, description: '  Search the docs.\n', skills: [{ name: 'docs:search', path: '/plugins/docs/skills/search/SKILL.md', enabled: true }],
        hooks: [{ key: 'docs-hook', eventName: 'preToolUse' }], apps: [{ id: 'connector_docs', name: 'Docs Connector' }],
        appTemplates: [{ name: 'Docs Template' }], mcpServers: ['docs-mcp'], scheduledTasks: [{ name: 'Nightly index' }],
      } };
    case 'app/installed':
      return { apps: [{ id: 'connector_docs', runtimeName: 'docs_runtime', enabled: true, callable: true }] };
    case 'app/read':
      return { apps: [{ id: 'connector_docs', name: 'Docs Connector', description: 'Reads the team wiki.' }], missingAppIds: [] };
    default:
      return undefined;
  }
}

// ------------------------------------------------------------------------------------------------
//                Details
// ------------------------------------------------------------------------------------------------

test("an installed plugin's components and a connector's name come from Codex's plugin/read and app/read", async (t) => {
  const fixture = await createEnvironmentSession(t, { answer });
  const snapshot = await fixture.read();
  const workingDirectory = fixture.harness.workingDirectory;
  assert.deepEqual(fixture.server.request('plugin/read')?.params, { pluginName: 'docs', marketplacePath: marketplacePath(workingDirectory) });
  assert.deepEqual(fixture.server.request('app/read')?.params, { appIds: ['connector_docs'], includeTools: false, threadId: 'thread-environment' });

  if (snapshot.extensions.kind !== 'available') throw new Error('Codex plugins are available.');
  assert.equal(snapshot.extensions.completeness, 'complete');
  assert.deepEqual(snapshot.extensions.catalog.extensions.map(({ name, summary, version, components }) =>
    ({ name, summary, version, components: components.map(({ kind, name: component }) => [kind, component]) })), [{
    name: 'docs', summary: 'Search the docs.', version: '1.2.0', components: [
      ['skill', 'docs:search'], ['hook', 'preToolUse'], ['connector', 'Docs Connector'], ['other', 'Docs Template'],
      ['mcp_server', 'docs-mcp'], ['scheduled_task', 'Nightly index'],
    ],
  }]);

  if (snapshot.integrations.kind !== 'available') throw new Error('Codex integrations are available.');
  assert.deepEqual(snapshot.integrations.catalog.integrations.flatMap((integration) => integration.kind === 'connector'
    ? [[integration.name, integration.description, integration.health]] : []), [['Docs Connector', 'Reads the team wiki.', 'ready']]);
});

// ------------------------------------------------------------------------------------------------
//                Invalidation
// ------------------------------------------------------------------------------------------------

test("Codex's app/list/updated and an MCP server's startup status invalidate only the environment's integrations", async (t) => {
  const notifications: readonly (CodexAppServerInboundMessage & { method: string })[] = [
    { method: 'app/list/updated', params: { data: [] } },
    { method: 'mcpServer/startupStatus/updated', params: { name: 'docs', status: 'ready', threadId: null, error: null, failureReason: null } },
  ];
  for (const notification of notifications) {
    await t.test(notification.method, async (child) => {
      const fixture = await createEnvironmentSession(child, { answer });
      const watch = new AbortController();
      child.after(() => watch.abort());
      await fixture.read();
      const invalidations = fixture.watch(watch.signal);
      const next = invalidations.next();
      for (let tick = 0; tick < 8; tick += 1) await new Promise<void>((resolve) => setImmediate(resolve));
      fixture.server.process.push(notification);
      // A skills change after it is the sentinel: the first invalidation must be the integrations one.
      fixture.server.process.push({ method: 'skills/changed', params: {} });
      assert.deepEqual(await next, { done: false, value: { environmentId: fixture.environmentId, domains: ['integrations'] } });
    });
  }
});

test("an MCP server's failed start still reaches a running turn as a warning while the environment is watched", async (t) => {
  const fixture = await createEnvironmentSession(t, { answer });
  const watch = new AbortController();
  t.after(() => watch.abort());
  await fixture.read();
  const invalidation = fixture.watch(watch.signal).next();
  const held = fixture.server.hold('turn/start');
  const outputs = fixture.turn([{ type: 'text', text: 'Hello' }]);
  const request = await held.reached;
  const turn = { id: 'native-turn-watched', items: [], status: 'inProgress' };
  const push = (message: CodexAppServerInboundMessage) => fixture.server.process.push(message);
  push({ id: request.id, result: { turn } });
  push({ method: 'turn/started', params: { threadId: 'thread-environment', turn } });
  push({ method: 'mcpServer/startupStatus/updated',
    params: { name: 'docs', status: 'failed', threadId: null, error: 'The docs server needs a new sign-in.', failureReason: null } });
  push({ method: 'turn/completed', params: { threadId: 'thread-environment', turn: { ...turn, status: 'completed' } } });

  const events = (await outputs).flatMap((output) => output.kind === 'event' ? [output.event] : []);
  assert.deepEqual(events.flatMap((event) => event.type === 'runtime.warning' ? [[event.payload.code, event.payload.message]] : []),
    [['codex_mcp_server_startup_failed', 'The docs server needs a new sign-in.']]);
  assert.deepEqual(events.at(-1)?.type === 'turn.completed' ? events.at(-1)?.payload : undefined,
    { structuredOutput: { kind: 'not_requested' }, outcome: 'completed' });
  assert.deepEqual(await invalidation, { done: false, value: { environmentId: fixture.environmentId, domains: ['integrations'] } });
});
