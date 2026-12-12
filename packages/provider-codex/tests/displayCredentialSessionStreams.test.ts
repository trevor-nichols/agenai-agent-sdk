// ------------------------------------------------------------------------------------------------
//                displayCredentialSessionStreams.test.ts - Each session holds its own possible credential prefix, even on one Codex thread - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentProviderConversationId, parseAgentSessionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonRpcId } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readEventsUntil } from './support/providerExecutionReader.js';

const CREDENTIAL = 'codex-api-synthetic-0123456789abcdef';
const THREAD = 'thread-shared';
const ITEM = 'msg-shared';

/** A Codex on the shared thread whose turn starts its agent message and then waits for the test's pieces. */
function sessionCodex(turnId: string): ScriptedCodexProcess {
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message) || !('id' in message)) return;
    const id = message.id as CodexJsonRpcId;
    if (message.method === 'initialize') codex.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (message.method === 'config/read') codex.push({ id, result: { config: {} } });
    if (message.method === 'thread/resume') codex.push({ id, result: { thread: { id: THREAD } } });
    if (message.method !== 'turn/start') return;
    codex.push({ id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } });
    codex.push({ method: 'turn/started', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'inProgress' } } });
    codex.push({ method: 'item/started', params: { threadId: THREAD, turnId, item: { type: 'agentMessage', id: ITEM, text: '' } } });
  });
}

const delta = (turnId: string, text: string): CodexAppServerInboundMessage =>
  ({ method: 'item/agentMessage/delta', params: { threadId: THREAD, turnId, itemId: ITEM, delta: text } });
const ending = (turnId: string, text: string): readonly CodexAppServerInboundMessage[] => [
  { method: 'item/completed', params: { threadId: THREAD, turnId, item: { type: 'agentMessage', id: ITEM, text } } },
  { method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'completed' } } },
];
const streamed = (events: readonly AgentEvent[]) =>
  events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');

test("a credential one session's stream holds back never reaches another session's stream on the same Codex thread", async (t) => {
  const [first, second] = [sessionCodex('turn-first'), sessionCodex('turn-second')];
  const harness = await createCodexTestInstance({ processes: [first, second], configuration: { env: { CODEX_API_KEY: CREDENTIAL } } });
  t.after(() => harness.dispose());
  assert.ok(harness.adapter.resumption.kind === 'supported');
  const resume = harness.adapter.resumption;
  const resumeOn = (sessionId: string) => resume.resumeSession({
    ...codexSessionInput(harness, { sessionId: parseAgentSessionId(sessionId) }),
    binding: { conversationId: parseAgentProviderConversationId(THREAD) },
  });
  // One after the other, so each session gets its own scripted Codex.
  const a = await resumeOn('codex-stream-a');
  const b = await resumeOn('codex-stream-b');
  t.after(() => Promise.all([a.close({ reason: 'other' }), b.close({ reason: 'other' })]));

  const turnA = a.startTurn({ turnId: parseAgentTurnId('codex-stream-turn-a'), interactionMode: 'default', parts: [{ type: 'text', text: 'Show the key.' }] });
  const eventsA = await readEventsUntil(turnA.outputs, (event) => event.type === 'item.started', 'the first turn to start its message');
  first.push(delta('turn-first', `Key ${CREDENTIAL.slice(0, 15)}`));
  // Read through the piece before the possible credential, so the rest is held while the other session streams.
  eventsA.push(...await readEventsUntil(turnA.outputs, (event) => event.type === 'content.delta', "the first turn's first piece"));

  const turnB = b.startTurn({ turnId: parseAgentTurnId('codex-stream-turn-b'), interactionMode: 'default', parts: [{ type: 'text', text: 'Say hello.' }] });
  await readEventsUntil(turnB.outputs, (event) => event.type === 'item.started', 'the second turn to start its message');
  for (const message of [delta('turn-second', 'hello from the second session'), ...ending('turn-second', 'hello from the second session')]) second.push(message);
  const eventsB = await readEventsUntil(turnB.outputs, (event) => event.type === 'turn.completed', 'the second turn to complete');

  for (const message of [delta('turn-first', `${CREDENTIAL.slice(15)} done`), ...ending('turn-first', `Key ${CREDENTIAL} done`)]) first.push(message);
  eventsA.push(...await readEventsUntil(turnA.outputs, (event) => event.type === 'turn.completed', 'the first turn to complete'));

  assert.equal(streamed(eventsB), 'hello from the second session');
  assert.equal(streamed(eventsA), 'Key [REDACTED] done');
});
