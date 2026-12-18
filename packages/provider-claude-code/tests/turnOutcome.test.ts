// ------------------------------------------------------------------------------------------------
//                turnOutcome.test.ts - How a turn ends, and what it leaves behind (D46, D47, checklist 5, 10)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentConfigurationRevisionId, parseAgentSessionId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createScriptedClaudeSdk, loadClaudeCodeFixture, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn, sessionConfiguration } from './support/harness.js';
import { editedRecording } from './support/recordings.js';

const completedPayload = (events: readonly AgentEvent[]) =>
  events.at(-1)!.payload as { outcome: string; error?: { code: string } };

async function oneTurn(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture) {
  const { instance, directory, sdk } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  return { turn, session, sdk, instance, directory };
}

test('two concurrent interrupts dispatch one native interrupt and share its receipt', { timeout: 20_000 }, async (t) => {
  const { sdk, instance, directory } = await openTestInstance(t, ['interrupt']);
  const { session } = await openTestSession(instance, directory);
  const receipts: Promise<unknown>[] = [];
  await runTestTurn(session as never, 'Run it.', () => {
    if (session.interruption.kind === 'supported' && receipts.length === 0) {
      const request = { turnId: parseAgentTurnId('turn-1'), reason: 'user_requested' as const };
      receipts.push(Promise.resolve(session.interruption.interruptTurn(request)), Promise.resolve(session.interruption.interruptTurn(request)));
    }
    return undefined;
  });
  const [first, second] = await Promise.all(receipts);
  assert.deepEqual(first, second);
  assert.equal(sdk.received.controls.filter((control) => control.action === 'interrupt').length, 1);
  await session.close({ reason: 'shutdown' });
});

test('a success result whose terminal reason is aborted_tools is canceled, never completed', { timeout: 20_000 }, async (t) => {
  const { turn, session } = await oneTurn(t, editedRecording('native-turn', (events) => { events[245]!.message.terminal_reason = 'aborted_tools'; }));
  assert.equal(completedPayload(turn.events).outcome, 'canceled');
  await session.close({ reason: 'shutdown' });
});

test('a five-hour stop overrides a successful result and its JSON output exactly once', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('structured-output', (events) => {
    const results = events.filter(({ kind, message }) => kind === 'message' && message?.type === 'result'
      && message.subtype === 'success' && message.is_error === false && message.terminal_reason === 'completed');
    assert.equal(results.length, 1);
    assert.deepEqual(results[0]!.message.structured_output, { capital: 'Paris' });
    results[0]!.message.terminal_reason = 'five_hour_line_reached';
  });
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-five-hour'), workingDirectory: directory, configuration: sessionConfiguration,
    output: { kind: 'json_schema', schema: { type: 'object', properties: { capital: { type: 'string' } }, required: ['capital'], additionalProperties: false } as never },
    onBindingCreated: () => undefined,
  });
  try {
    const { events } = await runTestTurn(session as never, 'Capital of France?', () => undefined);
    const completions = events.filter((event) => event.type === 'turn.completed');
    assert.equal(completions.length, 1);
    const { payload } = completions[0]!;
    assert.equal(payload.outcome, 'failed');
    assert.equal(payload.error?.category, 'rate_limited');
    assert.equal(payload.error?.code, 'claude_code_five_hour_line_reached');
    assert.deepEqual(payload.structuredOutput, { kind: 'unavailable', reason: 'provider_error' });
  } finally {
    await session.close({ reason: 'shutdown' });
  }
});

test('an unknown terminal reason on a success result is a failure, never success', { timeout: 20_000 }, async (t) => {
  const { turn, session } = await oneTurn(t, editedRecording('native-turn', (events) => { events[245]!.message.terminal_reason = 'brand_new_reason'; }));
  assert.equal(completedPayload(turn.events).outcome, 'failed');
  assert.equal(completedPayload(turn.events).error?.code, 'claude_code_terminal_reason_unrecognized');
  await session.close({ reason: 'shutdown' });
});

test('a result subtype a newer release adds still ends its turn, as a failure', { timeout: 20_000 }, async (t) => {
  const { turn, session } = await oneTurn(t, editedRecording('native-turn', (events) => { events[245]!.message.subtype = 'error_brand_new'; }));
  assert.equal(turn.events.at(-1)!.type, 'turn.completed');
  assert.equal(completedPayload(turn.events).outcome, 'failed');
  // Settled by the result itself, not by the recorded process ending afterwards.
  assert.equal(completedPayload(turn.events).error?.code, 'claude_code_error_brand_new');
  await session.close({ reason: 'shutdown' });
});

