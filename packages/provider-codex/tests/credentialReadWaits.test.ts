// ------------------------------------------------------------------------------------------------
//                credentialReadWaits.test.ts - Each wait for a learning read has its own bound, abort and close - Dependencies: seamsInstance, turnSettingsSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { carriedText } from './support/displayPlanting.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';

const KNOWN = 'environment-key-synthetic-0123456789abcdef';
/** Named only by the configuration the session's own read returns. */
const LEARNED = 'mcp-bearer-synthetic-0123456789abcdef';
const NAMING = { config: { mcp_servers: { test: { bearer_token_env_var: 'STARTUP_BEARER' } } } };
const UNREAD = 'codex_app_server_configuration_unread';
const TRUNCATED = 'codex_app_server_held_stderr_truncated';
const THREAD = 'thread-read-waits';
const MIB = 1024 * 1024;

const codes = (diagnostics: readonly CodexProviderDiagnostic[]) => diagnostics.map(({ reasonCode }) => reasonCode);

type Timed = { readAnsweredAt?: number; threadStartAt?: number };

/**
 * A session's Codex: `initialize` and `config/read` answered after their delays, `onRead` run as the read arrives,
 * and a turn whose agent message says `answer`.
 */
function timedSession(timing: Timed, input: Readonly<{
  initializeMs?: number; readMs?: number; onRead?: (codex: ScriptedCodexProcess) => void;
  read?: Readonly<{ error: { code: number; message: string } }> | Readonly<{ result: object }>;
  answer?: string;
}>): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message && 'id' in message)) {
      for (const reply of respond(message)) codex.push(reply);
      return;
    }
    const answerLater = (ms: number, before?: () => void) => setTimeout(() => {
      before?.();
      for (const reply of respond(message)) codex.push(reply);
    }, ms);
    if (message.method === 'initialize') answerLater(input.initializeMs ?? 0, () => codex.writeStderr(`startup ${KNOWN} done\n`));
    else if (message.method === 'config/read') {
      input.onRead?.(codex);
      setTimeout(() => {
        timing.readAnsweredAt = Date.now();
        codex.push((input.read ? { id: message.id, ...input.read } : { id: message.id, result: { config: {} } }) as CodexAppServerInboundMessage);
      }, input.readMs ?? 0);
    } else if (message.method === 'thread/start') {
      timing.threadStartAt = Date.now();
      codex.push({ id: message.id, result: { thread: { id: THREAD } } } as CodexAppServerInboundMessage);
    } else if (message.method === 'turn/start') {
      const turn = 'turn-read-waits';
      for (const reply of [
        { id: message.id, result: { turn: { id: turn, items: [], status: 'inProgress' } } },
        { method: 'turn/started', params: { threadId: THREAD, turn: { id: turn, items: [], status: 'inProgress' } } },
        { method: 'item/completed', params: { threadId: THREAD, turnId: turn, item: { type: 'agentMessage', id: 'message-1', text: input.answer ?? 'done' } } },
        { method: 'turn/completed', params: { threadId: THREAD, turn: { id: turn, items: [], status: 'completed' } } },
      ] as CodexAppServerInboundMessage[]) codex.push(reply);
    } else for (const reply of respond(message)) codex.push(reply);
  });
}

async function openTimed(startMs: number, codex: ScriptedCodexProcess, env: Readonly<Record<string, string>> = {}) {
  const diagnostics: CodexProviderDiagnostic[] = [];
  const stderr: string[] = [];
  const fixture = await createSeamsInstance({
    options: {
      env: { CODEX_API_KEY: KNOWN, STARTUP_BEARER: LEARNED, ...env }, limits: { processStartTimeoutMs: startMs },
      onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); },
      stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); },
    },
    codex: (purpose) => purpose === 'session' ? codex : undefined,
  });
  return { fixture, diagnostics, stderr };
}

test('the opening waits for its read on a timer started when the read is sent, not at spawn', async (t) => {
  const timing: Timed = {};
  const { fixture, diagnostics } = await openTimed(240, timedSession(timing, { initializeMs: 135, readMs: 40 }));
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));
  assert.ok(timing.readAnsweredAt !== undefined && timing.threadStartAt !== undefined);
  assert.ok(timing.threadStartAt >= timing.readAnsweredAt, 'thread/start waited for the read');
  assert.ok(!codes(diagnostics).includes(UNREAD), codes(diagnostics).join(', '));
});

