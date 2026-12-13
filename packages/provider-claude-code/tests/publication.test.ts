// ------------------------------------------------------------------------------------------------
//                publication.test.ts - What reaches the application, on every path (D33, checklist 2, 4, 6)
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId, type AgentEvent, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import {
  approve, openDriverInstance, openTestInstance, openTestSession, runTestTurn, sessionConfiguration, temporaryDirectory, writeProbeClaude,
} from './support/harness.js';
import { claudeCodePublication } from '../src/node/credentials.js';
import { claudeCodeStructuredOutput } from '../src/node/mapping/structuredOutput.js';
import { editedRecording } from './support/recordings.js';

const KEY = 'sk-ant-api03-FAKE-publication-key-0000';
const SCHEMA = { type: 'object', properties: { capital: { type: 'string' } }, required: ['capital'], additionalProperties: false };

/** Approvals allowed once; forms and questions answered with the application's own cancel. */
const answer = (request: AgentRequest): AgentRequestResolution | undefined => request.requestKind === 'approval'
  ? approve('allow-once')(request) : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' };

async function replay(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture, options: Partial<ClaudeCodeProviderOptions> = {},
  structured = false, direct = false) {
  const { instance, directory } = direct ? await openDriverInstance(t, [fixture], options) : await openTestInstance(t, [fixture], options);
  const session = structured
    ? await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-publication'), workingDirectory: directory,
      configuration: sessionConfiguration, output: { kind: 'json_schema', schema: SCHEMA as never }, onBindingCreated: () => undefined })
    : (await openTestSession(instance as never, directory)).session;
  const turn = await runTestTurn(session as never, 'Go.', answer);
  await session.close({ reason: 'shutdown' });
  return turn;
}

const deltas = (events: readonly AgentEvent[], itemId?: string) => events.filter((event) => event.type === 'content.delta'
  && (itemId === undefined || (event.payload as { itemId: string }).itemId === itemId)).map((event) => (event.payload as { delta: string }).delta);
/** The assistant's own text: hooks and tools publish their output on items of their own. */
const assistantText = (events: readonly AgentEvent[]) => deltas(events.filter((event) => event.type === 'content.delta'
  && (event.payload as { streamKind: string }).streamKind === 'assistant_text')).join('');
const outcome = (events: readonly AgentEvent[]) => (events.at(-1)!.payload as { outcome: string }).outcome;

test('long Bash output is published in order within the protocol\'s delta limit', { timeout: 20_000 }, async (t) => {
  const output = `${'0'.repeat(4_400)}\n${'1'.repeat(150)}`;
  // Claude's model-facing result for Bash is the same output: one copy is published, not two.
  const turn = await replay(t, editedRecording('native-turn', (events) => {
    events[23]!.message.tool_use_result.stdout = output;
    events[23]!.message.message.content[0].content = output;
  }));
  assert.equal(outcome(turn.events), 'completed');
  const started = turn.events.find((event) => event.type === 'item.started' && (event.payload as { itemKind: string }).itemKind === 'command_execution')!;
  const chunks = deltas(turn.events, (started.payload as { itemId: string }).itemId);
  assert.ok(chunks.length >= 2 && chunks.every((chunk) => chunk.length <= 4_000));
  assert.equal(chunks.join(''), output);
});

test('a command with surrounding whitespace is published exactly, as its item title', { timeout: 20_000 }, async (t) => {
  const turn = await replay(t, editedRecording('native-turn', (events) => { events[17]!.message.message.content[0].input.command = '  echo spike-hello\n'; }));
  // The first command's snapshot once its whole input is known (a streamed call opens before it).
  const started = turn.events.find((event) => event.type === 'item.started' && (event.payload as { itemKind: string }).itemKind === 'command_execution')!;
  const itemId = (started.payload as { itemId: string }).itemId;
  const whole = turn.events.find((event) => event.type === 'item.completed' && (event.payload as { itemId: string }).itemId === itemId)!;
  const payload = whole.payload as { title?: string; details?: { commandSummary?: string } };
  assert.equal(payload.title, '  echo spike-hello\n');
  assert.equal(payload.details?.commandSummary, undefined);
});

