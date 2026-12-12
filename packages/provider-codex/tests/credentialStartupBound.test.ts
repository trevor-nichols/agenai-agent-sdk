// ------------------------------------------------------------------------------------------------
//                credentialStartupBound.test.ts - A configuration read Codex never answers bounds the opening and the output hold - Dependencies: seamsInstance, providerExecutionReader
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin, waitUntil } from './support/providerExecutionReader.js';
import { createSeamsInstance } from './support/seamsInstance.js';

const KNOWN = 'environment-key-synthetic-0123456789abcdef';
const HELD = 'codex_app_server_configuration_hold_expired';
const UNREAD = 'codex_app_server_configuration_unread';
/** The opening's read Codex never answered settles at the probe's exit, which reports it once (item 7). */
const UNANSWERED = 'codex_call_unanswered_at_exit';
const THREAD = 'thread-held-configuration';
const TURN = 'turn-held-configuration';

const methods = (codex: ScriptedCodexProcess) => codex.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []);

/**
 * Codex answers what `answer` covers and never answers `config/read`. Unless `quiet`, it writes stderr and an additive
 * receipt field at `initialize`.
 */
function holdingConfiguration(answer: (method: string, id: unknown, codex: ScriptedCodexProcess) => boolean, quiet = false): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message && 'id' in message)) return;
    if (message.method === 'initialize' && !quiet) {
      codex.writeStderr(`startup ${KNOWN} done\n`);
      codex.push({ id: message.id, result: { userAgent: 'codex_cli_rs/0.167.2', [`early-${KNOWN}`]: true } });
    } else if (message.method !== 'config/read' && !answer(message.method, message.id, codex)) {
      for (const reply of respond(message)) codex.push(reply);
    }
  });
}

function recorder() {
  const log: string[] = [];
  const diagnostics: CodexProviderDiagnostic[] = [];
  return {
    log, diagnostics,
    stderr: (chunk: Uint8Array) => { log.push(`stderr ${Buffer.from(chunk).toString()}`); },
    onDiagnostic: (diagnostic: CodexProviderDiagnostic) => {
      diagnostics.push(diagnostic);
      log.push(`diagnostic ${diagnostic.reasonCode}${diagnostic.fieldPath ? ` ${diagnostic.fieldPath.join('/')}` : ''}`);
    },
  };
}

test('a session whose config/read Codex never answers opens once the wait timed from its send runs out, with the warning, then works', async (t) => {
  const startMs = 3_000;
  const { log, diagnostics, stderr, onDiagnostic } = recorder();
  let atThreadStart: { readonly at: number; readonly log: readonly string[] } | undefined;
  const codex = holdingConfiguration((method, id, process) => {
    if (method === 'thread/start') {
      atThreadStart = { at: Date.now(), log: [...log] };
      process.push({ id, result: { thread: { id: THREAD } } } as CodexAppServerInboundMessage);
    } else if (method === 'turn/start') {
      for (const reply of [
        { id, result: { turn: { id: TURN, items: [], status: 'inProgress' } } },
        { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
        { method: 'item/completed', params: { threadId: THREAD, turnId: TURN, item: { type: 'agentMessage', id: 'message-1', text: 'The session went on.' } } },
        { method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'completed' } } },
      ] as CodexAppServerInboundMessage[]) process.push(reply);
    } else return false;
    return true;
  });
  const fixture = await createSeamsInstance({
    options: { env: { CODEX_API_KEY: KNOWN }, stderr, onDiagnostic, limits: { processStartTimeoutMs: startMs } },
    codex: (purpose) => purpose === 'session' ? codex : undefined,
  });
  t.after(() => fixture.dispose());

  const opening = Date.now();
  const session = await settleWithin(Promise.resolve(fixture.instance.adapter.createSession(codexSessionInput(fixture))),
    'the session to open once its start time runs out', startMs + 1_000);
  // Opening waited for the read until the start time ran out, then went on with the warning and the credentials known.
  assert.ok(atThreadStart && atThreadStart.at - opening >= startMs - 50, String(atThreadStart && atThreadStart.at - opening));
  assert.deepEqual(new Set(atThreadStart.log.slice(0, -1)), new Set([
    `stderr startup [REDACTED] done\n`, 'diagnostic codex_app_server_field_ignored initialize/result/early-[REDACTED]',
  ]));
  // The opening's one timer ended the read, which released the held output and said it went unread.
  assert.equal(atThreadStart.log.at(-1), `diagnostic ${UNREAD}`);
  const outputs = await settleWithin((async () => {
    const read = [];
    for await (const output of readProviderOutputs(session.startTurn({
      turnId: parseAgentTurnId('codex-held-configuration-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
    }).outputs)) read.push(output);
    return read;
  })(), 'the turn to finish', startMs);
  const terminal = outputs.find((output) => output.kind === 'event' && output.event.type === 'turn.completed');
  assert.ok(terminal?.kind === 'event' && terminal.event.type === 'turn.completed' && terminal.event.payload.outcome === 'completed');
  assert.deepEqual(methods(codex), ['initialize', 'config/read', 'configRequirements/read', 'thread/start', 'turn/start']);
  assert.deepEqual(diagnostics.filter(({ reasonCode }) => reasonCode === HELD || reasonCode === UNREAD).map(({ reasonCode }) => reasonCode), [UNREAD]);
  await session.close({ reason: 'other' });
});

