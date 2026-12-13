// ------------------------------------------------------------------------------------------------
//                displayHoldOwners.test.ts - Held text belongs to its item's own thread: only that item's outcome, that thread's turn end or the session's close releases it - Dependencies: displayScriptedTurns, codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import { createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { replay } from './support/credentialDifferential.js';
import { carriedText } from './support/displayPlanting.js';
import { AT, agentMessage, isDelta, piece, playTurns, scriptedTurn, streams } from './support/displayScriptedTurns.js';
import { providerOutputIterator, settleWithin } from './support/providerExecutionReader.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';

const KEY = 'owner-held-synthetic-0123456789abcdef';
const [HEAD, TAIL] = [KEY.slice(0, 15), KEY.slice(15)];

const CHILD = 'thread-child-held';
const SPAWN = piece('item/completed', { item: {
  type: 'collabAgentToolCall', id: 'spawn-held', tool: 'spawnAgent', status: 'completed', senderThreadId: AT.threadId,
  receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: 'running' } }, prompt: 'Look around.',
} });
const child = (method: string, params: CodexJsonObject): CodexAppServerInboundMessage => ({ method, params: { threadId: CHILD, turnId: 'turn-child-held', ...params } });
const childDelta = (delta: string) => child('item/agentMessage/delta', { itemId: 'message-child', delta });
const parentDelta = (delta: string) => piece('item/agentMessage/delta', { itemId: 'message-parent', delta });

const turns = (turnsByPrompt: Record<string, ReturnType<typeof scriptedTurn>>) => replay(
  { env: { CODEX_ACCESS_TOKEN: KEY }, turnsByPrompt },
  (codex) => playTurns(codex, Object.keys(turnsByPrompt)),
);
const streamed = (published: unknown) => Object.values(streams(published as readonly unknown[]));

type Event = { type?: string; payload?: { itemId?: string; delta?: string } };
/** Where the item whose stream began with `opening` published `delta`, and where it completed. */
function positions(published: readonly unknown[], opening: string, delta: string) {
  const event = (output: unknown) => (output as { event?: Event } | null)?.event ?? {};
  const item = published.filter(isDelta).find((output) => output.event.payload.delta === opening)?.event.payload.itemId;
  return {
    released: published.findIndex((output) => event(output).type === 'content.delta' && event(output).payload?.itemId === item && event(output).payload?.delta === delta),
    completed: published.findIndex((output) => event(output).type === 'item.completed' && event(output).payload?.itemId === item),
  };
}

test("a subagent's held prefix survives the parent's turn end and continues with the subagent's next piece in the parent's next turn", async () => {
  const run = await turns({
    first: scriptedTurn([SPAWN, child('item/started', { item: agentMessage('message-child', '') }), childDelta(`Child text ends with ${HEAD}`)]),
    second: scriptedTurn([
      childDelta(`${TAIL} and more.`),
      child('item/completed', { item: agentMessage('message-child', `Child text ends with ${KEY} and more.`) }),
      turnCompleted(CHILD, 'turn-child-held'),
    ]),
  });

  assert.deepEqual(run.published.map(streamed), [['Child text ends with '], ['[REDACTED] and more.']]);
  assert.equal(carriedText(run.published).includes(KEY), false);
});

test("a subagent's turn end releases the subagent's held prefix and never the parent's", async () => {
  const run = await turns({ only: scriptedTurn([
    piece('item/started', { item: agentMessage('message-parent', '') }),
    parentDelta(`Parent says ${HEAD}`),
    SPAWN,
    child('item/started', { item: agentMessage('message-child', '') }),
    childDelta(`Child says ${HEAD}`),
    turnCompleted(CHILD, 'turn-child-held'),
    parentDelta(`${TAIL} done.`),
    piece('item/completed', { item: agentMessage('message-parent', `Parent says ${KEY} done.`) }),
  ]) });

  const [published] = run.published as unknown[][];
  assert.deepEqual(streamed(published), ['Parent says [REDACTED] done.', `Child says ${HEAD}`]);
  const { released, completed } = positions(published!, 'Child says ', HEAD);
  assert.ok(released >= 0 && released < completed, `released at ${released}, the subagent's item settled at ${completed}`);
});

test("the session's held text is published before its open items settle when Codex exits mid-turn", async (t) => {
  const at = { threadId: 'thread-cut', turnId: 'turn-cut' };
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: 'codex_cli_rs/0.167.2' } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: at.threadId } } },
    { id: 'agenai-codex-5', result: { turn: { id: at.turnId } } },
    turnStarted(at.threadId, at.turnId),
    { method: 'item/started', params: { ...at, item: agentMessage('message-cut', '') } },
    { method: 'item/agentMessage/delta', params: { ...at, itemId: 'message-cut', delta: `Codex was cut after ${HEAD}` } },
  ]);
  const harness = await createCodexTestInstance({ processes: [codex], configuration: { env: { PATH: '/usr/bin:/bin', CODEX_ACCESS_TOKEN: KEY } } });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const execution = session.startTurn({ turnId: parseAgentTurnId('codex-cut-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Run.' }] });
  const outputs = providerOutputIterator(execution.outputs);
  const published: unknown[] = [];
  const read = async () => {
    const next = await settleWithin(outputs.next(), 'the next output');
    if (!next.done) published.push(next.value);
    return next;
  };
  while (!published.some(isDelta)) await read();
  codex.exit(1);
  await settleWithin((async () => { while (!(await read()).done); })().catch((failure: unknown) => { published.push(failure); }), 'the turn to end');

  assert.deepEqual(published.filter(isDelta).map((output) => output.event.payload.delta), ['Codex was cut after ', HEAD]);
  const { released, completed } = positions(published, 'Codex was cut after ', HEAD);
  assert.ok(released >= 0 && released < completed, `released at ${released}, the item settled at ${completed}`);
  await session.close({ reason: 'other' });
});
