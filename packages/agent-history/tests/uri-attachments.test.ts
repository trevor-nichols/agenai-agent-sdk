import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { parseAgentProviderConversationId } from '@agen-ai/agent-protocol';
import { createCodexHistory, type CodexHistoryConnection } from '../dist/codex.js';
import { parseAgentHistoryReadInput, parseAgentHistorySource } from '../dist/index.js';
import { createOpenCodeHistory } from '../dist/opencode.js';
import { readClaudeTranscript } from '../dist/providers/claude/transcript.js';
import { AgentHistoryAttachmentReferenceSchema } from '../dist/zod.js';
import type { AgentHistory, AgentHistoryContent, AgentHistoryRecord } from '../src/index.js';
import { createOpenCodeHttpPeer, openCodeHttpSession, openCodeJson } from './helpers/opencode-http-peer.js';

const latin1 = 'https://tëst.example.invalid/x';
const credentialed = 'https://user:secret@tëst.example.invalid/x';
const unparseable = 'not a url';
const overBound = `https://example.invalid/${'x'.repeat(8192)}`;
const uris = [latin1, credentialed, unparseable, overBound];

before(() => {
  // Node 22's optimized URL.canParse rejects these URLs, which the parser itself accepts.
  for (let round = 0; round < 200_000; round++) URL.canParse(round % 2 ? 'https://example.invalid/' : 'not a url');
});

function outcomes(items: readonly AgentHistoryRecord[]): unknown[] {
  const outcome = (content: AgentHistoryContent) => content.kind === 'attachment' ? content.reference
    : content.kind === 'omission' ? content.detail : content.kind;
  return items.flatMap((record) => record.kind === 'message' ? record.content.map(outcome) : [record.kind]);
}

function read(history: AgentHistory, conversationId: string) {
  if (history.transcript.status !== 'supported') assert.fail('The main transcript must be supported.');
  return history.transcript.read({ conversation: { conversationId: parseAgentProviderConversationId(conversationId),
    source: { providerKey: history.source.providerKey, sourceId: history.source.sourceId, generation: history.source.generation } } });
}

test('attachment references accept a valid Latin-1 URL once Node has optimized URL.canParse', () => {
  const result = (uri: string) => {
    const parsed = AgentHistoryAttachmentReferenceSchema.safeParse({ kind: 'uri', uri });
    return parsed.success ? parsed.data : parsed.error.issues.map((issue) => issue.code);
  };
  assert.deepEqual(uris.map(result), [{ kind: 'uri', uri: latin1 }, ['custom'], ['invalid_format', 'custom'], ['too_big']]);
});

test('Codex transcripts keep a valid Latin-1 image URL once Node has optimized URL.canParse', async (t) => {
  const threadId = '20000001-1111-4111-8111-111111111111';
  const thread = { id: threadId, historyMode: 'legacy', cwd: '/synthetic/project', preview: 'Stored Codex conversation',
    name: null, model: null, createdAt: 1767268800, updatedAt: 1767268860, parentThreadId: null, turns: [] };
  const content = uris.map((url) => ({ type: 'image', url, detail: null }));
  const connection: CodexHistoryConnection = { runtimeVersion: '0.163.0', request: async (request) => {
    if (request.method === 'thread/read') return Buffer.from(JSON.stringify({ id: 1, result: { thread } }));
    if (request.method !== 'thread/turns/list') assert.fail(`Unexpected Codex request ${request.method}.`);
    return Buffer.from(JSON.stringify({ id: 1, result: { nextCursor: null, data: [{ id: 'turn-stored', itemsView: 'full',
      status: 'completed', items: [{ type: 'userMessage', id: 'item-user', content }] }] } }));
  } };
  const history = createCodexHistory({ sourceId: 'borrowed-codex-fixture', generation: 'fixture-generation', scope: { kind: 'all_projects' },
    catalogPolicy: 'scan_and_repair', connection, resources: { kind: 'caller_owned' } });
  t.after(() => history.close());
  assert.deepEqual(outcomes((await read(history, threadId)).items), [{ kind: 'uri', uri: latin1 },
    'The native attachment URI contains credentials and is omitted.',
    'The native attachment has no bounded inert URI representation.',
    'The native attachment has no bounded inert URI representation.']);
});

test('OpenCode transcripts keep a valid Latin-1 file URI once Node has optimized URL.canParse', { timeout: 10000 }, async (t) => {
  const files = uris.map((uri) => ({ data: '', mime: 'image/png', name: 'fixture.png', source: { type: 'uri', uri } }));
  const server = await createOpenCodeHttpPeer((request, response) => {
    if (request.url === '/api/info') {
      openCodeJson(response, { version: '2.1.2', pid: process.pid, urls: [], paths: { tmp: '/synthetic/server-tmp' } });
    } else if (request.url?.includes('/message')) {
      openCodeJson(response, { data: [{ id: 'msg_stored_files', type: 'user', text: '', files, time: { created: 1000 } }], cursor: {} });
    } else openCodeJson(response, { data: openCodeHttpSession() });
  });
  t.after(() => server.close());
  const history = await createOpenCodeHistory({ sourceId: 'opencode-http-fixture', generation: 'fixture-generation',
    scope: { kind: 'project', projectPath: '/synthetic/opencode-project', worktrees: 'excluded' },
    server: { baseUrl: server.endpoint, runtimeVersion: '2.1.2' }, resources: { kind: 'caller_owned' } });
  t.after(() => history.close());
  assert.deepEqual(outcomes((await read(history, String(openCodeHttpSession().id))).items), [{ kind: 'uri', uri: latin1 },
    'The native attachment URI contains credentials and is omitted.',
    'The native attachment has no bounded inert URI representation.',
    'The native attachment has no bounded inert URI representation.']);
});

test('Claude transcript normalization keeps a valid Latin-1 image URL once Node has optimized URL.canParse', async () => {
  // The Claude worker runs this module under --jitless, where Node never optimizes URL.canParse,
  // so the module is loaded here to keep the parse under test in an optimizing process.
  const sessionId = '30000001-1111-4111-8111-111111111111';
  const image = (source: Record<string, unknown>) => ({ type: 'image', source });
  const content = [...uris.slice(0, 3).map((url) => image({ type: 'url', url })),
    image({ type: 'base64', data: 'A'.repeat(8192), media_type: 'image/png' })];
  const unused = async () => assert.fail('Reading a transcript must not list or change sessions.');
  const sdk = { listSessions: unused, renameSession: unused, deleteSession: unused,
    getSessionInfo: async () => ({ sessionId, summary: 'Stored Claude conversation', lastModified: 1767268860000 }),
    getSessionMessages: async () => [{ type: 'user', uuid: 'claude-user', session_id: sessionId, message: { role: 'user', content } }] };
  const source = parseAgentHistorySource({ providerKey: 'claude', sourceId: 'claude-fixture', generation: 'fixture-generation',
    kind: 'claude-native', scope: { kind: 'all_projects' }, storageEffects: { kind: 'none' }, resourceOwnership: 'owned' });
  const input = parseAgentHistoryReadInput({ conversation: { source: { providerKey: 'claude', sourceId: 'claude-fixture',
    generation: 'fixture-generation' }, conversationId: sessionId } });
  assert.deepEqual(outcomes((await readClaudeTranscript(sdk, source, input, 196_608)).items), [{ kind: 'uri', uri: latin1 },
    'This attachment reference contains credentials and is omitted.',
    'This inline attachment exceeds the bounded inert-reference representation.',
    'This inline attachment exceeds the bounded inert-reference representation.']);
});
