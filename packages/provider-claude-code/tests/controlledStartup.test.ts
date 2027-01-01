// ------------------------------------------------------------------------------------------------
//                controlledStartup.test.ts - Native startup reports before binding and the final settings read
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../src/controlReceipt.js';
import type { ClaudeCodeControlField } from '../src/controlTypes.js';
import { readClaudeCodeControlMenu } from '../src/node/controls/catalog.js';
import type { ClaudeCodeControlRuntime } from '../src/node/controls/runtime.js';
import { verifyClaudeCodeSettingsAtInput, verifyClaudeCodeStartup } from '../src/node/controls/startup.js';
import { readClaudeCodeInitialization } from '../src/node/session/native.js';
import { fixture as sessionFixture, model } from './support/controlledEvidence.js';

const sources = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const selection = { ...sources, model: 'opus', effort: 'low', permissionMode: 'default' } as const;
const row = { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-fixture',
  supportsEffort: true, supportedEffortLevels: ['low', 'high'], supportsFastMode: true };
const raw = { models: [row], claude_code_version: '2.1.358', current_permission_mode: 'default', hooks_applied: false, fast_mode_state: 'cooldown' };
const policy = { disabledByPolicy: false, managedOnly: false, pluginOnly: false, allDisabled: false, policyHookCount: 0 };
const hooks = { events: [], hooks: [], policy };
const state = { managedOnly: false, workspaceDirectories: [], originalCwd: '/private', rules: [] };
const query = {
  getContextUsage: async ({ detail }: { detail: string }) => detail === 'summary' ? { isAutoCompactEnabled: false, autoCompactThreshold: 100 } : {},
  getHooksListing: async () => hooks, listPermissionRules: async () => ({ state }),
};
const settings = { sources: [{ source: 'flagSettings' }, { source: 'policySettings' }], applied: { effort: 'low' } };

function fixture(required: ClaudeCodeControlField[] = ['effort', 'permissionMode'], fastMode?: boolean,
  approvedSources?: ClaudeCodeControlRuntime['approvedSources']) {
  const choice = { ...selection, ...(fastMode !== undefined && { fastMode }),
    ...(approvedSources && { inlineSettings: 'registered' as const }) };
  const observer = createControlReceipt(claudeCodeControlSchema, {
    runtime: { version: '0.3.358', route: 'api-key' }, launchId: randomUUID(), proposalRevision: 'startup', selection: choice, requireBeforeInput: required,
  });
  const control: ClaudeCodeControlRuntime = {
    selection: choice, observer, ...(approvedSources && { approvedSources }), nativeSessionId: randomUUID(), workingDirectory: '/private', executableVersion: raw.claude_code_version,
    sessionId: parseAgentSessionId('controlled-startup'), expiresAtMs: Date.now() + 10_000,
    menu: readClaudeCodeControlMenu([row], ['manual'], sources),
    check: () => undefined, checkAccount: () => undefined, guard: check => check(), reserveSend: () => assert.fail(),
  };
  for (const field of Object.keys(choice) as (keyof typeof choice)[]) {
    observer.sent(field, field === 'inlineSettings' ? 'queryOptions.settings' : 'queryOptions.' + field, choice[field]);
  }
  return {
    control,
    verify: (overrides: object = {}, methods: object = query, report: unknown = settings) => verifyClaudeCodeStartup(
      control, { initialization: readClaudeCodeInitialization({ ...raw, ...overrides }), query: methods }, report, new AbortController().signal, 100,
    ),
  };
}

