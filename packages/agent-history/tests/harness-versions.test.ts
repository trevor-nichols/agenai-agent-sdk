import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import test from 'node:test';
import { createAcpExtensionRegistry } from '@agen-ai/acp-transport';
import { parseAgentProviderConversationId } from '@agen-ai/agent-protocol';
import { createCodexHistory, createCodexHistoryProcess, type CodexHistoryConnection } from '../dist/codex.js';
import { createGrokHistory, grokHistoryExtensions } from '../dist/grok.js';
import { createOpenCodeHistory } from '../dist/opencode.js';
import type { AgentHistory, AgentHistoryConversationRef } from '../src/index.js';
import { acpHistoryInitialization, createAcpHistoryPeer } from './helpers/acp-peer.js';
import { createClaudeFixture } from './helpers/claude-fixture.js';
import { createCodexFixture } from './helpers/codex-fixture.js';
import { createCursorFixture } from './helpers/cursor-fixture.js';
import { installHistoryWithSdk } from './helpers/installed-sdk.js';
import { createOpenCodeHttpPeer, openCodeHttpSession, openCodeJson } from './helpers/opencode-http-peer.js';

/** Newer than every release the readers were recorded against. */
const NEWER = '9.9.9';
const linux = process.platform === 'linux';
const linuxX64 = linux && process.arch === 'x64';

function ref(history: AgentHistory, id: string): AgentHistoryConversationRef {
  return { source: { providerKey: history.source.providerKey, sourceId: history.source.sourceId, generation: history.source.generation },
    conversationId: parseAgentProviderConversationId(id) };
}
function failure(expected: string, naming?: string) {
  return (error: unknown) => error instanceof Error && 'code' in error && error.code === expected
    && (naming === undefined || error.message.includes(naming));
}

test('borrowed Codex admits a newer reported release and names it when the store lacks an operation', async (t) => {
  const threadId = '20000001-1111-4111-8111-111111111111';
  const connection: CodexHistoryConnection = { runtimeVersion: NEWER, request: async (request) => Buffer.from(JSON.stringify(
    request.method === 'thread/read'
      ? { id: 1, result: { thread: { id: threadId, historyMode: 'legacy', cwd: '/synthetic/project', preview: 'Stored Codex conversation',
        createdAt: 1767268800, updatedAt: 1767268860, turns: [] } } }
      : { id: 1, error: { code: -32601, message: `${request.method} is not supported yet` } })) };
  const options = { sourceId: 'newer-codex', generation: 'one', scope: { kind: 'all_projects' as const },
    catalogPolicy: 'scan_and_repair' as const, resources: { kind: 'caller_owned' as const } };
  const history = createCodexHistory({ ...options, connection });
  t.after(() => history.close());
  if (history.lookup.status !== 'supported' || history.transcript.status !== 'supported') assert.fail('Codex lookup and transcript must be supported.');
  assert.equal((await history.lookup.get({ conversation: ref(history, threadId) })).title, 'Stored Codex conversation');
  await assert.rejects(history.transcript.read({ conversation: ref(history, threadId), limit: 1 }), failure('unsupported_scope', `Codex ${NEWER}`));
  for (const runtimeVersion of ['', ' 9.9.9', '9.9.9\n', 'x'.repeat(129)]) {
    assert.throws(() => createCodexHistory({ ...options, connection: { ...connection, runtimeVersion } }), failure('invalid_input'), JSON.stringify(runtimeVersion));
  }
});

function codexAppServer(userAgent: string): string {
  return `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/^{"id":\\([0-9]*\\),.*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{"userAgent":"%s"}}\\n' "$id" ${JSON.stringify(userAgent)} ;;
    *'"method":"thread/list"'*) printf '{"id":%s,"result":{"data":[],"nextCursor":null}}\\n' "$id" ;;
    *'"id":'*) printf '{"id":%s,"error":{"code":-32601,"message":"unsupported"}}\\n' "$id" ;;
  esac
done
`;
}

