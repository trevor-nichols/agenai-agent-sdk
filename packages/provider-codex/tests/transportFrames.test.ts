// ------------------------------------------------------------------------------------------------
//                transportFrames.test.ts - Codex stdout frames: added envelope members and unknown kinds never fail the transport (D36) - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import type { CodexProviderDiagnostic, CodexProviderOptions } from '../src/node/index.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { CODEX_RECORDED_USER_AGENT, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { canonicalEvents, protocolTurn } from './support/protocolSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

// A missing path the provider's store reads find at once (macOS mounts `/home` on demand).
const HOME = join(tmpdir(), 'codex-frames-home');
const THREAD = 'thread-frames';
const TURN = 'turn-frames-1';
const ITEM = 'msg-frames-1';
const NOW = new Date('2026-11-19T21:00:00.000Z');
const TRACE = { traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01', tracestate: null };

/** How Codex writes a message; a response knows the method of the request it answers. */
type Framing = (message: object, answers?: string) => object;
type Kind = 'response' | 'error' | 'request' | 'notification';

const kindOf = (message: object): Kind =>
  'result' in message ? 'response' : 'error' in message ? 'error' : 'id' in message ? 'request' : 'notification';

const added: Framing = (message) => ({
  ...message, emittedAtMs: 1_795_100_919_058, x_codex_next: { nested: [true, null] },
  ...(kindOf(message) === 'request' ? { trace: TRACE } : {}),
});
const jsonRpc1: Framing = (message) => ({
  ...message, ...{ response: { error: null }, error: { result: null }, notification: { id: null }, request: {} }[kindOf(message)],
});
const echoed: Framing = (message, answers) =>
  answers !== undefined && (kindOf(message) === 'response' || kindOf(message) === 'error') ? { ...message, method: answers } : message;

/** How Codex could frame every message kind; `plain` is how Codex 0.167.2 frames responses and requests. */
const FRAMINGS: Readonly<Record<string, Framing>> = {
  plain: (message) => message,
  'a jsonrpc member': (message) => ({ jsonrpc: '2.0', ...message }),
  'members a newer Codex adds (emittedAtMs, trace, unknown)': added,
  'JSON-RPC 1.0 nulls (error: null, result: null, id: null)': jsonRpc1,
  'responses that echo their request\'s method': echoed,
  'all of them': (message, answers) => ({ jsonrpc: '2.0', ...added(jsonRpc1(echoed(message, answers))) }),
};

const agentMessage = (text: string) => ({ type: 'agentMessage', id: ITEM, text, phase: 'final_answer' });

/**
 * A session's Codex writing every message through `frame`. Turn 1 streams an answer, reads the client's clock
 * (a request the provider answers itself) and completes once it has the answer; turn 2 is refused. `noise`
 * lines reach stdout right after turn 1 starts; `completionDelayMs` holds turn 1's end.
 */
function framedCodex(frame: Framing, input: Readonly<{ noise?: readonly string[]; completionDelayMs?: number }> = {}): ScriptedCodexProcess {
  let turns = 0;
  return createScriptedCodexProcess([], (message, codex) => {
    const write = (inbound: CodexAppServerInboundMessage) => codex.writeStdout(
      `${JSON.stringify(frame(inbound, 'id' in message && 'method' in message ? message.method : undefined))}\n`);
    const complete = () => {
      write({ method: 'item/completed', params: { item: agentMessage('All tests pass.'), threadId: THREAD, turnId: TURN } });
      write({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } });
    };
    if (!('method' in message)) {
      if ('id' in message && message.id === 'clock-1') setTimeout(complete, input.completionDelayMs ?? 0);
      return;
    }
    if (!('id' in message)) return;
    if (message.method === 'initialize') write({ id: message.id, result: { userAgent: CODEX_RECORDED_USER_AGENT } });
    if (message.method === 'config/read') write({ id: message.id, result: { config: {} } });
    if (message.method === 'configRequirements/read') write({ id: message.id, result: { requirements: null } });
    if (message.method === 'thread/start') write({ id: message.id, result: { thread: { id: THREAD } } });
    if (message.method !== 'turn/start') return;
    turns += 1;
    if (turns > 1) {
      write({ id: message.id, error: { code: -32600, message: 'Invalid request: a turn is already running.' } });
      return;
    }
    write({ id: message.id, result: { turn: { id: TURN, status: 'inProgress' } } });
    write({ method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } });
    for (const line of input.noise ?? []) codex.writeStdout(`${line}\n`);
    write({ method: 'item/started', params: { item: agentMessage(''), threadId: THREAD, turnId: TURN } });
    write({ method: 'item/agentMessage/delta', params: { threadId: THREAD, turnId: TURN, itemId: ITEM, delta: 'All tests pass.' } });
    write({ id: 'clock-1', method: 'currentTime/read', params: {} });
  });
}