test('independent startup reports preserve false, cooldown, complete counts and missing native identity', async () => {
  const f = fixture(['hooks', 'hooksApplied', 'permissionRules', 'fastModeState', 'autoCompactEnabled', 'autoCompactThreshold']);
  await f.verify();
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(f.control.observer.receipt())));
  assert.deepEqual(receipt.ids, {});
  const values = Object.fromEntries(receipt.observations.flatMap(entry => entry.kind === 'reported' ? [[entry.field, entry.value]] : []));
  assert.deepEqual(values, {
    permissionMode: 'default', hooksApplied: false, effort: 'low', fastModeState: 'cooldown', autoCompactEnabled: false,
    autoCompactThreshold: 100, hooks: { count: 0 }, permissionRules: { count: 0 },
  });
  assert.ok(!JSON.stringify(receipt).includes('/private'));

  const command = { type: 'command', command: '/private/review', args: ['private-arg'] } as const;
  const approved = { hooks: { PreToolUse: [{ matcher: 'Read', hooks: [command] }] } };
  const inline = { effective: approved, sources: [{ source: 'flagSettings', settings: approved }] };
  const listing = { policy, events: [{ name: 'PreToolUse', hookCount: 1 }], hooks: [
    { event: 'PreToolUse', source: 'flagSettings', type: 'command', commandText: command.command, matcher: 'Read' },
  ] };
  const selected = () => fixture(['hooks'], undefined, { settings: approved });
  const ready = selected();
  await ready.verify({}, { ...query, getHooksListing: async () => listing }, inline);
  assert.doesNotMatch(JSON.stringify(ready.control.observer.receipt()), /private/u);
  await assert.rejects(verifyClaudeCodeSettingsAtInput(ready.control, inline, query, new AbortController().signal), ControlError);
  for (const change of [{ disabled: true }, { source: 'pluginHook' }, { matcher: 'Edit' }, { commandText: 'other' }]) {
    await assert.rejects(selected().verify({}, { ...query, getHooksListing: async () => ({
      ...listing, hooks: [{ ...listing.hooks[0], ...change }],
    }) }, inline), ControlError);
  }
});

test('startup context occupancy and input tokens alone do not imply prior assistant output', async () => {
  for (const apiUsage of [null, { input_tokens: 120, output_tokens: 0 }, { input_tokens: 120 }]) {
    await fixture().verify({}, { ...query, getContextUsage: async () => ({ totalTokens: 900, apiUsage }) });
  }
});

test('only an active Fast report contradicting an explicit opt-out blocks startup', async () => {
  for (const fast of [false, true, undefined]) {
    for (const state of ['on', 'off', 'cooldown', undefined]) {
      const f = fixture([], fast);
      const opening = f.verify({ fast_mode_state: state, ...(state === 'off' && { fast_mode_disabled_reason: 'pending' }) });
      if (fast === false && state === 'on') {
        await assert.rejects(opening, (error: unknown) => error instanceof ControlError
          && error.reason.code === 'mismatch' && error.reason.field === 'fastMode');
        continue;
      }
      await opening;
      f.control.observer.dispatch();
      f.control.observer.bind({ requestId: randomUUID() });
      const receipt = parseClaudeCodeControlReceipt(f.control.observer.receipt());
      assert.equal(receipt.fields.find(entry => entry.field === 'fastMode')?.outcome, 'unavailable');
      assert.deepEqual(receipt.observations.flatMap(fact => fact.kind === 'reported' && fact.field === 'fastModeState'
        ? [fact.value] : []), state === undefined ? [] : [state]);
    }
  }
  await assert.rejects(fixture(['fastModeState'], false).verify({ fast_mode_state: undefined }), ControlError);
});

test('stale catalog, changed executable, missing mode or effort and partial reports cannot qualify startup', async () => {
  for (const change of [{ models: [{ ...row, resolvedModel: 'claude-changed' }] }, { models: [] },
    { claude_code_version: 'changed' }, { current_permission_mode: undefined }, { current_permission_mode: 'plan' }]) {
    await assert.rejects(fixture().verify(change), ControlError);
  }
  for (const applied of [{}, { effort: 'high' }, { effort: null }]) {
    await assert.rejects(fixture().verify({}, query, { ...settings, applied }), ControlError);
  }
  await assert.rejects(fixture().verify({}, { ...query, listPermissionRules: async () => ({
    state: { ...state, originalCwd: '/another-trial' },
  }) }), (error: unknown) => error instanceof ControlError && error.reason.code === 'mismatch' && error.reason.field === 'permissionRules');
  for (const partial of [{ originalCwd: '' }, { originalCwd: ' ' }, { withheld: true }, { errors: [{}] }, { rules: [null] }, { truncated: true }]) {
    await assert.rejects(fixture(['permissionRules']).verify({}, { listPermissionRules: async () => ({ state: { ...state, ...partial } }) }), ControlError);
  }
  await assert.rejects(fixture(['hooks']).verify({}, { getHooksListing: async () => ({ ...hooks, events: [{ name: 'Stop', hookCount: 1 }] }) }), ControlError);
});

