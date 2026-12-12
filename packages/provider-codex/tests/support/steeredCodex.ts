// ------------------------------------------------------------------------------------------------
//                steeredCodex.ts - A running Codex turn the tests steer and end, recording user messages as Codex does - Dependencies: codexHarness, testing
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentTurnSteeringResult } from '@agen-ai/agent-runtime';

import type { CodexAppServerRequest, CodexJsonObject } from '../../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './codexHarness.js';
import { readEventsUntil, waitUntil } from './providerExecutionReader.js';

export const STEERED_THREAD = 'thread-steer';
export const STEERED_TURN = 'turn-steer';
const TURN_ID = parseAgentTurnId('codex-steer-turn');
const OWN_INPUT = 'own-input';

/** Codex messages reach the provider through a pipe; this outlasts their delivery. */
export const ingested = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

/**
 * How the Codex records user messages. `id`: Codex 0.167.2, whose `userMessage` item always carries `clientId`,
 * null for input sent without one. `order`: a Codex without the member. `ownInput`: whether the turn records its
 * own input as it starts or only when the test calls `recordOwnInput`.
 */
export interface SteeredCodexShape {
  readonly records: 'id' | 'order';
  readonly ownInput?: 'at-start' | 'by-test';
}

export function userMessageItem(shape: SteeredCodexShape, id: string, clientId: string | null, method = 'item/completed') {
  return { method, params: {
    threadId: STEERED_THREAD, turnId: STEERED_TURN,
    item: { type: 'userMessage', id, content: [], ...(shape.records === 'id' ? { clientId } : {}) },
  } };
}

export const turnEnded = (status: string) => ({ method: 'turn/completed', params: {
  threadId: STEERED_THREAD, turn: { id: STEERED_TURN, items: [], status },
} });
export const clientIdOf = (steer: CodexAppServerRequest) => String(steer.params?.clientUserMessageId);
export const steersSent = (codex: ScriptedCodexProcess) => codex.sentMessages.filter(
  (message): message is CodexAppServerRequest => 'method' in message && 'id' in message && message.method === 'turn/steer');

/** `pending` while the steering result has not settled once Codex's messages so far were delivered. */
export const settledYet = async (steering: Promise<AgentTurnSteeringResult>) =>
  Promise.race([steering.then(() => 'settled'), ingested().then(() => 'pending')]);

/** The steering result once Codex's messages so far were delivered, or `still pending`. */
export const resultYet = async (steering: Promise<AgentTurnSteeringResult>) =>
  Promise.race([steering, ingested().then(() => 'still pending' as const)]);

export const rejected = (code: string, message: string) =>
  ({ status: 'rejected', error: { code, message, category: 'unknown', recovery: { kind: 'unknown' } } });

/**
 * A runtime session whose Codex turn runs until the test ends it; `onSteer` is what Codex does with each
 * `turn/steer`. The turn's own input is recorded as its first `userMessage`, as Codex records it before any
 * pending input.
 */
export async function steeredCodexTurn(
  t: TestContext,
  shape: SteeredCodexShape,
  onSteer: (steer: CodexAppServerRequest, codex: ScriptedCodexProcess) => void,
) {
  const recordOwnInput = (process: ScriptedCodexProcess) => {
    process.push(userMessageItem(shape, OWN_INPUT, null, 'item/started'));
    process.push(userMessageItem(shape, OWN_INPUT, null, 'item/completed'));
  };
  let turns = 0;
  const codex = createScriptedCodexProcess([], (message, process) => {
    if (!('method' in message) || !('id' in message)) return;
    const { id, method } = message;
    if (method === 'initialize') process.push({ id, result: { userAgent: 'codex_cli_rs/0.167.2' } });
    else if (method === 'config/read') process.push({ id, result: { config: {} } });
    else if (method === 'thread/start') process.push({ id, result: { thread: { id: STEERED_THREAD } } });
    else if (method === 'turn/start') {
      turns += 1;
      const turn = { id: turns === 1 ? STEERED_TURN : `${STEERED_TURN}-${turns}`, items: [], status: 'inProgress' };
      process.push({ id, result: { turn } });
      process.push({ method: 'turn/started', params: { threadId: STEERED_THREAD, turn } });
      if (turns === 1 && shape.ownInput !== 'by-test') recordOwnInput(process);
    } else if (method === 'turn/steer') onSteer(message, process);
    else process.push({ id, result: {} as CodexJsonObject });
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn({ turnId: TURN_ID, interactionMode: 'default', parts: [{ type: 'text', text: 'Fix the parser.' }] });
  await readEventsUntil(execution.outputs, (event) => event.type === 'turn.started', 'the turn to start');
  assert.ok(session.steering.kind === 'supported');
  const steering = session.steering;
  /** Steers the running turn; `sent` resolves with the `turn/steer` Codex received for it. */
  const steer = (text: string, signal?: AbortSignal) => {
    const before = steersSent(codex).length;
    const result = Promise.resolve(steering.steerTurn({ turnId: TURN_ID, parts: [{ type: 'text', text }], ...(signal ? { signal } : {}) }));
    const sent = async () => {
      await waitUntil(() => steersSent(codex).length > before, 'Codex to receive the steer');
      const request = steersSent(codex)[before];
      assert.ok(request, 'Codex received the steer');
      return request;
    };
    return { result, sent };
  };
  return { codex, session, execution, steer, recordOwnInput: () => recordOwnInput(codex) };
}
