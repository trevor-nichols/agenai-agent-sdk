// ------------------------------------------------------------------------------------------------
//                nativeOrdinaryRefusals.test.ts - Codex's ordinary refusals of methods it offers are never read as unsupported - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';

import { codexRequestError } from '../src/node/client/unoffered.js';
import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil, readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';

const THREAD = 'thread-ordinary';
const TURN = 'turn-ordinary';
const TURN_ID = parseAgentTurnId('codex-ordinary-turn');
const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');

/**
 * codex-cli 0.167.2's refusals of methods it offers, recorded from the installed app-server in an empty home
 * (2026-11-20). Every one is -32600; only an unknown method names itself as the unknown variant among a list
 * of methods. JSON-RPC's invalid-params and internal errors are included for a Codex that uses them.
 */
const recordedOrdinary = (method: string) => [
  ['missing field', { code: -32600, message: 'Invalid request: missing field `threadId`' }],
  ['unknown thread', { code: -32600, message: 'thread not found: 019a0000-0000-7000-8000-000000000000' }],
  ['no rollout', { code: -32600, message: 'no rollout found for thread id 019a0000-0000-7000-8000-000000000000' }],
  ['signed out', { code: -32600, message: 'codex account authentication required to read rate limits' }],
  ['wrong type', { code: -32600, message: 'Invalid request: invalid type: string "yes", expected a boolean' }],
  ['unknown input variant', { code: -32600, message: 'Invalid request: unknown variant `videoClip`, expected one of `text`, `image`, `localImage`, `audio`, `localAudio`, `skill`, `mention`' }],
  ['parameter value equal to the method', { code: -32600, message: `Invalid request: unknown variant \`${method}\`, expected one of \`read-only\`, \`workspace-write\`, \`danger-full-access\`` }],
  ['invalid params', { code: -32602, message: 'Invalid params' }],
  ['internal error', { code: -32603, message: 'Internal error' }],
] as const;
const UNKNOWN_METHOD = (method: string) => ({ code: -32600, message: `Invalid request: unknown variant \`${method}\`, expected one of \`initialize\`, \`thread/start\`` });

type Answer = (id: CodexJsonRpcId) => readonly CodexAppServerInboundMessage[];
const SOURCE = { id: THREAD, sessionId: 'native-session-1', forkedFromId: null, turns: [{ id: 'turn-1', status: 'completed' }] };

function codexAnswering(answers: Readonly<Record<string, Answer>>) {
  const defaults: Readonly<Record<string, Answer>> = {
    initialize: (id) => [{ id, result: { userAgent: 'codex_cli_rs/0.167.2' } }],
    'config/read': (id) => [{ id, result: { config: {} } }],
    'configRequirements/read': (id) => [{ id, result: { requirements: null } }],
    'thread/start': (id) => [{ id, result: { thread: { id: THREAD } } }],
    'thread/resume': (id) => [{ id, result: { thread: { id: THREAD } } }],
    'thread/read': (id) => [{ id, result: { thread: SOURCE } }],
    'turn/start': (id) => [
      { id, result: { turn: { id: TURN, items: [], status: 'inProgress' } } },
      { method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, items: [], status: 'inProgress' } } },
    ],
  };
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message) || !('id' in message)) return;
    for (const reply of (answers[message.method] ?? defaults[message.method])?.(message.id) ?? []) codex.push(reply);
  });
}

async function instance(t: TestContext, answers: Readonly<Record<string, Answer>>) {
  const harness = await createCodexTestInstance({ processes: [codexAnswering(answers)] });
  t.after(() => harness.dispose());
  return harness;
}

async function openSession(t: TestContext, answers: Readonly<Record<string, Answer>>) {
  const harness = await instance(t, answers);
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  t.after(() => session.close({ reason: 'other' }));
  return { harness, session };
}

async function runningTurn(t: TestContext, answers: Readonly<Record<string, Answer>>) {
  const opened = await openSession(t, answers);
  const execution = opened.session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the turn to start');
  return opened;
}

const refuse = (error: object): Answer => (id) => [{ id, error } as CodexAppServerInboundMessage];
const failureOf = async (operation: Promise<unknown>) =>
  settleWithin(operation.then(() => assert.fail('Expected the operation to fail.'), (failure: unknown) => failure), 'the operation to fail');
const codeOf = (value: unknown) => (value as { agentError?: { code?: string }; error?: { code?: string } } | undefined)?.agentError?.code
  ?? (value as { error?: { code?: string } } | undefined)?.error?.code;