test('parallel startup keeps revisions separate and checks source and effort drift before dispatch', async () => {
  const [left, right] = [fixture(), fixture()];
  await Promise.all([left.verify(), assert.rejects(right.verify({}, query, { sources: [{ source: 'projectSettings' }] }), ControlError)]);
  const signal = new AbortController().signal;
  await verifyClaudeCodeSettingsAtInput(left.control, settings, query, signal);
  for (const value of [{ sources: [] }, { ...settings, sources: [{ source: 'localSettings' }] }, { ...settings, applied: { effort: 'high' } }]) {
    await assert.rejects(verifyClaudeCodeSettingsAtInput(left.control, value, query, signal), ControlError);
  }
  assert.equal(right.control.observer.receipt().observations.some(event => event.kind === 'reported'), false);
});

test('an unanswered startup read cannot contribute evidence after the opening deadline', async () => {
  const pending = Promise.withResolvers<unknown>();
  const f = fixture(['permissionRules']);
  await assert.rejects(f.verify({}, { ...query, listPermissionRules: () => pending.promise }), ControlError);
  const previous = f.control.observer.receipt();
  pending.resolve({ state });
  await pending.promise;
  assert.deepEqual(f.control.observer.receipt(), previous);
});

// A startup init can precede the write, including while the caller is releasing a turn.
const init = { type: 'system', subtype: 'init', model: model.resolvedModel };
const result = { type: 'result', subtype: 'success', is_error: false, result: 'ok' };

const foreground = { type: 'system', subtype: 'task_started', task_id: 'agent-task',
  description: 'Inspect the workspace', is_backgrounded: false };
const topLevel = { ...foreground, spawn_depth: 1 };
const spawn = { ...topLevel, task_type: 'local_agent', tool_use_id: 'agent-tool' };

test('a foreground spawn before dispatch cannot contribute collaboration to a fresh turn', async t => {
  for (const { prior, beforeStart } of [
    { prior: { ...topLevel, task_type: 'local_agent' }, beforeStart: false },
    { prior: topLevel, beforeStart: true },
    { prior: spawn, beforeStart: false },
    { prior: { ...spawn, task_type: 'local_bash', spawn_depth: undefined }, beforeStart: true },
    { prior: { ...spawn, spawn_depth: undefined }, beforeStart: false },
  ]) {
    const f = sessionFixture(t);
    if (beforeStart) {
      f.feed(prior);
      await flush();
    }
    const drain = await f.start(() => beforeStart ? f.feed(init) : f.feed(init, prior));
    assert.deepEqual(f.writes, [], JSON.stringify(prior));
    assert.equal(await drain(), 'failed');
    assert.equal(f.runtime.graph.taskForToolUse(spawn.tool_use_id), undefined);
    const receipt = f.read();
    assert.equal(receipt.send, 'refused');
    assert.deepEqual(receipt.invalidation, controlReason('mismatch', 'observe'));
    assert.deepEqual(receipt.ids, {});
  }
});

