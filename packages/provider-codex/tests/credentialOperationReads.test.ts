// ------------------------------------------------------------------------------------------------
//                credentialOperationReads.test.ts - Every operation's process reads its own configuration before Codex's text leaves it - Dependencies: seamsInstance, displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE } from './support/accountQuotaNativeServer.js';
import { codexSessionInput } from './support/codexHarness.js';
import { carriedText } from './support/displayPlanting.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import { createSeamsInstance, recordedCodex, sentRequests } from './support/seamsInstance.js';
import { OPERATIONS, PURPOSE, runOpeningOperation as run, type Operation } from './support/openingOperations.js';

/** Named only by the configuration each operation's own process reads. */
const LEARNED = 'mcp-bearer-synthetic-0123456789abcdef';
/** Known from spawn: a handshake that fails reads no configuration, so only such a credential is replaced then. */
const KNOWN = 'environment-key-synthetic-0123456789abcdef';
const UNREAD = 'codex_app_server_configuration_unread';
const CONFIG = { config: { mcp_servers: { test: { bearer_token_env_var: 'STARTUP_BEARER' } } } };
/** A request of the operation's own whose failure Codex words. */
const OWN_REQUEST: Record<Operation, string> = {
  readiness: 'model/list', catalog: 'model/list', account: 'account/read', quota: 'account/rateLimits/read',
  environment: 'skills/list', login: 'account/login/start', session: 'thread/start',
};

/** The failures whose text reaches the application; the others become a status without Codex's words. */
const CARRIES_TEXT = new Set([
  'readiness initialize', 'readiness model/list', 'catalog initialize', 'catalog model/list', 'environment initialize', 'session initialize', 'session thread/start',
]);

const refusing = (method: string, id: unknown, secret = LEARNED) => ({ id, error: {
  code: -32603, message: `${method} is unavailable upstream for ${secret}`, data: { detail: `upstream echoed ${secret}` },
} }) as CodexAppServerInboundMessage;
/** What each failure plants: a refused `initialize` reads no configuration, so it carries a credential known from spawn. */
const secretFor = (refuse: string | undefined) => refuse === 'initialize' ? KNOWN : LEARNED;
const notInitialized = (id: unknown) => ({ id, error: { code: -32600, message: 'Not initialized' } }) as CodexAppServerInboundMessage;

/**
 * Holds the configuration reply until the peer receives the requirements request. `early` records what arrives in
 * that interval, including any operation request that should have waited.
 */
function operationCodex(
  refuse?: string,
  answer?: (method: string, id: unknown, codex: ScriptedCodexProcess) => boolean,
  early: string[] = [],
): ScriptedCodexProcess {
  const respond = createCodexScriptResponder({});
  let uninitialized = false;
  let answerConfiguration: (() => void) | undefined;
  return createScriptedCodexProcess([], (message, codex) => {
    if ('method' in message && 'id' in message) {
      if (answerConfiguration) early.push(message.method);
      if (message.method === 'initialize') {
        codex.writeStderr(`startup ${secretFor(refuse)} done\n`);
        if (refuse === 'initialize') {
          uninitialized = true;
          codex.push(refusing('initialize', message.id, KNOWN));
          return;
        }
      } else if (uninitialized) {
        codex.push(notInitialized(message.id));
        return;
      } else if (message.method === 'config/read') {
        answerConfiguration = () => {
          answerConfiguration = undefined;
          codex.push({ id: message.id, result: CONFIG } as CodexAppServerInboundMessage);
        };
        return;
      } else if (message.method === 'configRequirements/read') {
        answerConfiguration?.();
      } else if (message.method === refuse) {
        codex.push(refusing(refuse, message.id));
        return;
      } else if (answer?.(message.method, message.id, codex)) {
        return;
      } else if (message.method === 'account/rateLimits/read') {
        codex.push({ id: message.id, result: CODEX_ACCOUNT_QUOTA_FIXTURE.examples.full } as CodexAppServerInboundMessage);
        return;
      }
    }
    for (const reply of respond(message)) codex.push(reply);
  });
}

async function operationFixture(operation: Operation, refuse?: string) {
  const stderr: string[] = [];
  const callbacks: unknown[] = [];
  const own: ScriptedCodexProcess[] = [];
  const early: string[] = [];
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: {
      env: { STARTUP_BEARER: LEARNED, CODEX_API_KEY: KNOWN },
      stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); },
      onDiagnostic: (diagnostic) => { callbacks.push(diagnostic); },
    },
    codex: (purpose) => {
      if (purpose === PURPOSE[operation] && own.length === 0) return (own.push(operationCodex(refuse, undefined, early)), own[0]);
      // Scope probes before the operation read a configuration without the variable.
      return own.length === 0 ? undefined : recordedCodex({ 'config/read': { result: CONFIG } });
    },
  });
  return { fixture, stderr, callbacks, own, early };
}