test('owned Codex admits any executable whose app-server reports a newer release and refuses a handshake without one',
  { skip: linuxX64 ? false : 'Owned Codex history requires Linux x86_64 with prlimit and Bubblewrap.', timeout: 30000 }, async (t) => {
    const fixture = await createCodexFixture();
    t.after(() => fixture.cleanup());
    const open = async (name: string, userAgent: string) => {
      const executable = join(fixture.root, name);
      await writeFile(executable, codexAppServer(userAgent), { mode: 0o700 });
      const history = await createCodexHistoryProcess({ sourceId: basename(fixture.root), generation: 'one', executable,
        configHome: fixture.configHome, scope: { kind: 'all_projects' }, catalogPolicy: 'scan_and_repair',
        resources: { kind: 'linux-prlimit-bubblewrap', resourceLauncher: '/usr/bin/prlimit', sandboxLauncher: '/usr/bin/bwrap', temporaryRoot: fixture.temporaryRoot } });
      t.after(() => history.close());
      if (history.catalog.status !== 'supported' || history.lookup.status !== 'supported') assert.fail('Codex catalog and lookup must be supported.');
      return { catalog: history.catalog.list, lookup: history.lookup.get, history };
    };
    const newer = await open('newer-app-server', `agenai_history/${NEWER} (Linux; x86_64) fixture`);
    assert.deepEqual((await newer.catalog({ limit: 1 })).items, []);
    await assert.rejects(newer.lookup({ conversation: ref(newer.history, fixture.ids.cli) }), failure('unsupported_scope', `Codex ${NEWER}`));
    const unreported = await open('unreported-app-server', 'agenai_history');
    await assert.rejects(unreported.catalog({ limit: 1 }), failure('unsupported_scope', 'did not report its release'));
  });

test('borrowed Grok admits any release identified by _meta.grokShell and keeps agentVersion informational', async (t) => {
  const sessionId = '70000001-1111-4111-8111-111111111111', projectPath = '/synthetic/grok';
  const peer = createAcpHistoryPeer({ extensions: createAcpExtensionRegistry(grokHistoryExtensions()), respond: (request) => request.method === '_x.ai/session/state'
    ? { result: { summary: { info: { id: sessionId, cwd: projectPath }, session_summary: 'Stored newer Grok metadata',
      created_at: '2026-10-21T00:00:00Z', updated_at: '2026-10-21T00:00:00Z' } } }
    : { error: { code: -32601, message: 'Method not found' } } });
  t.after(() => peer.close());
  const open = (meta: Record<string, unknown>, list = true, runtimeVersion = NEWER) => createGrokHistory({ sourceId: 'newer-grok', generation: 'one',
    scope: { kind: 'project', projectPath, worktrees: 'excluded' }, connection: { protocolProfile: 'schema-v1.23.0', runtimeVersion,
      initialization: { ...acpHistoryInitialization(list, 'synthetic-grok-history'), _meta: meta },
      resources: { kind: 'caller_owned', maxInboundFrameBytes: 1_048_576 },
      listSessions: (params, options) => peer.client.request('session/list', { ...params }, options),
      sessionState: (params, options) => peer.client.request('_x.ai/session/state', { ...params }, options),
      sessionUpdates: (params, options) => peer.client.request('_x.ai/session/updates', { ...params }, options) } });
  for (const meta of [{ grokShell: true, agentVersion: NEWER }, { grokShell: true }]) {
    const history = open(meta);
    t.after(() => history.close());
    if (history.lookup.status !== 'supported') assert.fail('Grok lookup must be supported.');
    assert.equal((await history.lookup.get({ conversation: ref(history, sessionId) })).title, 'Stored newer Grok metadata');
    await history.close();
  }
  assert.throws(() => open({ agentVersion: NEWER }), failure('unsupported_scope', '_meta.grokShell'));
  assert.throws(() => open({ grokShell: true, agentVersion: NEWER }, false), failure('unsupported_scope', `Grok Build ${NEWER}`));
  assert.throws(() => open({ grokShell: true }, true, ''), failure('invalid_input'));
});