test('a display policy that omits a tool name publishes valid items and the turn completes', { timeout: 20_000 }, async (t) => {
  const turn = await replay(t, loadClaudeCodeFixture('mcp'), { displayPolicy: (value, context) => (context.field === 'toolName' ? undefined : value) });
  assert.equal(outcome(turn.events), 'completed');
  assert.ok(!turn.events.some((event) => event.type === 'runtime.warning'
    && (event.payload as { code: string }).code === 'claude_code_output_invalid'));
});

test('a credential inside structured output is replaced and the turn still completes', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => { events[38]!.message.structured_output = { capital: `Paris ${KEY}` }; });
  const turn = await replay(t, fixture, { credentials: { apiKey: KEY } }, true);
  const completed = turn.events.at(-1)!;
  assert.equal(completed.type, 'turn.completed');
  assert.deepEqual((completed.payload as { structuredOutput: unknown }).structuredOutput, { kind: 'json', value: { capital: 'Paris [REDACTED]' } });
  assert.ok(!JSON.stringify(turn.outputs).includes(KEY));
});

test('text held at a possible credential boundary is flushed when the stream is cut by a crash', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => [...events.slice(0, 13), { kind: 'error', name: 'Error', message: 'killed' }]);
  const turn = await replay(t, fixture, { credentials: { apiKey: KEY } });
  assert.equal(assistantText(turn.events), 'The capital of France is Paris');
  assert.equal(outcome(turn.events), 'failed');
});

test('text held at a possible credential boundary is flushed when the session closes mid-stream', { timeout: 20_000 }, async (t) => {
  // The provider session itself: a validated runtime stops its reader as close begins, an unvalidated one reads to the end.
  const fixture = editedRecording('structured-output', (events) => [...events.slice(0, 13), { kind: 'client', action: 'stopTask' }]);
  const directory = await temporaryDirectory(t);
  const driver = createClaudeCodeProviderDriver({
    sdk: async () => createScriptedClaudeSdk([fixture]), pathToClaudeCodeExecutable: await writeProbeClaude(directory),
    env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') }, credentials: { apiKey: KEY }, limits: { interruptGraceMs: 200 },
  });
  const instance = await driver.materialize({ providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-cut'), driverConfiguration: {} });
  t.after(() => instance.dispose?.());
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-cut-1'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined });
  const execution = session.startTurn({ turnId: 'turn-1' as never, interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] } as never);
  const events: AgentEvent[] = [];
  const reading = (async () => { for await (const output of execution.outputs) if (output.kind === 'event') events.push(output.event); })();
  while (!deltas(events).join('').includes('Pari')) await new Promise((resolve) => setTimeout(resolve, 10));
  await session.close({ reason: 'shutdown' });
  await reading;
  assert.equal(assistantText(events), 'The capital of France is Paris');
  assert.equal(outcome(events), 'canceled');
});

test('a credential that contains another is never revealed in part across deltas', { timeout: 20_000 }, async (t) => {
  const outer = 'sk-ant-api03-FAKE-outer-credential-0000';
  const fixture = editedRecording('structured-output', (events) => {
    events[11]!.message.event.delta.text = 'xx sk-ant-api03-FAKE-out';
    events[12]!.message.event.delta.text = 'er-credential-0000 yy';
    events[13]!.message.event.delta.text = '';
  });
  const turn = await replay(t, fixture, { credentials: { apiKey: outer }, extraSecretValues: ['api03-FAKE'] });
  assert.equal(assistantText(turn.events), 'xx [REDACTED] yy');
});

test('a usage model id holding a credential is published verbatim and never withheld', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => {
    const usage = events[38]!.message.modelUsage as Record<string, unknown>;
    events[38]!.message.modelUsage = Object.fromEntries(Object.entries(usage).map(([model, value]) => [`${model}-${KEY}`, value]));
  });
  const turn = await replay(t, fixture, { credentials: { apiKey: KEY } }, true);
  const usage = JSON.stringify(turn.events.filter((event) => event.type === 'usage.observed'));
  assert.ok(usage.includes(`-${KEY}"`), 'a model id is a machine identifier');
});