function assertGuarded(published: unknown, stderr: readonly string[], secret = LEARNED): void {
  const text = carriedText(published);
  assert.ok(!text.includes(secret.slice(0, Math.ceil(secret.length / 2))), text);
  assert.deepEqual(stderr, ['startup [REDACTED] done\n']);
}

test("every operation's process reads its own configuration right after initialize, before its real work", async (t) => {
  for (const operation of OPERATIONS) {
    await t.test(operation, async () => {
      const { fixture, stderr, callbacks, own, early } = await operationFixture(operation);
      try {
        const result = await run(operation, fixture, stderr);
        assertGuarded([result, callbacks], stderr);
        assert.deepEqual(sentRequests(own[0]!).map(([method]) => method).slice(0, 2), ['initialize', 'config/read']);
        assert.deepEqual(early, ['configRequirements/read'], 'only independent policy learning runs while the read is unanswered');
        if (operation === 'quota') assert.equal((result as { state?: unknown }).state, 'available');
      } finally {
        await fixture.dispose();
      }
    });
  }
});

test("a failure carrying Codex's text leaves any operation through the guard, after its read or with the warning", async (t) => {
  for (const operation of OPERATIONS) {
    for (const refuse of ['initialize', OWN_REQUEST[operation]]) {
      await t.test(`${operation} ${refuse}`, async () => {
        const { fixture, stderr, callbacks, own } = await operationFixture(operation, refuse);
        try {
          const result = await run(operation, fixture, stderr);
          assertGuarded([result, callbacks], stderr, secretFor(refuse));
          assert.equal(carriedText([result, callbacks]).includes('[REDACTED]'), CARRIES_TEXT.has(`${operation} ${refuse}`));
          // A refused handshake sends no read and starts no other process, and says the configuration went unread.
          const warned = callbacks.some((value) => (value as { reasonCode?: unknown }).reasonCode === UNREAD);
          assert.equal(warned, refuse === 'initialize');
          if (refuse === 'initialize') assert.deepEqual(sentRequests(own[0]!).map(([method]) => method), ['initialize']);
        } finally {
          await fixture.dispose();
        }
      });
    }
  }
});

test("a session's events wait for its own configuration read, while its turn runs", async (t) => {
  const thread = 'thread-operation-events';
  const turn = 'turn-operation-events';
  const stderr: string[] = [];
  let turnStarted = false;
  const session = operationCodex(undefined, (method, id, codex) => {
    if (method === 'thread/start') {
      codex.push({ id, result: { thread: { id: thread } } } as CodexAppServerInboundMessage);
      return true;
    }
    if (method !== 'turn/start') return false;
    turnStarted = true;
    for (const reply of [
      { id, result: { turn: { id: turn, items: [], status: 'inProgress' } } },
      { method: 'turn/started', params: { threadId: thread, turn: { id: turn, items: [], status: 'inProgress' } } },
      { method: 'item/agentMessage/delta', params: { threadId: thread, turnId: turn, itemId: 'message-1', delta: `answer ${LEARNED} end` } },
      { method: 'item/completed', params: { threadId: thread, turnId: turn, item: { type: 'agentMessage', id: 'message-1', text: `answer ${LEARNED} end` } } },
      { method: 'warning', params: { threadId: thread, message: `warned ${LEARNED}` } },
      { method: 'turn/completed', params: { threadId: thread, turn: { id: turn, items: [], status: 'completed' } } },
    ] as CodexAppServerInboundMessage[]) codex.push(reply);
    return true;
  });
  const fixture = await createSeamsInstance({
    configuration: { credentials: 'harness-login' },
    options: { env: { STARTUP_BEARER: LEARNED }, stderr: (chunk) => { stderr.push(Buffer.from(chunk).toString()); } },
    codex: (purpose) => purpose === 'session' ? session : undefined,
  });
  t.after(() => fixture.dispose());
  const opened = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  const outputs: AgentProviderOutput[] = [];
  for await (const output of readProviderOutputs(opened.startTurn({
    turnId: parseAgentTurnId('codex-operation-events-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs)) outputs.push(output);
  assert.ok(turnStarted);
  assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'turn.completed'));
  const text = carriedText(outputs);
  assert.ok(text.includes('answer [REDACTED] end'), text);
  assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'runtime.warning' && carriedText(output).includes('warned [REDACTED]')));
  assert.ok(!text.includes(LEARNED.slice(0, Math.ceil(LEARNED.length / 2))), text);
  assert.deepEqual(stderr, ['startup [REDACTED] done\n']);
  await opened.close({ reason: 'other' });
});