test('independent or unconfirmed task starts preserve a fresh prompt and its own foreground spawn', async t => {
  const f = sessionFixture(t);
  const independent = [
    { parent_task_id: 'parent', spawn_depth: undefined }, { spawn_depth: 2 },
    { agent_id: 'child' }, { parent_tool_use_id: 'parent' }, { origin: { kind: 'task-notification' } },
    { ambient: true }, { skip_transcript: true }, { is_backgrounded: true },
  ];
  // Bash has no spawn depth. A missing parent alone cannot identify the main thread.
  const other = [
    ...independent.map((change, i) => ({ ...spawn, tool_use_id: 'other-tool-' + i, ...change })),
    ...independent.map(change => ({ ...topLevel, ...change })),
    { ...foreground, task_type: 'local_bash' }, { ...foreground, task_type: 'local_agent' },
    { ...topLevel, task_type: 'local_bash' },
    { ...topLevel, is_backgrounded: undefined }, { ...topLevel, parent_task_id: 'parent' },
  ];
  const drain = await f.start(() => f.feed(...other.map((frame, i) => ({ ...frame, task_id: 'other-task-' + i })),
    { type: 'system', subtype: 'task_notification', task_id: 'independent', status: 'completed' }));
  assert.equal(f.writes.length, 1);
  const id = f.writes[0]!.uuid;
  f.feed({ ...init, user_message_uuid: id }, spawn, { ...result, user_message_uuid: id });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.equal(f.runtime.graph.taskForToolUse(spawn.tool_use_id), spawn.task_id);
  assert.equal(f.read().invalidation, undefined);
});