async function framedSession(t: TestContext, codex: ScriptedCodexProcess, options: Omit<CodexProviderOptions, 'spawn'> = {}) {
  const diagnostics: CodexProviderDiagnostic[] = [];
  const harness = await createCodexTestInstance({
    processes: [codex], configuration: { env: { HOME } },
    options: { now: () => NOW, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); }, ...options },
  });
  t.after(() => harness.dispose());
  const session = await settleWithin(harness.adapter.createSession(codexSessionInput(harness)), 'the session to open');
  return { diagnostics, session };
}

const runTurn = async (session: Pick<AgentProviderSession, 'startTurn'>, turnId: string) => canonicalEvents(await settleWithin(
  Array.fromAsync(readProviderOutputs(session.startTurn(protocolTurn(turnId)).outputs)), `turn ${turnId} to end`));

/** What the application sees of a turn Codex refused. */
async function refusal(session: Pick<AgentProviderSession, 'startTurn'>, turnId: string) {
  try {
    await runTurn(session, turnId);
  } catch (error) {
    const { name, message, code } = error as Error & { code?: unknown };
    return { name, message, code };
  }
  throw new Error('Codex refused the turn, but it completed.');
}

/** Every answer the provider wrote to Codex's own requests. */
const replies = (codex: ScriptedCodexProcess) => codex.sentMessages.filter((message) => !('method' in message));

/** Usage scopes carry a random nonce per materialization. */
const withoutNonce = <Value>(value: Value): Value =>
  JSON.parse(JSON.stringify(value).replaceAll(/codex-(thread|usage):[0-9a-f]{16}/gu, 'codex-$1:nonce')) as Value;

/** What the application and Codex see of turn 1 and the refused turn 2. */
async function observe(t: TestContext, frame: Framing, noise?: readonly string[]) {
  const codex = framedCodex(frame, noise === undefined ? {} : { noise });
  const { diagnostics, session } = await framedSession(t, codex);
  const events = withoutNonce(await runTurn(session, 'codex-frames-turn-1'));
  const refused = await refusal(session, 'codex-frames-turn-2');
  return { events, refused, replies: replies(codex), diagnostics, killed: codex.killed() };
}

// ------------------------------------------------------------------------------------------------
//                Envelope Members
// ------------------------------------------------------------------------------------------------

test('Codex framed plainly: a turn streams, Codex reads the session clock, and a refused turn fails with its error', async (t) => {
  const plain = await observe(t, FRAMINGS.plain!);

  assert.deepEqual(plain.events.map((event) => event.type), [
    'turn.started', 'item.started', 'content.delta', 'item.completed', 'usage.observed', 'turn.completed',
  ]);
  assert.deepEqual(plain.replies, [{ id: 'clock-1', result: { currentTimeAt: Math.floor(NOW.getTime() / 1_000) } }]);
  assert.equal(plain.refused.message.includes('Invalid request: a turn is already running.'), true);
  assert.deepEqual(plain.diagnostics, []);
});

for (const [name, frame] of Object.entries(FRAMINGS).filter(([name]) => name !== 'plain')) {
  test(`Codex messages of every kind framed with ${name} reach the application exactly as plain ones`, async (t) => {
    const { diagnostics, ...actual } = await observe(t, frame);
    const { diagnostics: _plainDiagnostics, ...plain } = await observe(t, FRAMINGS.plain!);
    assert.deepEqual(actual, plain);
    assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode),
      frame === added || name === 'all of them' ? ['codex_app_server_field_ignored'] : []);
  });
}

test('undeclared delta fields are reported without publishing their values or changing later Codex text', async (t) => {
  const noise = ['text', 'output', 'chunk'].map((field) => JSON.stringify({
    method: 'item/agentMessage/delta',
    params: { threadId: THREAD, turnId: TURN, itemId: ITEM, [field]: 'An undeclared value.' },
  }));
  const { diagnostics, ...actual } = await observe(t, FRAMINGS.plain!, noise);
  const { diagnostics: _plainDiagnostics, ...plain } = await observe(t, FRAMINGS.plain!);
  assert.deepEqual(actual, plain);
  assert.deepEqual(diagnostics.map(({ reasonCode, fieldPath }) => [reasonCode, fieldPath]),
    ['text', 'output', 'chunk'].map((name) => ['codex_app_server_field_ignored', ['item/agentMessage/delta', 'params', name]]));
  assert.equal(JSON.stringify(diagnostics).includes('undeclared value'), false);
});

test('a session start answer carrying other members, its request\'s method included, ends the start deadline', async (t) => {
  const codex = framedCodex(FRAMINGS['all of them']!, { completionDelayMs: 450 });
  const { diagnostics, session } = await framedSession(t, codex, { limits: { processStartTimeoutMs: 300 } });

  assert.equal((await runTurn(session, 'codex-frames-slow-turn')).at(-1)?.type, 'turn.completed');
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['codex_app_server_field_ignored']);
});