test('OpenCode admits a natively updated server and names its reported release when an operation is missing', async (t) => {
  const server = await createOpenCodeHttpPeer((request, response) => {
    if (request.url === '/api/info') { openCodeJson(response, { version: NEWER, pid: process.pid, urls: [], paths: { tmp: '/synthetic/server-tmp' } }); return; }
    if (request.url?.startsWith('/api/session?')) { openCodeJson(response, { message: 'Not implemented' }, 501); return; }
    openCodeJson(response, { data: openCodeHttpSession() });
  });
  t.after(() => server.close());
  const history = await createOpenCodeHistory({ sourceId: 'newer-opencode', generation: 'one',
    scope: { kind: 'project', projectPath: '/synthetic/opencode-project', worktrees: 'excluded' },
    server: { baseUrl: server.endpoint, runtimeVersion: '2.1.2' }, resources: { kind: 'caller_owned' } });
  t.after(() => history.close());
  if (history.lookup.status !== 'supported' || history.catalog.status !== 'supported') assert.fail('OpenCode lookup and catalog must be supported.');
  assert.equal((await history.lookup.get({ conversation: ref(history, 'ses_ms005_http') })).title, 'Stored HTTP fixture conversation');
  await assert.rejects(history.catalog.list({ limit: 1 }), failure('unsupported_scope', `OpenCode ${NEWER}`));
});

test('Claude admits an installed Agent SDK reporting a newer release and names it when its session helpers are missing',
  { skip: linux ? false : 'Claude history workers require Linux prlimit.', timeout: 60000 }, async (t) => {
    const fixture = await createClaudeFixture();
    t.after(() => fixture.cleanup());
    const options = { sourceId: basename(fixture.root), generation: 'one', configHome: fixture.configHome,
      scope: { kind: 'project' as const, projectPath: fixture.projectPath, worktrees: 'excluded' as const },
      resources: { kind: 'linux-prlimit' as const, executable: '/usr/bin/prlimit', temporaryRoot: fixture.temporaryRoot } };
    for (const [name, sdk] of [['complete', import.meta.resolve('@anthropic-ai/claude-agent-sdk')], ['incomplete', null]] as const) {
      const dist = await installHistoryWithSdk(join(fixture.root, name), { name: '@anthropic-ai/claude-agent-sdk', version: NEWER, exports: { '.': sdk } });
      const { createClaudeHistory }: typeof import('../dist/claude.js') = await import(`${dist}/claude.js`);
      const history = await createClaudeHistory(options);
      t.after(() => history.close());
      if (history.catalog.status !== 'supported') assert.fail('Claude catalog must be supported.');
      if (sdk !== null) assert.equal((await history.catalog.list({ limit: 1 })).items.length, 1);
      else await assert.rejects(history.catalog.list({ limit: 1 }), failure('unsupported_scope', `Claude Agent SDK ${NEWER}`));
      await history.close();
    }
  });

test('Cursor admits an installed SDK reporting a newer release and names it when its local interface is missing',
  { skip: linuxX64 ? false : 'Cursor history workers require Linux x64 with prlimit.', timeout: 60000 }, async (t) => {
    const fixture = await createCursorFixture({ backend: 'jsonl' });
    t.after(() => fixture.cleanup());
    const options = { sourceId: basename(fixture.root), generation: 'one', store: { kind: 'jsonl' as const, path: fixture.storeRoot },
      scope: { kind: 'project' as const, projectPath: fixture.projectPath, worktrees: 'excluded' as const },
      resources: { kind: 'linux-prlimit' as const, executable: '/usr/bin/prlimit', temporaryRoot: fixture.temporaryRoot } };
    const real = { '.': import.meta.resolve('@cursor/sdk'), './sqlite': import.meta.resolve('@cursor/sdk/sqlite') };
    for (const [name, exports] of [['complete', real], ['incomplete', { '.': null }]] as const) {
      const dist = await installHistoryWithSdk(join(fixture.root, name), { name: '@cursor/sdk', version: NEWER, exports });
      const { createCursorHistory }: typeof import('../dist/cursor.js') = await import(`${dist}/cursor.js`);
      const history = await createCursorHistory(options);
      t.after(() => history.close());
      if (history.catalog.status !== 'supported') assert.fail('Cursor catalog must be supported.');
      if (exports === real) assert.equal((await history.catalog.list({ limit: 1 })).items.length, 1);
      else await assert.rejects(history.catalog.list({ limit: 1 }), failure('unsupported_scope', `Cursor SDK ${NEWER}`));
      await history.close();
    }
  });