test('a probe whose config/read Codex never answers goes on once the wait timed from its send runs out, with the warning', async (t) => {
  for (const probe of ['readiness', 'account'] as const) {
    await t.test(probe, async () => {
      const { log, diagnostics, stderr, onDiagnostic } = recorder();
      const probes: ScriptedCodexProcess[] = [];
      const fixture = await createSeamsInstance({
        options: { env: { CODEX_API_KEY: KNOWN }, stderr, onDiagnostic, limits: { processStartTimeoutMs: 400 } },
        codex: (purpose) => purpose === 'probe' ? (probes.push(holdingConfiguration(() => false)), probes.at(-1)) : undefined,
      });
      try {
        const codes = () => diagnostics.map(({ reasonCode }) => reasonCode);
        if (probe === 'readiness') {
          // Readiness reports the settings it could not read; its reads after the opening have their own request timeout.
          const readiness = await fixture.instance.checkReadiness();
          assert.equal(readiness.status, 'ready');
          const data = JSON.parse(JSON.stringify(readiness.diagnostics)).data;
          assert.equal(data.settingsProbeStatus, 'unavailable');
          assert.deepEqual(data.outputProtection, { status: 'partial', reason: UNREAD });
          assert.deepEqual(methods(probes[0]!), ['initialize', 'config/read', 'configRequirements/read', 'account/read', 'model/list']);
        } else {
          assert.equal((await fixture.instance.authenticationState!.read()).status, 'authenticated');
          assert.deepEqual(methods(probes[0]!), ['initialize', 'config/read', 'configRequirements/read', 'account/read']);
        }
        await waitUntil(() => codes().includes(UNANSWERED), 'the unanswered read to settle at the exit');
        assert.deepEqual(codes(), ['codex_app_server_field_ignored', UNREAD, UNANSWERED]);
        assert.equal(diagnostics.find(({ reasonCode }) => reasonCode === UNANSWERED)?.operation, 'config/read');
        assert.equal(probes.length, 1);
        assert.ok(log.includes(`stderr startup [REDACTED] done\n`));
        assert.ok(log.includes('diagnostic codex_app_server_field_ignored initialize/result/early-[REDACTED]'));
        assert.ok(log.indexOf(`diagnostic ${UNREAD}`) > log.indexOf(`stderr startup [REDACTED] done\n`));
      } finally {
        await fixture.dispose();
      }
    });
  }
});

test('an opening that went on without its read warns even when nothing waited for it', async () => {
  const { diagnostics, onDiagnostic } = recorder();
  const fixture = await createSeamsInstance({
    options: { onDiagnostic, limits: { processStartTimeoutMs: 400 } },
    codex: (purpose) => purpose === 'probe' ? holdingConfiguration(() => false, true) : undefined,
  });
  try {
    assert.equal((await fixture.instance.authenticationState!.read()).status, 'authenticated');
    await waitUntil(() => diagnostics.some(({ reasonCode }) => reasonCode === UNANSWERED), 'the unanswered read to settle at the exit');
    assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), [UNREAD, UNANSWERED]);
  } finally {
    await fixture.dispose();
  }
});
