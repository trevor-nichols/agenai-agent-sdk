// ------------------------------------------------------------------------------------------------
//                portsCompaction.test.ts - Claude's own /compact as an operation, getContextUsage() as occupancy
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { peerFromRecording } from './support/cliPeer.js';
import { compacting, config, eventsOf, invocation, open, recorded, typeOf } from './support/compaction.js';
import { INITIALIZE, openRealPeer, settlesWithin, until, userFramesIn } from './support/realPeer.js';
import { openDriverInstance, openTestInstance, openTestSession, runTestTurn, sessionConfiguration } from './support/harness.js';

type Events = ClaudeCodeSdkFixture['events'];
/** The recorded config turn without its configuration changes. */
const configTurn = config.events.filter((event) => !(event.kind === 'client' && /^(setPermissionMode|setModel|applyFlagSettings)/u.test(String(event.action))));

for (const direct of [true, false]) test(`the compaction operation sends Claude's own /compact and completes on its compact boundary, raw=${direct}`, async (t) => {
  const diagnostics: string[] = [];
  const openInstance = direct ? openDriverInstance : openTestInstance;
  const { instance, sdk, directory } = await openInstance(t, [compacting], { onDiagnostic: (entry) => diagnostics.push(entry.reasonCode) });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('compact-callback'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined });
  assert.equal(session.operations.kind, 'supported');
  if (session.operations.kind !== 'supported') return;
  const catalog = await session.operations.listOperations();
  assert.deepEqual(catalog.operations.map((operation) => [operation.operationId, operation.fields.map((field) => field.fieldId)]),
    [['compact-context', ['instructions']]]);
  const outputs: AgentProviderOutput[] = [];
  let started = 0;
  const result = await session.operations.invokeOperation({ ...invocation('compact-1', catalog.operations[0]!.revision),
    onProviderExecutionStarted: () => { started += 1; }, onOutput: async (output) => { outputs.push(output); throw new Error('application observer failed'); } });
  assert.deepEqual([result.status, started], ['completed', 1]);
  assert.equal(diagnostics.filter((code) => code === 'claude_code_application_callback_failed').length, outputs.length);
  // Claude's own summary of the compacted conversation is the operation's output (OpenCode's review 32 A).
  assert.match((result as { outputText?: string }).outputText ?? '', /^Synthetic resume preamble: a condensed record of the prior turns follows/u);
  assert.equal((sdk.received.userMessages[0] as { message: { content: { text: string }[] } }).message.content[0]!.text, '/compact');
  assert.equal(Object.hasOwn(sdk.received.userMessages[0] as object, 'origin'), false, 'the provider composed /compact: no member is its author');
  const events = eventsOf(outputs);
  assert.equal(events.some((event) => event.type === 'turn.started' || event.type === 'turn.completed'), false);
  const compaction = events.find((event) => event.type === 'item.completed') as Extract<AgentEvent, { type: 'item.completed' }>;
  assert.deepEqual(compaction.payload, { ...compaction.payload, itemKind: 'context_compaction', status: 'completed',
    details: { trigger: 'manual', beforeTokens: 20037, afterTokens: 2902, durationMs: 2649 } });
  const usage = events.find((event) => event.type === 'context.usage.updated');
  assert.deepEqual(usage?.payload, { measurementScope: 'session', usedTokens: 20782, maxTokens: 1_000_000,
    compaction: { state: 'idle', thresholdTokens: 967_000 } });
  const next = await runTestTurn(session as never, 'Reply.', () => undefined, 'after-compact');
  assert.equal((next.events.at(-1)!.payload as { outcome: string }).outcome, 'completed', 'the same session continues');
  assert.deepEqual((sdk.received.userMessages[1] as { origin?: unknown }).origin, { kind: 'human' }, 'a member\'s prompt is stamped human');
  await session.close({ reason: 'shutdown' } as never);
});