test('a stream delta whose event type changes still publishes its text', { timeout: 20_000 }, async (t) => {
  const { turn, session } = await oneTurn(t, editedRecording('structured-output', (events) => { events[12]!.message.event.type = 'content_block_delta_v2'; }));
  const text = turn.events.filter((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'assistant_text')
    .map((event) => (event.payload as { delta: string }).delta).join('');
  assert.ok(text.startsWith('The capital of France is Paris'), text);
  await session.close({ reason: 'shutdown' });
});

test('after /clear the turn names Claude\'s new conversation, and its anchor forks that conversation', { timeout: 20_000 }, async (t) => {
  const next = '7d6a2f1e-1c0b-4c2e-9d3f-5a4b3c2d1e0f';
  const fixture = editedRecording('structured-output', (events) => [...events.slice(0, 38),
    { kind: 'message', message: { type: 'conversation_reset', new_conversation_id: next, reason: 'clear', session_id: events[7]!.message.session_id } },
    { kind: 'message', message: { type: 'user', uuid: '9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d', session_id: next, parent_tool_use_id: null,
      message: { role: 'user', content: [{ type: 'text', text: 'after clear' }] } } },
    ...events.slice(38)]);
  const { instance, directory, sdk } = await openTestInstance(t, [fixture, 'structured-output', 'structured-output']);
  const opened = await openTestSession(instance, directory);
  const turn = await runTestTurn(opened.session as never, 'Go.', () => undefined);
  const refs = turn.events.at(-1)!.providerRefs as { conversationId?: string; historyAnchor?: string };
  assert.equal(refs.conversationId, next);
  assert.ok(refs.historyAnchor?.startsWith(`claude-fork-v2:${next}:`), refs.historyAnchor);
  await opened.session.close({ reason: 'shutdown' });
  if (instance.adapter.branching.kind !== 'through_turn') return assert.fail('branching is supported');
  const branched = await instance.adapter.branching.branchSession({
    sessionId: parseAgentSessionId('claude-after-clear'), workingDirectory: directory, configuration: sessionConfiguration,
    source: { sessionId: parseAgentSessionId('claude-session-1'), binding: opened.binding as never,
      throughTurn: { turnId: parseAgentTurnId('turn-1'), historyAnchor: refs.historyAnchor as never } },
    onBindingCreated: () => undefined,
  });
  assert.equal(sdk.received.options[1]!.resume, next);
  await branched.close({ reason: 'shutdown' });
  // Pinned until MS012 adds a binding-update port: the binding keeps the conversation the session opened with,
  // so closing and resuming restores the conversation from before the clear.
  const original = (opened.binding as { conversationId: string }).conversationId;
  assert.notEqual(original, next);
  if (instance.adapter.resumption.kind !== 'supported') return assert.fail('resumption is supported');
  const resumed = await instance.adapter.resumption.resumeSession({ sessionId: parseAgentSessionId('claude-resumed-after-clear'),
    workingDirectory: directory, configuration: sessionConfiguration, binding: opened.binding as never });
  assert.equal(sdk.received.options[2]!.resume, original);
  await resumed.close({ reason: 'shutdown' });
});

test('returning to claude-default restores Claude\'s own default mode, not the opening selection', { timeout: 20_000 }, async (t) => {
  const recorded = loadClaudeCodeFixture('questions');
  const init = recorded.events.find((event) => (event.message as { subtype?: string } | undefined)?.subtype === 'init')!.message as Record<string, unknown>;
  // Claude reports the mode it starts in: the opening's mode when one is passed, else its own default (acceptEdits here).
  const sdk = createScriptedClaudeSdk((options) => ({ ...recorded, events: [{
    kind: 'client_result', action: 'initializationResult', result: { commands: [], agents: [], models: [], account: {},
      claude_code_version: init.claude_code_version, capabilities: init.capabilities,
      current_permission_mode: typeof options.permissionMode === 'string' ? options.permissionMode : 'acceptEdits' } }, ...recorded.events] }));
  const { instance, directory } = await openTestInstance(t, [], { sdk: async () => sdk as never });
  const session = await instance.adapter.createSession({
    sessionId: parseAgentSessionId('claude-default-mode'), workingDirectory: directory,
    configuration: { kind: 'selected', revision: parseAgentConfigurationRevisionId('claude-configuration-3'), catalogRevision: 1, selections: [
      { key: 'permission_mode', fieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'plan' } }] },
    onBindingCreated: () => undefined,
  });
  if (session.configuration.kind !== 'selectable') return assert.fail('configuration is selectable');
  const catalog = await session.configuration.listConfiguration();
  const field = catalog.fields.find((entry) => entry.key === 'permission_mode')!;
  const result = await session.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode',
    expectedCatalogRevision: catalog.revision, expectedFieldRevision: field.revision, value: { fieldKind: 'single_select', optionId: 'claude-default' } } });
  assert.equal(result.status, 'completed');
  const modes = sdk.received.controls.filter((control) => control.action === 'setPermissionMode').map((control) => control.args[0]);
  assert.equal(modes.at(-1), 'acceptEdits');
  await session.close({ reason: 'shutdown' });
});
