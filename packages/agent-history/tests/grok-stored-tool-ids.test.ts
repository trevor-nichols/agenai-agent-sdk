import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createAcpExtensionRegistry } from '@agen-ai/acp-transport';
import { createGrokHistory, grokHistoryExtensions, type GrokHistoryConnection } from '../dist/grok.js';
import { parseAgentHistoryConversationRef } from '../dist/index.js';
import type { AgentHistoryRecord } from '../src/index.js';
import { acpHistoryInitialization, createAcpHistoryPeer } from './helpers/acp-peer.js';

const sessionId = '70000002-2222-4222-8222-222222222222', projectPath = '/synthetic/grok';
/** The shape Grok 2.0.15 sent on stdout on its logged-in route; whether Grok stores that shape is not verified. */
const LOGGED_IN = 'hosted_mcp-0123456789abcdef0123456789abcdef\ncall_0f3a9c2e-7b41-4d8a-9e15-c6b2d7f80a13';
const digest = (id: string) => `grok-tool-sha256-${createHash('sha256').update(JSON.stringify(id)).digest('hex')}`;
const IDS: readonly (readonly [native: string, callId: string])[] = [
  [LOGGED_IN, digest(LOGGED_IN)], ['', digest('')], ['f'.repeat(600), digest('f'.repeat(600))], ['stored-tool-call-1', 'stored-tool-call-1'],
];

test('a stored Grok call and its result keep one call id for every tool call id ACP allows', async (t) => {
  const rows = IDS.flatMap(([toolCallId], index) => [
    { sessionUpdate: 'tool_call', toolCallId, title: `Stored tool ${index + 1}`, status: 'pending' },
    { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: `Output ${index + 1}` } }] },
  ].map((update, offset) => ({ timestamp: `2026-12-12T00:00:0${offset}Z`, method: 'session/update', params: { sessionId, update } })));
  const initialization = { ...acpHistoryInitialization(true, 'synthetic-grok-history'), _meta: { agentVersion: '2.0.15', grokShell: true } };
  const peer = createAcpHistoryPeer({ extensions: createAcpExtensionRegistry(grokHistoryExtensions()), respond: (request) => {
    if (request.method === 'initialize') return { result: initialization };
    if (request.method === '_x.ai/session/state') return { result: { summary: { info: { id: sessionId, cwd: projectPath },
      session_summary: 'Stored tools', created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T00:00:00Z' } } };
    if (request.method === '_x.ai/session/updates') {
      const { offset } = request.params as { offset: number };
      return { result: { updates: rows.slice(offset, offset + 1), totalCount: rows.length, hasMore: offset + 1 < rows.length } };
    }
    return { error: { code: -32601, message: 'Method not found' } };
  } });
  t.after(() => peer.close());
  const observedInitialization = await peer.client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const connection: GrokHistoryConnection = { protocolProfile: 'schema-v1.23.0', runtimeVersion: '2.0.15',
    initialization: observedInitialization, resources: { kind: 'caller_owned', maxInboundFrameBytes: 1_048_576 },
    listSessions: (params, options) => peer.client.request('session/list', { ...params }, options),
    sessionState: (params, options) => peer.client.request('_x.ai/session/state', { ...params }, options),
    sessionUpdates: (params, options) => peer.client.request('_x.ai/session/updates', { ...params }, options) };
  const history = createGrokHistory({ sourceId: 'synthetic-peer', generation: 'one', scope: { kind: 'project', projectPath, worktrees: 'excluded' }, connection });
  t.after(() => history.close());
  if (history.transcript.status !== 'supported') assert.fail('The stored update read is supported.');
  const conversation = parseAgentHistoryConversationRef({ source: { providerKey: history.source.providerKey,
    sourceId: history.source.sourceId, generation: history.source.generation }, conversationId: sessionId });
  const records: AgentHistoryRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await history.transcript.read({ conversation, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    records.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.deepEqual(records.map((record) => record.kind === 'tool_call' ? [record.kind, record.callId, record.name]
    : record.kind === 'tool_result' ? [record.kind, record.callId, record.outcome] : [record.kind]),
  IDS.flatMap(([, callId], index) => [['tool_call', callId, `Stored tool ${index + 1}`], ['tool_result', callId, 'succeeded']]));
});
