// ------------------------------------------------------------------------------------------------
//                credentialDifferentialChannels.test.ts - A held credential prefix is continued only by its own public stream and released at its item's outcome - Dependencies: credentialDifferential, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { differences, replay } from './support/credentialDifferential.js';
import { agentMessage, isDelta, piece, scriptedTurn, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

/** Its tail shares no run of half a planted value, which D56 rule (4) would replace in the baseline too. */
const KEY = 'channel-held-synthetic-zyxwvu9876543210';
/** The baseline's `CODEX_ACCESS_TOKEN`, which no text holds. */
const UNRELATED = 'unrelated-env-ordinary-zyxwvutsrqpon';
const [HEAD, TAIL] = [KEY.slice(0, 15), KEY.slice(15)];

/** The turn with `KEY` configured, against the same turn with no credential its text holds configured. */
async function againstBaseline(turn: CodexRecordedTurn) {
  const play = (token: string) => replay({ env: { CODEX_ACCESS_TOKEN: token }, turnsByPrompt: { held: turn } },
    async (codex) => (await playTurn(codex, 'held')).published);
  const [baseline, planted] = await Promise.all([play(UNRELATED), play(KEY)]);
  return {
    problems: differences({ run: baseline, value: KEY }, { run: planted, value: KEY }, { streams: true }).problems,
    deltas: planted.published.filter(isDelta).map((output) => output.event.payload.delta),
    streams: Object.values(streams(planted.published)),
  };
}

const ITEM = 'item-held';
const reasoning = (summary: readonly string[] = [], content: readonly string[] = []): CodexJsonObject =>
  ({ type: 'reasoning', id: ITEM, summary: [...summary], content: [...content] });
const summaryDelta = (summaryIndex: number, delta: string) => piece('item/reasoning/summaryTextDelta', { itemId: ITEM, summaryIndex, delta });
const textDelta = (contentIndex: number, delta: string) => piece('item/reasoning/textDelta', { itemId: ITEM, contentIndex, delta });

// ------------------------------------------------------------------------------------------------
//                A Channel Switch Mid-Credential
// ------------------------------------------------------------------------------------------------

const [FIRST, SECOND] = [`The first part ends ${HEAD}`, `${TAIL} opens the second part.`];
const SWITCHES: Readonly<Record<string, readonly CodexAppServerInboundMessage[]>> = {
  'a reasoning summary part, then the part Codex adds after it': [
    summaryDelta(0, FIRST), piece('item/reasoning/summaryPartAdded', { itemId: ITEM, summaryIndex: 1 }), summaryDelta(1, SECOND),
  ],
  'a reasoning summary part, then a piece of the next part': [summaryDelta(0, FIRST), summaryDelta(1, SECOND)],
  'a reasoning content part, then a piece of the next part': [textDelta(0, FIRST), textDelta(1, SECOND)],
};

for (const [name, pieces] of Object.entries(SWITCHES)) {
  test(`${name}: the released public batch cannot join into a credential`, async () => {
    const completed = name.includes('content') ? reasoning([], [FIRST, SECOND]) : reasoning([FIRST, SECOND]);
    const run = await againstBaseline(scriptedTurn([piece('item/started', { item: reasoning() }), ...pieces, piece('item/completed', { item: completed })]));

    assert.deepEqual(run.problems, []);
    assert.deepEqual(run.deltas, ['The first part ends ', '[REDACTED]', ' opens the second part.']);
    assert.deepEqual(run.streams, [`The first part ends [REDACTED] opens the second part.`]);
  });
}

test("a reasoning summary part addition preserves protected publication across stream kinds", async () => {
  const run = await againstBaseline(scriptedTurn([
    piece('item/started', { item: reasoning() }),
    summaryDelta(0, FIRST),
    piece('item/reasoning/summaryPartAdded', { itemId: ITEM, summaryIndex: 1 }),
    textDelta(0, 'Raw thinking.'),
    summaryDelta(1, SECOND),
    piece('item/completed', { item: reasoning([FIRST, SECOND], ['Raw thinking.']) }),
  ]));

  assert.deepEqual(run.problems, []);
  assert.deepEqual(run.deltas, ['The first part ends ', 'Raw thinking.', '[REDACTED]', ' opens the second part.']);
});

// ------------------------------------------------------------------------------------------------
//                Ordinary Text Ending With a Key Prefix
// ------------------------------------------------------------------------------------------------

const ORDINARY = `Ordinary text ends with ${HEAD}`;
const command = (status: string) => ({ type: 'commandExecution', id: ITEM, command: 'pnpm test', cwd: '/workspace', status, commandActions: [] });
const STREAMS: Readonly<Record<string, Readonly<{ started: CodexJsonObject; delta: CodexAppServerInboundMessage; completed: CodexJsonObject }>>> = {
  'an assistant message': {
    started: agentMessage(ITEM, ''), delta: piece('item/agentMessage/delta', { itemId: ITEM, delta: ORDINARY }), completed: agentMessage(ITEM, ORDINARY),
  },
  'a reasoning summary': { started: reasoning(), delta: summaryDelta(0, ORDINARY), completed: reasoning([ORDINARY]) },
  'a reasoning text': { started: reasoning(), delta: textDelta(0, ORDINARY), completed: reasoning([], [ORDINARY]) },
  'a plan': {
    started: { type: 'plan', id: ITEM, text: '' }, delta: piece('item/plan/delta', { itemId: ITEM, delta: ORDINARY }), completed: { type: 'plan', id: ITEM, text: ORDINARY },
  },
  "a command's output": {
    started: command('inProgress'), delta: piece('item/commandExecution/outputDelta', { itemId: ITEM, delta: ORDINARY }),
    completed: { ...command('completed'), aggregatedOutput: ORDINARY, exitCode: 0 },
  },
};

for (const [name, item] of Object.entries(STREAMS)) {
  test(`${name} ending with a key prefix publishes the prefix, as it is, when Codex completes the item`, async () => {
    const run = await againstBaseline(scriptedTurn([
      piece('item/started', { item: item.started }), item.delta, piece('item/completed', { item: item.completed }),
    ]));

    assert.deepEqual(run.problems, []);
    assert.deepEqual(run.deltas, ['Ordinary text ends with ', HEAD]);
  });

  test(`${name} ending with a key prefix publishes the prefix, as it is, when its turn ends with the item still open`, async () => {
    const run = await againstBaseline(scriptedTurn([piece('item/started', { item: item.started }), item.delta]));

    assert.deepEqual(run.problems, []);
    assert.deepEqual(run.deltas, ['Ordinary text ends with ', HEAD]);
  });
}
