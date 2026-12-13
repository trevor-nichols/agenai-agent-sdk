// ------------------------------------------------------------------------------------------------
//                nativeCapabilityAnswers.test.ts - What the running Codex does not offer is refused definitively, in each operation's own shape - Dependencies: codexHarness, testing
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
  type AgentTurnInputPart,
} from '@agen-ai/agent-protocol';

import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil, readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';

const THREAD = 'thread-capabilities';
const TURN = 'turn-capabilities';
const TURN_ID = parseAgentTurnId('codex-capabilities-turn');
const KNOWN = ['initialize', 'thread/start', 'thread/resume', 'thread/fork', 'thread/read', 'thread/compact/start', 'turn/start', 'turn/steer'];

/** codex-cli 0.167.2's answer to a method its request decoder does not know, as recorded, with its method list shortened. */
const unknownMethod = (method: string) => ({ code: -32600, message: `Invalid request: unknown variant \`${method}\`, expected one of ${
  KNOWN.filter((known) => known !== method).map((known) => `\`${known}\``).join(', ')}` });
const METHOD_NOT_FOUND = { code: -32601, message: 'Method not found' };
/** Recorded from codex-cli 0.167.2 for a sandbox value it does not know that happens to equal a method name. */
const UNKNOWN_PARAMETER = { code: -32600, message: 'Invalid request: unknown variant `turn/steer`, expected one of `read-only`, `workspace-write`, `danger-full-access`' };
/** How a Codex without `localImage` input refuses it: its decoder's text over the input variants it knows. */
const UNKNOWN_IMAGE_INPUT = { code: -32600, message: 'Invalid request: unknown variant `localImage`, expected one of `text`, `image`, `skill`, `mention`' };
const ONE_PIXEL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==', 'base64');

const unsupported = (code: string, message: string) => ({ category: 'invalid_request', code, message, recovery: { kind: 'none' } });
const agentErrorOf = async (opening: Promise<unknown>) => {
  const error = await settleWithin(opening.then(() => undefined, (failure: unknown) => failure), 'the opening to settle');
  assert.ok(error instanceof Error, 'Expected the opening to fail.');
  return (error as { agentError?: unknown }).agentError;
};

type Answer = (id: CodexJsonRpcId, turn: number) => readonly CodexAppServerInboundMessage[];
const started = (id: CodexJsonRpcId, turnId = TURN): CodexAppServerInboundMessage[] => [
  { id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } },
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'inProgress' } } },
];

/** A Codex that answers each request by method; a method without an answer is left waiting. */
function codexAnswering(answers: Readonly<Record<string, Answer>>): ScriptedCodexProcess {
  let turns = 0;
  const defaults: Readonly<Record<string, Answer>> = {
    initialize: (id) => [{ id, result: { userAgent: 'codex_cli_rs/0.167.2' } }],
    'config/read': (id) => [{ id, result: { config: {} } }],
    'configRequirements/read': (id) => [{ id, result: { requirements: null } }],
    'thread/start': (id) => [{ id, result: { thread: { id: THREAD } } }],
    'thread/resume': (id) => [{ id, result: { thread: { id: THREAD } } }],
    'turn/start': (id) => started(id),
  };
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message) || !('id' in message)) return;
    if (message.method === 'turn/start') turns += 1;
    for (const reply of (answers[message.method] ?? defaults[message.method])?.(message.id, turns) ?? []) codex.push(reply);
  });
}

async function openSession(t: TestContext, answers: Readonly<Record<string, Answer>> = {}) {
  const codex = codexAnswering(answers);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  t.after(() => session.close({ reason: 'other' }));
  return { codex, harness, session };
}

/** A session whose turn Codex is running, read through `turn.started`. */
async function runningTurn(t: TestContext, answers: Readonly<Record<string, Answer>>) {
  const opened = await openSession(t, answers);
  const execution = opened.session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the turn to start');
  return opened;
}

async function imagePart(directory: string): Promise<AgentTurnInputPart> {
  const path = join(directory, 'screenshot.png');
  await writeFile(path, ONE_PIXEL_PNG);
  return { type: 'image', source: {
    type: 'local_file', path, mediaType: 'image/png', byteSize: ONE_PIXEL_PNG.byteLength, widthPixels: 1, heightPixels: 1,
    sha256: createHash('sha256').update(ONE_PIXEL_PNG).digest('hex'),
  } };
}

const sentMethods = (codex: ScriptedCodexProcess) =>
  codex.sentMessages.flatMap((message) => 'method' in message && 'id' in message ? [message.method] : []);

// ------------------------------------------------------------------------------------------------
//                Session Operations
// ------------------------------------------------------------------------------------------------

test('a steer, an interrupt or a compaction the running Codex does not know is refused definitively in its own result', async (t) => {
  for (const [name, answer] of [['as codex-cli 0.167.2 answers', unknownMethod], ["with JSON-RPC's method-not-found", () => METHOD_NOT_FOUND]] as const) {
    await t.test(`steering, ${name}`, async (child) => {
      const { session } = await runningTurn(child, { 'turn/steer': (id) => [{ id, error: answer('turn/steer') }] });
      assert.ok(session.steering.kind === 'supported');
      assert.deepEqual(await session.steering.steerTurn({ turnId: TURN_ID, parts: [{ type: 'text', text: 'Also run the linter.' }] }),
        { status: 'rejected', error: unsupported('codex_turn_steer_unsupported', 'The running Codex does not offer turn/steer.') });
    });
    await t.test(`interruption, ${name}`, async (child) => {
      const { session } = await runningTurn(child, { 'turn/interrupt': (id) => [{ id, error: answer('turn/interrupt') }] });
      assert.ok(session.interruption.kind === 'supported');
      assert.deepEqual(await session.interruption.interruptTurn({ turnId: TURN_ID, reason: 'user_requested' }),
        { status: 'failed', error: unsupported('codex_turn_interrupt_unsupported', 'The running Codex does not offer turn/interrupt.') });
    });
    await t.test(`compaction, ${name}`, async (child) => {
      const { session } = await openSession(child, { 'thread/compact/start': (id) => [{ id, error: answer('thread/compact/start') }] });
      assert.ok(session.operations.kind === 'supported');
      const invocationId = parseAgentOperationInvocationId('codex-capabilities-compaction');
      assert.deepEqual(await settleWithin(Promise.resolve(session.operations.invokeOperation({
        invocation: { invocationId, operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('codex-capabilities-compaction'),
      })).catch((error: unknown) => ({ thrown: String(error) })), 'the compaction result'), {
        invocationId, status: 'failed',
        error: unsupported('codex_context_compaction_unsupported', 'The running Codex does not offer thread/compact/start.'),
      });
    });
  }
});

test("Codex's refusal of a parameter value that equals a method name stays the operation's ordinary refusal", async (t) => {
  const { session } = await runningTurn(t, { 'turn/steer': (id) => [{ id, error: UNKNOWN_PARAMETER }] });
  assert.ok(session.steering.kind === 'supported');
  assert.deepEqual(await session.steering.steerTurn({ turnId: TURN_ID, parts: [{ type: 'text', text: 'Also run the linter.' }] }), {
    status: 'rejected',
    error: { code: 'codex_turn_steer_rejected', message: 'Codex rejected steering for the expected active turn.', category: 'unknown', recovery: { kind: 'unknown' } },
  });
});

// ------------------------------------------------------------------------------------------------
//                Openings
// ------------------------------------------------------------------------------------------------

test('a resume the running Codex does not know fails the opening definitively', async (t) => {
  const codex = codexAnswering({ 'thread/resume': (id) => [{ id, error: unknownMethod('thread/resume') }] });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  assert.ok(harness.adapter.resumption.kind === 'supported');
  assert.deepEqual(await agentErrorOf(Promise.resolve(harness.adapter.resumption.resumeSession({
    ...codexSessionInput(harness), binding: { conversationId: parseAgentProviderConversationId(THREAD) },
  }))), unsupported('codex_session_resume_unsupported', 'The running Codex does not offer thread/resume.'));
});

test("a branch the running Codex cannot make natively fails definitively and is never emulated with another thread", async (t) => {
  const source = { id: THREAD, sessionId: 'native-session-1', forkedFromId: null, turns: [{ id: 'turn-1', status: 'completed' }] };
  for (const [unknown, answers, sent] of [
    ['thread/fork', { 'thread/read': (id: CodexJsonRpcId) => [{ id, result: { thread: source } }] }, ['initialize', 'config/read', 'configRequirements/read', 'thread/read', 'thread/fork']],
    ['thread/read', {}, ['initialize', 'config/read', 'configRequirements/read', 'thread/read']],
  ] as const) {
    await t.test(unknown, async (child) => {
      const codex = codexAnswering({ ...answers, [unknown]: (id: CodexJsonRpcId) => [{ id, error: unknownMethod(unknown) }] });
      const harness = await createCodexTestInstance({ processes: [codex] });
      child.after(() => harness.dispose());
      assert.ok(harness.adapter.branching.kind === 'through_turn');
      assert.deepEqual(await agentErrorOf(Promise.resolve(harness.adapter.branching.branchSession({
        ...codexSessionInput(harness, { sessionId: 'codex-capabilities-branch' }),
        onBindingCreated: () => undefined,
        source: {
          sessionId: parseAgentSessionId('codex-capabilities-source'),
          binding: { conversationId: parseAgentProviderConversationId(THREAD) },
          throughTurn: { turnId: parseAgentTurnId('codex-capabilities-source-turn'), historyAnchor: parseAgentProviderHistoryAnchor('turn-1') },
        },
      }))), unsupported('codex_session_branch_unsupported', `The running Codex does not offer ${unknown}.`));
      assert.deepEqual(sentMethods(codex), sent);
    });
  }
});

// ------------------------------------------------------------------------------------------------
//                Image Input
// ------------------------------------------------------------------------------------------------

test('image input the running Codex cannot decode fails the turn definitively', async (t) => {
  const { codex, harness, session } = await openSession(t, { 'turn/start': (id) => [{ id, error: UNKNOWN_IMAGE_INPUT }] });
  const image = await imagePart(harness.workingDirectory);
  const refused = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Describe this.' }, image] });
  assert.deepEqual(await agentErrorOf(Array.fromAsync(readProviderOutputs(refused.outputs))),
    unsupported('codex_image_input_unsupported', 'The running Codex does not accept image input.'));
  assert.ok(image.type === 'image' && image.source.type === 'local_file');
  assert.deepEqual(codex.sentMessages.flatMap((message) => 'method' in message && message.method === 'turn/start' ? [message.params?.input] : []),
    [[{ type: 'text', text: 'Describe this.' }, { type: 'localImage', path: image.source.path }]]);
});

test('steering image input the running Codex cannot decode is refused definitively', async (t) => {
  const { harness, session } = await runningTurn(t, { 'turn/steer': (id) => [{ id, error: UNKNOWN_IMAGE_INPUT }] });
  assert.ok(session.steering.kind === 'supported');
  assert.deepEqual(await session.steering.steerTurn({ turnId: TURN_ID, parts: [await imagePart(harness.workingDirectory)] }),
    { status: 'rejected', error: unsupported('codex_image_input_unsupported', 'The running Codex does not accept image input.') });
});