test('an anonymous success keeps its incomplete evidence when a late correlated error arrives before draining', async t => {
  const f = sessionFixture(t, { flowLimits: { outputCapacity: 1 } });
  const drain = await f.start();
  f.feed(init, { type: 'system', subtype: 'informational', content: 'Buffered.' }, result,
    { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', user_message_uuid: f.writes[0]!.uuid });
  await flush();
  assert.equal(await f.runtime.whileReading(Promise.resolve(false), () => true), true);
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  const receipt = f.read();
  assert.equal(receipt.terminal, 'completed');
  assert.deepEqual(receipt.invalidation, controlReason('incomplete', 'observe'));
  assert.deepEqual(f.values('terminalSubtype'), []);
  assert.deepEqual(f.values('terminalReason'), []);
});

test('a later success cannot supply missing terminal details for an anonymous failure or sessionless result', async t => {
  for (const first of ['failure', 'sessionless', 'sessionless with echo']) {
    const f = sessionFixture(t);
    const drain = await f.start();
    const id = f.writes[0]!.uuid;
    const outcome = first === 'failure' ? 'failed' : 'completed';
    const original = first === 'failure' ? { type: 'result', subtype: 'error_during_execution', is_error: true }
      : { ...result, session_id: undefined, ...(first === 'sessionless with echo' && { user_message_uuid: id }) };
    f.feed(init, original, { ...result, user_message_uuids: [id], terminal_reason: 'completed', fast_mode_state: 'on' });
    await flush();
    assert.equal(await drain(), outcome);
    f.observer.settle(outcome);
    const receipt = f.read();
    assert.equal(receipt.terminal, outcome);
    assert.deepEqual(receipt.invalidation, controlReason('incomplete', 'observe'));
    assert.deepEqual(f.values('terminalSubtype'), []);
    assert.deepEqual(f.values('terminalReason'), []);
    assert.deepEqual(f.values('fastModeState'), []);
  }
});

test('a duplicate correlated result leaves the first result authoritative and marks ambiguity', async t => {
  const f = sessionFixture(t);
  const drain = await f.start();
  const user_message_uuid = f.writes[0]!.uuid;
  f.feed({ ...result, user_message_uuid, terminal_reason: 'completed' },
    { type: 'result', subtype: 'error_max_turns', is_error: true, terminal_reason: 'max_turns', user_message_uuid });
  await flush();
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.deepEqual(f.read().invalidation, controlReason('ambiguous', 'observe'));
  assert.deepEqual(f.values('terminalSubtype'), ['success']);
  assert.deepEqual(f.values('terminalReason'), ['completed']);
});

test('child and autonomous results after the primary result cannot make the outcome ambiguous', async t => {
  const f = sessionFixture(t);
  const drain = await f.start();
  const user_message_uuid = f.writes[0]!.uuid;
  const extra = { type: 'result', subtype: 'error_during_execution', is_error: true };
  f.feed({ ...result, user_message_uuid }, { ...extra, agent_id: 'child', user_message_uuid },
    { ...extra, origin: { kind: 'task-notification' } });
  await flush();
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.equal(f.read().invalidation, undefined);
  assert.deepEqual(f.values('terminalSubtype'), ['success']);
});

test('an init contradicting explicit effort vetoes the pending prompt despite the settings report', async t => {
  for (const effort of ['low', null, 'unrecognized']) {
    const f = sessionFixture(t);
    const drain = await f.start(() => f.feed({ ...init, effort }, init));
    assert.deepEqual(f.writes, []);
    assert.equal(await drain(), 'failed');
    const receipt = f.read();
    assert.equal(receipt.send, 'refused');
    assert.deepEqual(receipt.invalidation, controlReason('mismatch', 'observe', 'effort'));
    assert.deepEqual(receipt.ids, {});
    assert.deepEqual(f.values('effort'), ['high']);
  }
});

test('only an explicit effort is checked before input and later init reports describe the next message', async t => {
  for (const inheritEffort of [true, false]) {
    const f = sessionFixture(t, { inheritEffort });
    const drain = await f.start(() => f.feed(init, { ...init, effort: inheritEffort ? null : 'high' },
      { ...init, effort: 'low', agent_id: 'child' }, { ...init, effort: null, origin: { kind: 'task-notification' } }));
    assert.equal(f.writes.length, 1);
    const user_message_uuid = f.writes[0]!.uuid;
    f.feed({ ...init, effort: 'low', user_message_uuid }, { ...init, effort: null }, { ...result, user_message_uuid });
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    assert.deepEqual(f.values('nextMessageEffort'), ['low', null]);
    assert.equal(f.read().fields.find(field => field.field === 'effort')?.outcome, inheritEffort ? 'unavailable' : 'matched');
    assert.equal(f.read().invalidation, undefined);
  }
});

test('a startup init cannot qualify a later unmarked result as the approved turn', async t => {
  for (const activity of [
    [{ type: 'assistant', message: { role: 'assistant', model: model.resolvedModel, content: [] } }],
    [{ type: 'stream_event', event: { type: 'message_start', message: { model: model.resolvedModel } } }],
    [{ ...init, agent_id: 'child' }, { ...init, origin: { kind: 'auto-continuation' } }],
    [{ type: 'command_lifecycle', state: 'started', command_uuid: randomUUID() }],
    [],
  ]) {
    const f = sessionFixture(t);
    const drain = await f.start(() => f.feed(init));
    f.feed(...activity, result);
    await flush();
    assert.deepEqual(f.read().invalidation, controlReason('ambiguous', 'observe'));
    assert.equal(await drain(), 'failed');
    f.observer.settle('failed');
    assert.equal(f.read().terminal, 'failed');
    assert.deepEqual(f.values('terminalSubtype'), []);
    assert.deepEqual(f.values('activeModel', 'used'), []);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
  }
});

test('missing session details or empty prompt IDs cannot leave the controlled reader waiting for a second result', async t => {
  for (const reply of [{ ...result, session_id: undefined }, { ...result, user_message_uuids: [] },
    { ...result, user_message_uuid: null }, { type: 'result', subtype: 'error_during_execution', is_error: true }]) {
    const f = sessionFixture(t);
    const drain = await f.start();
    f.feed(reply);
    assert.equal(await drain(), 'failed');
    assert.deepEqual(f.read().invalidation, controlReason('ambiguous', 'observe'));
    assert.deepEqual(f.values('terminalSubtype'), []);
    assert.equal(f.writes.length, 1);
  }
});

test('a post-dispatch marker preserves ordered results and only prompt attribution qualifies evidence', async t => {
  for (const marker of ['init', 'lifecycle', 'echo']) {
    const f = sessionFixture(t);
    const drain = await f.start(() => f.feed(init));
    const id = f.writes[0]!.uuid;
    f.feed({ ...result, agent_id: 'child' }, { ...result, origin: { kind: 'task-notification' } });
    if (marker === 'init') f.feed(init);
    if (marker === 'lifecycle') f.feed({ type: 'command_lifecycle', command_uuid: id, state: 'started' });
    if (marker === 'echo') f.feed({ type: 'system', subtype: 'thinking_tokens', user_message_uuid: id });
    f.feed(result);
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    assert.deepEqual(f.values('terminalSubtype'), marker === 'init' ? [] : ['success']);
    assert.deepEqual(f.read().invalidation, marker === 'init' ? controlReason('incomplete', 'observe') : undefined);
  }
});

const otherModel = { role: 'assistant', model: 'claude-haiku-4-5', content: [] };
const refusal = { type: 'system', subtype: 'model_refusal_no_fallback',
  original_model: otherModel.model, request_id: null, content: 'Refusal without retry.' };

// Claude Code can name gateway and dated models outside the portable selector grammar.
for (const source of ['stream_event/message_start', 'system/model_refusal_no_fallback']) {
  for (const reported of ['anthropic/claude-opus-4-8', 'claude-sonnet-4-5@20250929']) {
    test(`a conflicting native model ID ${reported} in ${source} invalidates evidence without exposing the ID`, async t => {
      for (const missingSession of [false, true]) {
        const f = sessionFixture(t);
        const drain = await f.start();
        const id = f.writes[0]!.uuid;
        const frame = source === 'stream_event/message_start'
          ? { type: 'stream_event', user_message_uuid: id, parent_tool_use_id: null,
              event: { type: 'message_start', message: { ...otherModel, model: reported } } }
          : { ...refusal, original_model: reported, refused_user_message_uuid: id };
        f.feed(init, { ...frame, ...(missingSession && { session_id: undefined }) });
        await flush();
        const reason = controlReason(missingSession ? 'incomplete' : 'mismatch', 'observe', 'model');
        assert.deepEqual(f.read().invalidation, reason);
        f.feed(init, { ...result, user_message_uuid: id });
        assert.equal(await drain(), 'completed');
        f.observer.settle('completed');
        const receipt = f.read();
        assert.deepEqual(receipt.invalidation, reason);
        assert.equal(receipt.observations.some(fact => fact.kind === 'conflict' && fact.source === source
          && fact.field === 'model'), !missingSession);
        assert.ok(!receipt.observations.some(fact => fact.kind === 'used' || fact.kind === 'reroute' || fact.kind === 'retry'));
        assert.ok(!JSON.stringify(receipt).includes(reported));
        assert.deepEqual(f.values('terminalSubtype'), ['success']);
      }
    });
  }
}

test('a no-fallback refusal for the approved prompt disproves a matching model init', async t => {
  for (const initFirst of [true, false]) {
    const f = sessionFixture(t);
    const drain = await f.start();
    const id = f.writes[0]!.uuid;
    if (initFirst) f.feed(init);
    f.feed({ ...refusal, refused_user_message_uuid: id });
    await flush();
    const reason = controlReason('mismatch', 'observe', 'model');
    assert.deepEqual(f.read().invalidation, reason);
    f.feed(init, { ...result, user_message_uuid: id });
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    const receipt = f.read();
    assert.deepEqual(receipt.invalidation, reason);
    assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'mismatch');
    assert.ok(receipt.observations.some(fact => fact.kind === 'conflict' && fact.field === 'model'
      && fact.source === 'system/model_refusal_no_fallback'));
    assert.ok(!receipt.observations.some(fact => fact.kind === 'reroute' || fact.kind === 'retry' || fact.kind === 'used'));
    assert.deepEqual(f.values('terminalSubtype'), ['success']);
  }
});

test('a sessionless no-fallback refusal for the approved prompt leaves model evidence incomplete', async t => {
  const f = sessionFixture(t);
  const drain = await f.start();
  const id = f.writes[0]!.uuid;
  f.feed({ ...refusal, session_id: undefined, refused_user_message_uuid: id });
  await flush();
  assert.equal(f.read().ids.sessionId, undefined);
  f.feed({ ...result, user_message_uuid: id });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  const receipt = f.read();
  assert.deepEqual(receipt.invalidation, controlReason('incomplete', 'observe', 'model'));
  assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'unavailable');
  assert.ok(!receipt.observations.some(fact => fact.kind === 'reroute' || fact.kind === 'retry' || fact.kind === 'used'));
});