/** Each operation, refused by Codex with `error` on the one method it depends on, and the code it ends with. */
const OPERATIONS: ReadonlyArray<readonly [string, string, string, (t: TestContext, error: object) => Promise<unknown>]> = [
  ['steering', 'turn/steer', 'codex_turn_steer_unsupported', async (t, error) => {
    const { session } = await runningTurn(t, { 'turn/steer': refuse(error) });
    assert.ok(session.steering.kind === 'supported');
    return session.steering.steerTurn({ turnId: TURN_ID, parts: [{ type: 'text', text: 'Also run the linter.' }] });
  }],
  ['interruption', 'turn/interrupt', 'codex_turn_interrupt_unsupported', async (t, error) => {
    const { session } = await runningTurn(t, { 'turn/interrupt': refuse(error) });
    assert.ok(session.interruption.kind === 'supported');
    return session.interruption.interruptTurn({ turnId: TURN_ID, reason: 'user_requested' });
  }],
  ['compaction', 'thread/compact/start', 'codex_context_compaction_unsupported', async (t, error) => {
    const { session } = await openSession(t, { 'thread/compact/start': refuse(error) });
    assert.ok(session.operations.kind === 'supported');
    return Promise.resolve(session.operations.invokeOperation({
      invocation: {
        invocationId: parseAgentOperationInvocationId('codex-ordinary-compaction'),
        operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [],
      },
      observationTurnId: parseAgentTurnId('codex-ordinary-compaction'),
    })).catch((failure: unknown) => failure);
  }],
  ['resume', 'thread/resume', 'codex_session_resume_unsupported', async (t, error) => {
    const harness = await instance(t, { 'thread/resume': refuse(error) });
    assert.ok(harness.adapter.resumption.kind === 'supported');
    return failureOf(Promise.resolve(harness.adapter.resumption.resumeSession({
      ...codexSessionInput(harness), binding: { conversationId: parseAgentProviderConversationId(THREAD) },
    })));
  }],
  ['branch', 'thread/fork', 'codex_session_branch_unsupported', async (t, error) => {
    const harness = await instance(t, { 'thread/fork': refuse(error) });
    assert.ok(harness.adapter.branching.kind === 'through_turn');
    return failureOf(Promise.resolve(harness.adapter.branching.branchSession({
      ...codexSessionInput(harness, { sessionId: 'codex-ordinary-branch' }),
      onBindingCreated: () => undefined,
      source: {
        sessionId: parseAgentSessionId('codex-ordinary-source'),
        binding: { conversationId: parseAgentProviderConversationId(THREAD) },
        throughTurn: { turnId: parseAgentTurnId('codex-ordinary-source-turn'), historyAnchor: parseAgentProviderHistoryAnchor('turn-1') },
      },
    })));
  }],
  ['image turn', 'turn/start', 'codex_image_input_unsupported', async (t, error) => {
    const { harness, session } = await openSession(t, { 'turn/start': refuse(error) });
    const path = join(harness.workingDirectory, 'screenshot.png');
    await writeFile(path, ONE_PIXEL_PNG);
    const execution = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'image', source: {
      type: 'local_file', path, mediaType: 'image/png', byteSize: ONE_PIXEL_PNG.byteLength, widthPixels: 1, heightPixels: 1,
      sha256: createHash('sha256').update(ONE_PIXEL_PNG).digest('hex'),
    } }] });
    return failureOf(Array.fromAsync(readProviderOutputs(execution.outputs)));
  }],
];

// ------------------------------------------------------------------------------------------------
//                Through the Public Driver
// ------------------------------------------------------------------------------------------------

test("an ordinary refusal of a method Codex offers keeps the operation's ordinary result, never its unsupported one", async (t) => {
  for (const [operation, method, unsupportedCode, run] of OPERATIONS) {
    for (const [name, error] of recordedOrdinary(method)) {
      await t.test(`${operation}, ${name}`, async (child) => {
        assert.notEqual(codeOf(await run(child, error)), unsupportedCode);
      });
    }
    await t.test(`${operation}, the method unknown (control)`, async (child) => {
      assert.equal(codeOf(await run(child, UNKNOWN_METHOD(method))), operation === 'image turn' ? undefined : unsupportedCode);
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                The Decision
// ------------------------------------------------------------------------------------------------

test("only Codex's own unknown-method answer, or JSON-RPC's method-not-found, proves a method unoffered", () => {
  const display = { withoutCredentials: (text: string) => text } as Parameters<typeof codexRequestError>[2];
  for (const method of ['turn/steer', 'turn/interrupt', 'thread/compact/start', 'thread/resume', 'thread/fork', 'thread/read',
    'collaborationMode/list', 'account/read', 'account/rateLimits/read', 'account/login/start', 'account/logout']) {
    for (const [name, error] of recordedOrdinary(method)) {
      assert.equal(codexRequestError(method, error, display).unoffered, undefined, `${method}: ${name}`);
    }
    assert.equal(codexRequestError(method, UNKNOWN_METHOD(method), display).unoffered, 'method', method);
    assert.equal(codexRequestError(method, { code: -32601, message: 'Method not found' }, display).unoffered, 'method', method);
    assert.equal(codexRequestError(method, UNKNOWN_METHOD(`${method}Everything`), display).unoffered, undefined, `${method}: another method`);
  }
});