// The departure ruling (item 4): the caller's abort ends only its own wait. Both routes still hand Claude's closing item and the
// usage after it to the session's callback (the registry admits output after its invocation settled), and the provider reports
// nothing as the application's failure.
for (const direct of [true, false]) test(`an aborted compaction caller leaves a pending output observer, and Claude's later output still reaches the callback, raw=${direct}`, async (t) => {
  const diagnostics: string[] = [];
  const onDiagnostic = ({ reasonCode }: { reasonCode: string }) => { diagnostics.push(reasonCode); };
  const { instance, sdk, directory } = direct ? await openDriverInstance(t, [compacting], { onDiagnostic })
    : await openTestInstance(t, [compacting], { onDiagnostic });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('compact-abandoned'),
    workingDirectory: directory, configuration: sessionConfiguration, onBindingCreated: () => undefined });
  if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
  const catalog = await session.operations.listOperations();
  const caller = new AbortController();
  const inside = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  t.after(() => hold.resolve());
  const published: string[] = [];
  const result = Promise.resolve(session.operations.invokeOperation({
    ...invocation('compact-abandoned', catalog.operations[0]!.revision), signal: caller.signal,
    onOutput: (output) => { published.push(typeOf(output)); inside.resolve(); return published.length === 1 ? hold.promise : undefined; },
  }));
  await inside.promise;
  caller.abort();
  try {
    assert.equal((await settlesWithin(250, result)).outcome, 'resolved');
    assert.equal((await result).status, 'accepted');
  } finally {
    hold.resolve();
  }
  // Claude's compaction turn ended and every output it produced was handed on: the provider then reads Claude's context usage.
  await until(() => sdk.received.controls.some((control) => control.action === 'contextUsage'));
  await until(() => published.includes('context.usage.updated'), 5_000).catch(() => assert.fail(published.join()));
  await session.close({ reason: 'shutdown' });
  assert.deepEqual(published.slice(0, 1), ['item.started']);
  assert.ok(published.includes('item.completed') && published.includes('usage.observed'), published.join());
  assert.equal(diagnostics.includes('claude_code_application_callback_failed'), false);
  assert.equal(sdk.received.userMessages.length, 1, 'the dispatched compaction went on without its caller');
});