test('matching or unrelated no-fallback refusals cannot confirm a model, invalidate the prompt or imply retry', async t => {
  const f = sessionFixture(t);
  const drain = await f.start();
  const id = f.writes[0]!.uuid;
  const exact = { ...refusal, refused_user_message_uuid: id };
  f.feed(refusal, { ...refusal, refused_user_message_uuid: null }, { ...refusal, refused_user_message_uuid: randomUUID() },
    { ...exact, agent_id: 'child' }, { ...exact, parent_tool_use_id: 'parent' },
    { ...exact, origin: { kind: 'task-notification' } },
    { ...exact, original_model: model.value }, { ...exact, original_model: model.resolvedModel },
    { ...result, user_message_uuid: id });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  const receipt = f.read();
  assert.equal(receipt.invalidation, undefined);
  assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'unavailable');
  assert.deepEqual(f.values('activeModel'), []);
  assert.ok(!receipt.observations.some(fact => fact.kind === 'reroute' || fact.kind === 'retry' || fact.kind === 'used'));
});

const replyFrames = [
  { type: 'assistant', message: otherModel },
  { type: 'stream_event', event: { type: 'message_start', message: otherModel } },
];

for (const frame of replyFrames) {
  test(`a sessionless ${frame.type} contradicting the prompt model stays incomplete after a correlated result`, async t => {
    for (const bound of [false, true]) {
      const f = sessionFixture(t);
      const drain = await f.start();
      const id = f.writes[0]!.uuid;
      if (bound) f.feed(init);
      const identity = bound ? { user_message_uuids: [id] } : { user_message_uuid: id };
      f.feed({ ...frame, ...identity, session_id: undefined });
      await flush();
      const reason = controlReason('incomplete', 'observe', 'model');
      assert.deepEqual(f.read().invalidation, reason);
      assert.equal(f.read().ids.sessionId, bound ? f.nativeSessionId : undefined);
      f.feed({ ...result, user_message_uuid: id });
      assert.equal(await drain(), 'completed');
      f.observer.settle('completed');
      const receipt = f.read();
      assert.deepEqual(receipt.invalidation, reason);
      assert.equal(receipt.ids.sessionId, f.nativeSessionId);
      assert.deepEqual(f.values('terminalSubtype'), ['success']);
      assert.deepEqual(f.values('activeModel', 'used'), []);
      assert.ok(!JSON.stringify(receipt).includes(otherModel.model));
    }
  });
}