test("a slow initialize leaves the opening its wait, so the first turn's text has the credential its read names replaced", async (t) => {
  const timing: Timed = {};
  const { fixture, diagnostics } = await openTimed(2_000, timedSession(timing, {
    initializeMs: 1_200, readMs: 600, read: { result: NAMING }, answer: `answer ${LEARNED} end`,
  }));
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));
  assert.ok(timing.threadStartAt! >= timing.readAnsweredAt!, 'thread/start waited for the read');
  const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-read-waits-slow'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs)), 'the turn', 2_000);
  const text = carriedText(outputs);
  assert.ok(text.includes('answer [REDACTED] end'), text);
  assert.ok(!text.includes(LEARNED.slice(0, LEARNED.length / 2)), text);
  assert.ok(!codes(diagnostics).includes(UNREAD), codes(diagnostics).join(', '));
});

// The start deadline ends at the handshake; the read's own wait starts at its send, so how long the handshake took never matters.
for (const initializeMs of [10, 212]) {
  test(`with initialize answered at ${initializeMs} ms of a 240 ms start time, a read answered 40 ms after its send names a bearer the turn replaces`, async (t) => {
    const bearer = 'census-bearer-synthetic-0123456789abcdef';
    const timing: Timed = {};
    const { fixture, diagnostics } = await openTimed(240, timedSession(timing, {
      initializeMs, readMs: 40, read: { result: { config: { mcp_servers: { census_http: { bearer_token_env_var: 'CENSUS_MCP_BEARER' } } } } },
      answer: `answer ${bearer} end`,
    }), { CENSUS_MCP_BEARER: bearer });
    t.after(() => fixture.dispose());
    const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
    t.after(() => session.close({ reason: 'other' }));

    const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(session.startTurn({
      turnId: parseAgentTurnId(`codex-read-waits-handshake-${initializeMs}`), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
    }).outputs)), 'the turn', 2_000);

    const text = carriedText(outputs);
    assert.deepEqual([text.includes('answer [REDACTED] end'), text.includes(bearer.slice(0, bearer.length / 2)), codes(diagnostics).includes(UNREAD)],
      [true, false, false], `${text} ${codes(diagnostics).join(', ')}`);
  });
}

test('a full stderr budget during the read drops what is past it and never ends the opening wait', async (t) => {
  const timing: Timed = {};
  const { fixture, diagnostics } = await openTimed(4_000, timedSession(timing, {
    readMs: 150, onRead: (codex) => codex.writeStderr(Buffer.alloc(MIB + 1, 'x')),
  }));
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));
  assert.ok(timing.threadStartAt! >= timing.readAnsweredAt!, 'thread/start waited for the read');
  assert.deepEqual(codes(diagnostics).filter((code) => code === UNREAD || code === TRUNCATED), [TRUNCATED]);
});

test('a catalog whose read Codex never answers fails once its request timeout from the send runs out, with the warning, never with a start timeout', async (t) => {
  const diagnostics: CodexProviderDiagnostic[] = [];
  const respond = createCodexScriptResponder({});
  const fixture = await createSeamsInstance({
    options: { limits: { processStartTimeoutMs: 240 }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
    codex: (purpose) => purpose === 'probe' ? createScriptedCodexProcess([], (message, codex) => {
      if ('method' in message && 'id' in message && message.method === 'config/read') return;
      for (const reply of respond(message)) codex.push(reply);
    }) : undefined,
  });
  t.after(() => fixture.dispose());
  const started = Date.now();
  await assert.rejects(Promise.resolve(fixture.instance.configuration!.listConfiguration()));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 200 && elapsed < 600, `failed after ${elapsed} ms`);
  // The read Codex never answered settles at the process's exit, which reports it once (item 7).
  await waitUntil(() => codes(diagnostics).includes('codex_call_unanswered_at_exit'), 'the unanswered read to settle at the exit');
  assert.deepEqual(codes(diagnostics), [UNREAD, 'codex_call_unanswered_at_exit']);
});

test('a configuration read Codex refuses is unfinished: the process goes on with the warning', async (t) => {
  const timing: Timed = {};
  const { fixture, diagnostics, stderr } = await openTimed(4_000, timedSession(timing, {
    read: { error: { code: -32603, message: 'Invalid configuration: config.toml could not be parsed.' } },
  }));
  t.after(() => fixture.dispose());
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  t.after(() => session.close({ reason: 'other' }));
  assert.deepEqual(codes(diagnostics).filter((code) => code === UNREAD), [UNREAD]);
  assert.deepEqual(stderr, ['startup [REDACTED] done\n']);
});
