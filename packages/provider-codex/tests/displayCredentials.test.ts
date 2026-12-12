// ------------------------------------------------------------------------------------------------
//                displayCredentials.test.ts - The key the provider gives Codex is never published in a turn, whatever the policy - Dependencies: displayCredentialInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH, parseAgentTurnId, type AgentEvent, type AgentOutputSchema } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import {
  CONFIGURED_API_KEY,
  CREDENTIAL_POLICIES,
  REDACTED,
  withCredentialInstance,
  type CredentialInstanceInput,
} from './support/displayCredentialInstance.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';

/** OpenAI's 401 body, which Codex forwards in the turn error's message and `additionalDetails`. */
const UPSTREAM_BODY = JSON.stringify({ error: {
  message: `Incorrect API key provided: ${CONFIGURED_API_KEY}. You can find your API key at https://platform.openai.com/account/api-keys.`,
  type: 'invalid_request_error', param: null, code: 'invalid_api_key',
} });
const UNAUTHORIZED = { message: `unexpected status 401 Unauthorized: ${UPSTREAM_BODY}`, codexErrorInfo: 'unauthorized', additionalDetails: UPSTREAM_BODY };

const THREAD = 'thread-credential';
const TURN = 'turn-credential';
const note = (method: string, params: CodexJsonObject) =>
  ({ method, params: { threadId: THREAD, turnId: TURN, ...params } }) as CodexAppServerInboundMessage;
const turnOf = (during: readonly CodexAppServerInboundMessage[], end: CodexJsonObject): CodexRecordedTurn => ({
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }), ...during],
  afterApproval: [note('turn/completed', { turn: { id: TURN, items: [], ...end } })],
});

/** A command's output that quotes the key on three lines. */
const ECHOED = ['.env', '.env.local', '.env.production'].map((file) => `${file}:OPENAI_API_KEY=${CONFIGURED_API_KEY}\n`).join('');
const GREP = { type: 'commandExecution', id: 'command-1', command: 'grep -r OPENAI_API_KEY .', cwd: '/workspace', status: 'inProgress', commandActions: [] };

/** A command prints the key; then Codex is refused upstream, reports the 401 it will not retry, and fails the turn with it. */
const REFUSED_TURN = turnOf([
  note('item/started', { item: GREP }),
  note('item/commandExecution/outputDelta', { itemId: 'command-1', delta: ECHOED }),
  note('item/completed', { item: { ...GREP, status: 'completed', exitCode: 0 } }),
  note('error', { willRetry: false, error: UNAUTHORIZED }),
], { status: 'failed', error: UNAUTHORIZED });

const TITLE_SCHEMA: AgentOutputSchema = {
  type: 'object', properties: { title: { type: 'string', minLength: 1, maxLength: 80 } }, required: ['title'], additionalProperties: false,
};
/** The final answer quotes the key, as a model that read it from the environment might. */
const QUOTING_TURN = turnOf([note('item/completed', { item: {
  type: 'agentMessage', id: 'final-1', phase: 'final_answer', text: JSON.stringify({ title: `Key ${CONFIGURED_API_KEY}` }),
} })], { status: 'completed' });

async function runTurn(input: CredentialInstanceInput, output?: AgentOutputSchema): Promise<AgentProviderOutput[]> {
  return withCredentialInstance(input, async ({ instance, workingDirectory }) => {
    const session = await instance.adapter.createSession(codexSessionInput({ workingDirectory }));
    const execution = session.startTurn({
      turnId: parseAgentTurnId('codex-credential-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
      ...(output === undefined ? {} : { output: { kind: 'json_schema', schema: output } }),
    });
    return settleWithin(Array.fromAsync(readProviderOutputs(execution.outputs)), "the turn's outputs");
  });
}

const eventsOf = (outputs: readonly AgentProviderOutput[]): AgentEvent[] =>
  outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);

function errorMessages(events: readonly AgentEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type === 'runtime.error') return [event.payload.error.message];
    if (event.type === 'turn.completed' && event.payload.outcome === 'failed') return [event.payload.error.message];
    return [];
  });
}

for (const [name, policyCase] of Object.entries(CREDENTIAL_POLICIES)) {
  test(`with ${name}, command output and a native 401 quoting the configured key show Codex's text with only the key replaced`, async () => {
    const seen: string[] = [];
    const { policy, shown } = policyCase(seen);
    const outputs = await runTurn({ ...(policy === undefined ? {} : { policy }), turn: REFUSED_TURN });
    const events = eventsOf(outputs);
    assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []),
      [shown(ECHOED.replaceAll(CONFIGURED_API_KEY, REDACTED))]);
    const message = UNAUTHORIZED.message.replaceAll(CONFIGURED_API_KEY, REDACTED);
    assert.deepEqual(errorMessages(events), [shown(message), shown(message)]);
    assert.equal(JSON.stringify(outputs).includes(CONFIGURED_API_KEY), false);
    assert.deepEqual(seen.filter((value) => value.includes(CONFIGURED_API_KEY)), []);
  });
}