for (const closeFromCallback of [true, false]) test(
  `registry close during a successful compaction callback, from callback=${closeFromCallback}`, async (t) => {
    const commands = recorded(config, 'supportedCommands')[0]?.result;
    const { behavior: { peer: script } } = peerFromRecording({ ...compacting, events: [
      { kind: 'client_result', action: 'initializationResult', result: { ...INITIALIZE.response.response, commands } },
      ...compacting.events,
    ] });
    const diagnostics: string[] = [];
    const peer = await openRealPeer(t, script, { onDiagnostic: ({ reasonCode }) => diagnostics.push(reasonCode) });
    const session = await peer.session();
    assert.equal(session.operations.kind, 'supported');
    const catalog = await session.operations.listOperations();
    const [compactOperation] = catalog.operations;
    assert.equal(compactOperation?.operationId, 'compact-context');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let closing: ReturnType<typeof session.close>;
    const operation = Promise.resolve(session.operations.invokeOperation({
      ...invocation('compact-close', compactOperation.revision),
      onOutput(output) {
        if (output.kind !== 'event' || output.event.type !== 'item.started') return;
        entered.resolve();
        if (closeFromCallback) {
          closing = session.close({ reason: 'shutdown' });
          return;
        }
        return release.promise;
      },
    }));
    const stopped = assert.rejects(operation, { name: 'AbortError' });
    void stopped.catch(() => undefined);
    try {
      await entered.promise;
      if (!closeFromCallback) closing = session.close({ reason: 'shutdown' });
      assert.equal((await settlesWithin(350, operation)).outcome, 'rejected');
      await stopped;
      await closing;
      const prompts = userFramesIn(await peer.traffic()).map((frame) => JSON.parse(frame.in!).message.content[0].text);
      assert.deepEqual(prompts, ['/compact']);
    } finally {
      release.resolve();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(diagnostics.includes('claude_code_application_callback_failed'), false);
  },
);

test('a compaction asked once close began is refused, and no /compact reaches Claude', async (t) => {
  const { instance, sdk, directory } = await openTestInstance(t, [compacting]);
  const { session } = await openTestSession(instance, directory);
  if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
  const catalog = await session.operations.listOperations();
  const closed = session.close({ reason: 'shutdown' });
  const operations = session.operations;
  const refused = await Promise.resolve().then(() => operations.invokeOperation({ ...invocation('compact-closing', catalog.operations[0]!.revision),
    onProviderExecutionStarted: () => assert.fail('the operation never starts'), onOutput: () => undefined })).then(() => 'accepted',
    (error: { code?: string }) => error.code);
  await closed;
  assert.equal(refused, 'session_unusable');
  assert.deepEqual(sdk.received.userMessages, []);
});

test('an automatic compaction held from before /compact was dispatched never completes the operation', async (t) => {
  const events = [...compacting.events];
  const boundary = events.findIndex((event) => event.kind === 'message' && (event.message as { subtype?: string }).subtype === 'compact_boundary');
  const [moved] = events.splice(boundary, 1);
  const message = moved!.message as { compact_metadata: Record<string, unknown> };
  const automatic = { ...moved!, message: { ...message, compact_metadata: { ...message.compact_metadata, trigger: 'auto' } } };
  events.splice(events.findIndex((event) => event.kind === 'client' && event.action === 'push_user'), 0, automatic);
  const { instance, directory } = await openTestInstance(t, [{ scenario: 'compact', events }]);
  const { session } = await openTestSession(instance, directory);
  if (session.operations.kind !== 'supported') return assert.fail('operations are supported');
  const revision = (await session.operations.listOperations()).operations[0]!.revision;
  const result = await session.operations.invokeOperation(invocation('compact-held', revision));
  assert.equal(result.status, 'failed');
  assert.equal(result.status === 'failed' ? result.error?.code : undefined, 'claude_code_compaction_not_performed');
  await session.close({ reason: 'shutdown' });
});

test('summarization instructions follow /compact as Claude\'s own argument', async (t) => {
  const { instance, sdk, directory } = await openTestInstance(t, [compacting]);
  const { session } = await openTestSession(instance, directory);
  if (session.operations.kind !== 'supported') return assert.fail('operations are supported');
  const revision = (await session.operations.listOperations()).operations[0]!.revision;
  const result = await session.operations.invokeOperation(invocation('compact-2', revision, 'Keep the file list.'));
  assert.equal(result.status, 'completed');
  assert.equal((sdk.received.userMessages[0] as { message: { content: { text: string }[] } }).message.content[0]!.text, '/compact Keep the file list.');
  await session.close({ reason: 'shutdown' });
});

test('no compaction is offered while the session lists no built-in compact command', async (t) => {
  const unlisted = configTurn.filter((event) => event.kind !== 'client_result');
  const { instance, directory } = await openTestInstance(t, [{ scenario: 'no-commands', events: open(unlisted) }]);
  const { session } = await openTestSession(instance, directory);
  if (session.operations.kind !== 'supported') return assert.fail('operations are supported');
  assert.deepEqual((await session.operations.listOperations()).operations, []);
  await assert.rejects(Promise.resolve(session.operations.invokeOperation(invocation('compact-3', 1))));
  await session.close({ reason: 'shutdown' });
});

test('each turn publishes Claude\'s context usage before it completes', async (t) => {
  const { instance, sdk, directory } = await openTestInstance(t, [{ scenario: 'turn', events: open(configTurn) }]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Reply.', () => undefined);
  const types = turn.events.map((event) => event.type);
  assert.deepEqual(types.slice(-2), ['context.usage.updated', 'turn.completed']);
  assert.deepEqual(turn.events.at(-2)!.payload, { measurementScope: 'session', usedTokens: 15_882, maxTokens: 1_000_000,
    compaction: { state: 'idle', thresholdTokens: 967_000 } });
  assert.deepEqual(sdk.received.controls.find((control) => control.action === 'contextUsage')?.args, [{ detail: 'summary' }]);
  await session.close({ reason: 'shutdown' });
});

/** The recorded turn twice, the copy with fresh uuids, Claude reporting less context after the second without a compaction. */
function shrinkingTurns(): ClaudeCodeSdkFixture {
  // One session: the recording's own close would end it after the first turn.
  const turnEvents = configTurn.filter((event) => event.kind !== 'end' && event.kind !== 'client_result'
    && !(event.kind === 'client' && event.action === 'close'));
  const copy = JSON.parse(JSON.stringify(turnEvents).replace(/-4000-8000-/gu, '-4000-8001-')) as Events;
  const [smaller, larger] = recorded(config, 'contextUsage');
  return { scenario: 'shrinking', events: open([...turnEvents, ...copy, larger!, smaller!]) };
}

test('less context without a compaction is withheld with one warning, never published as a drop', async (t) => {
  const { instance, directory } = await openTestInstance(t, [shrinkingTurns()]);
  const { session } = await openTestSession(instance, directory);
  const first = await runTestTurn(session as never, 'Reply.', () => undefined, 'turn-1');
  assert.equal((first.events.find((event) => event.type === 'context.usage.updated')?.payload as { usedTokens: number }).usedTokens, 19_829);
  const second = await runTestTurn(session as never, 'Reply again.', () => undefined, 'turn-2');
  assert.equal(second.events.some((event) => event.type === 'context.usage.updated'), false);
  assert.deepEqual(second.events.filter((event) => event.type === 'runtime.warning').map((event) => (event.payload as { code: string }).code),
    ['claude_code_context_usage_not_reported']);
  assert.equal((second.events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  await session.close({ reason: 'shutdown' });
});