// ------------------------------------------------------------------------------------------------
//                Unknown Kinds
// ------------------------------------------------------------------------------------------------

const NOT_MESSAGES = [
  '[]', '[{"method":"turn/started","params":{}}]', '"keepalive"', '42', 'null', 'true', '{}',
  '{"type":"heartbeat","emittedAtMs":1795100919058}', '{"id":7}', '{"id":null,"error":{"code":-32700,"message":"Parse error"}}',
  '', '   ', '\t',
];

test('JSON that is no Codex message kind, and blank lines, are skipped with one content-free diagnostic', async (t) => {
  const { diagnostics, ...noisy } = await observe(t, FRAMINGS.plain!, NOT_MESSAGES);
  const { diagnostics: _none, ...plain } = await observe(t, FRAMINGS.plain!);

  assert.deepEqual(noisy, plain);
  assert.equal(noisy.killed, false);
  assert.deepEqual(diagnostics, [{
    reasonCode: 'codex_app_server_message_ignored', exitCode: null, signal: null, stderrBytes: 0,
    harnessLogs: [join(HOME, '.codex', 'log')],
  }]);
});

test('notifications and requests of kinds Codex 0.167.2 does not declare are delivered, and one content-free diagnostic says so', async (t) => {
  const NEWER_KINDS = [
    { method: 'thread/futureState/changed', params: { threadId: THREAD, state: 'warm' } },
    { id: 'future-1', method: 'item/futureTool/requestApproval', params: { threadId: THREAD, turnId: TURN, itemId: 'future-item' } },
    { method: 'thread/futureState/changed', params: { threadId: THREAD, state: 'hot' } },
  ].map((message) => JSON.stringify(message));
  const { diagnostics, ...newer } = await observe(t, FRAMINGS.plain!, NEWER_KINDS);
  const { diagnostics: _none, ...plain } = await observe(t, FRAMINGS.plain!);
  const isWarning = (event: { type: string }) => event.type === 'runtime.warning';
  const warnings = newer.events.filter(isWarning).map((event) => {
    const { code, context } = event.payload as { code: string; context: unknown };
    return { code, context };
  });

  assert.deepEqual(newer.events.filter((event) => !isWarning(event)), plain.events);
  assert.deepEqual(warnings, [
    { code: 'codex_request_unsupported', context: { operation: 'item/futureTool/requestApproval', component: 'codex_app_server' } },
  ]);
  assert.deepEqual(newer.replies.map((reply) => 'error' in reply ? { id: reply.id, code: reply.error.code } : reply), [
    { id: 'future-1', code: -32601 }, ...plain.replies,
  ]);
  assert.deepEqual({ refused: newer.refused, killed: newer.killed }, { refused: plain.refused, killed: false });
  assert.deepEqual(diagnostics, [{
    reasonCode: 'codex_app_server_message_ignored', exitCode: null, signal: null, stderrBytes: 0,
    harnessLogs: [join(HOME, '.codex', 'log')],
  }]);
});

test('Codex 0.172.0\'s search partials and an MCP call\'s environment are declared: the turn runs as without them, with no diagnostic', async (t) => {
  const mcpCall = (extra: object) => JSON.stringify({ method: 'item/started', params: { threadId: THREAD, turnId: TURN, item: {
    type: 'mcpToolCall', id: 'mcp-frames-1', server: 'census', tool: 'lookup', arguments: {}, status: 'inProgress', ...extra,
  } } });
  const partial = JSON.stringify({ method: 'thread/search/partial', params: { requestId: 'search-frames-1', data: [] } });
  const { diagnostics, ...release } = await observe(t, FRAMINGS.plain!, [partial, mcpCall({ environmentId: 'environment-frames-1' })]);
  const { diagnostics: _none, ...plain } = await observe(t, FRAMINGS.plain!, [mcpCall({})]);

  assert.deepEqual(release.events.map(({ type }) => type), plain.events.map(({ type }) => type));
  assert.deepEqual({ refused: release.refused, replies: release.replies, killed: release.killed }, { refused: plain.refused, replies: plain.replies, killed: false });
  assert.deepEqual(diagnostics, []);
});

test('a line that is not JSON, such as a truncated message, still fails the transport', async (t) => {
  const line = '{"method":"item/agentMessage/delta","params":{"delta":"All tests';
  const codex = framedCodex(FRAMINGS.plain!, { noise: [line] });
  const { diagnostics, session } = await framedSession(t, codex);

  await assert.rejects(runTurn(session, 'codex-frames-broken-turn'), (error: unknown) => {
    assert.equal((error as { reasonCode?: unknown }).reasonCode, 'codex_app_server_invalid_stdout');
    assert.deepEqual((error as { diagnostics?: unknown }).diagnostics, { lineBytes: Buffer.byteLength(line) });
    return true;
  });
  assert.equal(codex.killed(), true);
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['codex_app_server_invalid_stdout']);
});
