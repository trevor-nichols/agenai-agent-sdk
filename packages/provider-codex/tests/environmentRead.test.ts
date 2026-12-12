// ------------------------------------------------------------------------------------------------
//                environmentRead.test.ts - Native environment reads into one snapshot - Dependencies: environment/read, environment/snapshot
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';

import { readCodexNativeEnvironment } from '../src/node/environment/read.js';
import { createCodexEnvironmentSnapshot } from '../src/node/environment/snapshot.js';
import type { CodexJsonValue } from '../src/node/protocol.js';
import { createCodexEnvironmentFixture as fixture } from './support/environmentFixture.js';

function snapshotOf(native: Awaited<ReturnType<typeof readCodexNativeEnvironment>>) {
  return createCodexEnvironmentSnapshot({ environmentId: parseAgentEnvironmentId('environment-a'), revision: 1,
    observedAt: '2026-09-08T00:00:00.000Z', extent: 'session', native, invocationQualified: () => false });
}

test('Codex native reads bind exact CWD/thread and emit one receipt before any native request', async (t) => {
  const { client, transport } = fixture();
  t.after(() => client.close());
  let starts = 0;
  const native = await readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', threadId: 'thread-a', signal: new AbortController().signal,
    onProviderExecutionStarted() { starts++; assert.equal(transport.sentMessages.length, 0); },
  });
  assert.equal(starts, 1);
  assert.deepEqual(transport.sentMessages.map((message) => 'method' in message ? message.method : ''), ['skills/list', 'plugin/installed', 'app/installed', 'mcpServerStatus/list']);
  assert.deepEqual(transport.sentMessages[0] && 'params' in transport.sentMessages[0] ? transport.sentMessages[0].params : undefined, { cwds: ['/workspace/a'], forceReload: true });
  assert.deepEqual(transport.sentMessages.slice(2).map((message) => 'params' in message ? message.params?.threadId : undefined), ['thread-a', 'thread-a']);
  const snapshot = snapshotOf(native);
  assert.equal(snapshot.content.kind, 'available');
  if (snapshot.content.kind === 'available') assert.equal(snapshot.content.completeness, 'partial');
  assert.equal(snapshot.commands.kind, 'unsupported');
});

test('Codex read stops before all native requests if the durable start observer fails', async (t) => {
  const { client, transport } = fixture();
  t.after(() => client.close());
  const failure = new Error('journal unavailable');
  await assert.rejects(readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: new AbortController().signal,
    onProviderExecutionStarted() { throw failure; },
  }), (error: unknown) => error === failure);
  assert.equal(transport.sentMessages.length, 0);
});

test('wrong native CWD is unavailable while independent installed and MCP observations remain readable', async (t) => {
  const { client } = fixture((request) => request.method === 'skills/list' ? { data: [{ cwd: '/workspace/b', skills: [], errors: [] }] } : undefined);
  t.after(() => client.close());
  const native = await readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: new AbortController().signal });
  assert.equal(native.skills.kind, 'unavailable');
  assert.equal(native.plugins.kind, 'available');
  assert.equal(native.mcp.kind, 'available');
});

test('repeating MCP cursors terminate after bounded reads and never publish a complete empty catalog', async (t) => {
  let reads = 0;
  const { client } = fixture((request) => {
    if (request.method !== 'mcpServerStatus/list') return undefined;
    reads++;
    return { data: [], nextCursor: 'repeat' };
  });
  t.after(() => client.close());
  const native = await readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: new AbortController().signal });
  assert.equal(reads, 2);
  assert.equal(native.mcp.kind, 'unavailable');
  const snapshot = snapshotOf(native);
  assert.equal(snapshot.integrations.kind, 'available');
  if (snapshot.integrations.kind === 'available') assert.equal(snapshot.integrations.completeness, 'partial');
});

test('App enrichment cannot add an uninstalled connector or confer directory callability', async (t) => {
  const { client } = fixture((request): CodexJsonValue | undefined => request.method === 'app/installed'
    ? { apps: [{ id: 'installed', enabled: true, callable: false }] }
    : request.method === 'app/read' ? { apps: [{ id: 'directory-only', name: 'Discoverable App' }], missingAppIds: [] } : undefined);
  t.after(() => client.close());
  const native = await readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: new AbortController().signal });
  assert.equal(native.apps.kind, 'unavailable');
});

test('cancellation before discovery never sends a native request', async (t) => {
  const { client, transport } = fixture();
  t.after(() => client.close());
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: controller.signal }));
  assert.equal(transport.sentMessages.length, 0);
});

test('an installed plugin remains visible when its detail metadata is unavailable', async (t) => {
  const { client } = fixture((request) => request.method === 'plugin/installed' ? {
    marketplaces: [{ name: 'approved', path: '/protected/marketplace', plugins: [{
      id: 'plugin-a', name: 'Review package', installed: true, enabled: false,
    }] }], marketplaceLoadErrors: [],
  } : undefined);
  t.after(() => client.close());
  const native = await readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: new AbortController().signal });
  const snapshot = snapshotOf(native);
  assert.equal(snapshot.extensions.kind, 'available');
  if (snapshot.extensions.kind !== 'available') throw new Error('unavailable');
  assert.equal(snapshot.extensions.completeness, 'partial');
  assert.equal(snapshot.extensions.catalog.extensions.length, 1);
  assert.deepEqual(snapshot.extensions.catalog.extensions[0]!.installation, { kind: 'known', value: true });
  assert.deepEqual(snapshot.extensions.catalog.extensions[0]!.enablement, { kind: 'known', value: false });
});

test('portable catalog capacity failure leaves other native domains observable', async (t) => {
  const { client } = fixture((request) => request.method === 'skills/list' ? {
    data: [{ cwd: '/workspace/a', errors: [], skills: Array.from({ length: 400 }, (_, index) => ({
      name: `Skill ${index}`, description: 'x'.repeat(2_000), path: `/workspace/a/skill-${index}/SKILL.md`, enabled: true, scope: 'repo',
    })) }],
  } : undefined);
  t.after(() => client.close());
  const native = await readCodexNativeEnvironment({ client, workingDirectory: '/workspace/a', signal: new AbortController().signal });
  const snapshot = snapshotOf(native);
  assert.deepEqual(snapshot.content, { kind: 'unavailable', reasons: ['capacity_exceeded'] });
  assert.equal(snapshot.extensions.kind, 'available');
  assert.equal(snapshot.integrations.kind, 'available');
});