const CAT = { type: 'commandExecution', id: 'command-2', command: 'cat .env', cwd: '/workspace', status: 'inProgress', commandActions: [] };
const answerDelta = (delta: string) => note('item/agentMessage/delta', { itemId: 'answer-1', delta });
const ANSWER_TEXT = `The key is ${CONFIGURED_API_KEY}; run the tests`;
/**
 * A background command prints the key across two reads, then the start of another key-like value; while it
 * runs, the model quotes the key a few tokens at a time; Codex is interrupted before the command completes.
 */
const STREAMED_TURN = turnOf([
  note('item/started', { item: CAT }),
  note('item/commandExecution/outputDelta', { itemId: 'command-2', delta: `OPENAI_API_KEY=${CONFIGURED_API_KEY.slice(0, 12)}` }),
  note('item/commandExecution/outputDelta', { itemId: 'command-2', delta: `${CONFIGURED_API_KEY.slice(12)}\nBACKUP_KEY=sk-synth` }),
  answerDelta(`The key is ${CONFIGURED_API_KEY.slice(0, 1)}`),
  answerDelta(CONFIGURED_API_KEY.slice(1, 20)),
  answerDelta(CONFIGURED_API_KEY.slice(20)),
  answerDelta('; run the tests'),
  note('item/completed', { item: { type: 'agentMessage', id: 'answer-1', phase: 'commentary', text: ANSWER_TEXT } }),
], { status: 'interrupted' });

const streamedView = (events: readonly AgentEvent[]): string[] => events.flatMap((event) => {
  if (event.type === 'content.delta') return [`${event.payload.streamKind}: ${event.payload.delta}`];
  if (event.type === 'item.completed') return [`completed ${event.payload.itemKind}`];
  if (event.type === 'turn.completed') return [`turn ${event.payload.outcome}`];
  return [];
});

for (const [name, policyCase] of Object.entries(CREDENTIAL_POLICIES)) {
  test(`with ${name}, a configured key Codex streams in pieces is replaced whole, and text held for it is published before what ends its stream`, async () => {
    const { policy, shown } = policyCase([]);
    const outputs = await runTurn({ ...(policy === undefined ? {} : { policy }), turn: STREAMED_TURN });
    assert.deepEqual(streamedView(eventsOf(outputs)), [
      `command_output: ${shown('OPENAI_API_KEY=')}`,
      `command_output: ${shown(`${REDACTED}\nBACKUP_KEY=`)}`,
      `assistant_text: ${shown('The key is ')}`,
      `assistant_text: ${shown(REDACTED)}`,
      `assistant_text: ${shown('; run the test')}`,
      `assistant_text: ${shown('s')}`,
      'completed assistant_message',
      `command_output: ${shown('sk-synth')}`,
      'completed command_execution',
      'turn canceled',
    ]);
    assert.equal(JSON.stringify(outputs).includes(CONFIGURED_API_KEY), false);
  });
}

test('a structured final answer that quotes the configured key is selected with the key replaced', async () => {
  for (const policy of [undefined, (value: string) => value] as const) {
    const outputs = await runTurn({ ...(policy === undefined ? {} : { policy }), turn: QUOTING_TURN }, TITLE_SCHEMA);
    const terminal = eventsOf(outputs).find((event) => event.type === 'turn.completed');
    assert.deepEqual(terminal?.type === 'turn.completed' ? terminal.payload.structuredOutput : null,
      { kind: 'json', value: { title: `Key ${REDACTED}` } });
    assert.equal(JSON.stringify(outputs).includes(CONFIGURED_API_KEY), false);
  }
});

/** A subagent prompt that runs past the objective's bound, with the key across the bound. */
const PROMPT_LEAD = 'Split the work across the packages. '.repeat(120).slice(0, AGENT_COLLABORATION_OBJECTIVE_MAX_LENGTH - 20);
const SPAWNING_TURN = turnOf([note('item/completed', { item: {
  type: 'collabAgentToolCall', id: 'spawn-1', tool: 'spawnAgent', status: 'completed', senderThreadId: THREAD,
  receiverThreadIds: ['thread-worker'], agentsStates: { 'thread-worker': { status: 'running' } }, prompt: `${PROMPT_LEAD}${CONFIGURED_API_KEY} and report.`,
} })], { status: 'completed' });

test('a bound that falls inside the configured key cuts the placeholder, never the key', async () => {
  for (const policy of [undefined, (value: string) => value] as const) {
    const events = eventsOf(await runTurn({ ...(policy === undefined ? {} : { policy }), turn: SPAWNING_TURN }));
    const objectives = events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node.objective] : []);
    assert.deepEqual([...new Set(objectives)], [`${PROMPT_LEAD}${`${REDACTED} and report.`.slice(0, 20)}`]);
  }
});