test('unrelated or synthetic sessionless replies cannot contradict the approved model', async t => {
  const f = sessionFixture(t);
  const drain = await f.start();
  const user_message_uuid = f.writes[0]!.uuid;
  for (const frame of replyFrames) {
    const reply = { ...frame, session_id: undefined };
    f.feed(reply, { ...reply, user_message_uuid, agent_id: 'child' },
      { ...reply, user_message_uuid, parent_tool_use_id: 'parent' },
      { ...reply, user_message_uuid, origin: { kind: 'task-notification' } });
  }
  const echo = { user_message_uuid, session_id: undefined };
  f.feed({ ...echo, type: 'assistant', message: { ...otherModel, model: '<synthetic>' } },
    { ...echo, type: 'assistant', message: { ...otherModel, model: model.resolvedModel } },
    { ...echo, type: 'stream_event', event: { type: 'message_delta', message: otherModel } });
  f.feed({ ...result, user_message_uuid });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.equal(f.read().invalidation, undefined);
  assert.deepEqual(f.values('activeModel', 'used'), []);
});

test('malformed session or prompt identity on a model report still follows the stricter mismatch guard', async t => {
  for (const session_id of [null, '', 42, undefined]) {
    const f = sessionFixture(t);
    const drain = await f.start();
    const user_message_uuid = f.writes[0]!.uuid;
    f.feed({ ...replyFrames[0], user_message_uuid, session_id, ...(session_id === undefined && { user_message_uuids: [] }) },
      { ...result, user_message_uuid });
    assert.equal(await drain(), 'completed');
    assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe'));
    assert.deepEqual(f.values('activeModel', 'used'), []);
  }
});