test('structured output keeps the fields its schema declares and leaves out a field Claude added, naming its path', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => {
    const result = events.find((event) => event.message?.type === 'result')!;
    result.message.structured_output = { ...result.message.structured_output, [`note-${KEY}`]: 'extra' };
  });
  // `all` would otherwise take the end of `capital` (D56 rule 3); a declared name is the application's own.
  const diagnostics: { reasonCode: string; fieldPath?: string }[] = [];
  const turn = await replay(t, fixture, { credentials: { apiKey: KEY }, extraSecretValues: ['all'], onDiagnostic: (entry) => diagnostics.push(entry) }, true);
  const result = (turn.events.at(-1)!.payload as { structuredOutput: { kind: string; value?: Record<string, unknown> } }).structuredOutput;
  assert.equal(result.kind, 'json');
  assert.deepEqual(Object.keys(result.value!), ['capital']);
  assert.deepEqual(diagnostics.filter((entry) => entry.reasonCode === 'claude_code_additive_field').map((entry) => entry.fieldPath),
    ['structured_output.note-[REDACTED]']);
});

test('a fork anchor whose message uuid equals the credential is left out with the refusal warning, and the turn completes', { timeout: 20_000 }, async (t) => {
  const fixture = loadClaudeCodeFixture('structured-output');
  const chain = (fixture.events.filter((event) => (event.message as { type?: string } | undefined)?.type === 'user').at(-1)!.message as { uuid: string }).uuid;
  const turn = await replay(t, fixture, { credentials: { apiKey: chain } }, true);
  const completed = turn.events.at(-1)!;
  assert.equal(outcome(turn.events), 'completed');
  const refs = completed.providerRefs as { conversationId?: string; historyAnchor?: string } | undefined;
  assert.deepEqual([typeof refs?.conversationId, refs?.historyAnchor], ['string', undefined]);
  assert.ok(turn.events.some((event) => event.type === 'runtime.warning'
    && (event.payload as { code: string }).code === 'claude_code_identifier_refused'));
});

test('under a newer reported version, a nested field the schema does not declare is left out at every depth and named', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => {
    for (const event of events) {
      if (event.message?.subtype === 'init') event.message.claude_code_version = '2.9.0';
    }
    const result = events.find((event) => event.message?.type === 'result')!;
    result.message.structured_output = { ...result.message.structured_output, meta: { futureDigest: 'sha256:abc123', rows: [{ futureDigest: 'x' }] } };
  });
  const diagnostics: { reasonCode: string; fieldPath?: string }[] = [];
  // Read from the driver directly: the registry would answer the undeclared fields as unavailable.
  const turn = await replay(t, fixture, { onDiagnostic: (entry) => diagnostics.push(entry) }, true, true);
  const value = (turn.events.at(-1)!.payload as { structuredOutput: { value?: Record<string, unknown> } }).structuredOutput.value!;
  assert.deepEqual(value, { capital: 'Paris' }, 'never published altered: left out');
  assert.deepEqual(diagnostics.filter((entry) => entry.reasonCode === 'claude_code_additive_field').map((entry) => entry.fieldPath), ['structured_output.meta']);
});

test('a field the schema does not declare is left out at every depth: nested objects, array items, map values and union branches', () => {
  const schema = { type: 'object', properties: {
    a: { type: 'object', properties: { b: { type: 'string' } } },
    list: { type: 'array', items: { type: 'object', properties: { c: { type: 'string' } } } },
    map: { type: 'object', additionalProperties: { type: 'object', properties: { v: { type: 'number' } } } },
    choice: { anyOf: [{ type: 'object', properties: { d: { type: 'string' } } }] },
  } };
  const value = { a: { b: 'x', futureDigest: 'sha' }, list: [{ c: 'y', extra: 1 }], map: { k1: { v: 1, w: 2 } }, choice: { d: 'z', e: 2 }, top: true };
  const paths: string[] = [];
  assert.deepEqual(claudeCodePublication<unknown>(claudeCodeStructuredOutput(value, schema, (path) => paths.push(path.text))),
    { a: { b: 'x' }, list: [{ c: 'y' }], map: { k1: { v: 1 } }, choice: { d: 'z' } });
  assert.deepEqual(paths, ['structured_output.a.futureDigest', 'structured_output.list[].extra', 'structured_output.map.k1.w',
    'structured_output.choice.e', 'structured_output.top']);
});
