// ------------------------------------------------------------------------------------------------
//                controlledReplay.test.ts - Claude Code menu eligibility and portable primary-session evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';
import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import {
  parseClaudeCodeControlReceipt, type ClaudeCodeControlField, type ClaudeCodeControlSelection,
} from '../src/index.js';
import { claudeCodeControlSchema } from '../src/controlReceipt.js';
import { claudeCodeOpeningSelections } from '../src/node/configuration.js';
import { readClaudeCodeControlMenu } from '../src/node/controls/catalog.js';
import { prepareClaudeCodeControls } from '../src/node/controls/prepare.js';
import { fixture, model } from './support/controlledEvidence.js';

const selector = { value: 'sonnet', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet',
  supportsEffort: true, supportedEffortLevels: ['low', 'high'], supportsAdaptiveThinking: true,
  supportsThinkingOff: false, supportsAutoMode: true, supportsFastMode: true };
const plain = { value: 'claude-haiku-4-5', displayName: 'Haiku', supportsFastMode: false };
const sourcePolicy = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const;
const modes = ['manual', 'acceptEdits', 'dontAsk', 'plan', 'auto'];
const menu = readClaudeCodeControlMenu([selector, plain], modes, sourcePolicy);
const basic = { model: selector.value, ...sourcePolicy };
const selection = {
  ...basic, effort: 'high', permissionMode: 'default', tools: 'preset', disallowedTools: ['WebFetch', 'WebSearch', 'Agent(fork)', 'mcp__*'],
  allowedTools: ['Read'], persistSession: false, autoMemoryEnabled: false, compaction: 'manual', fastMode: false,
  thinking: { type: 'adaptive', display: 'omitted' }, executionLimits: { maxBudgetUsd: 1.5, maxTurns: 3, taskBudget: { total: 4096 } },
} as const satisfies ClaudeCodeControlSelection;

function prepare(choice: unknown, requireBeforeInput: ClaudeCodeControlField[] = []) {
  return prepareClaudeCodeControls({
    menu, selection: choice as ClaudeCodeControlSelection, sessionId: parseAgentSessionId('host'), requireBeforeInput,
  });
}

test('one detached catalog keeps exact levels, source policy, unresolved defaults and capability omissions distinct', () => {
  const original = structuredClone(selector);
  const current = readClaudeCodeControlMenu([
    { ...selector, value: 'default' }, original, plain, { value: 'opus', displayName: 'Opus' },
  ], modes, sourcePolicy);
  original.supportedEffortLevels.reverse();
  assert.ok(Object.isFrozen(current.models[0]?.supportedEffortLevels));
  assert.deepEqual(current.models, [selector, plain]);
  assert.deepEqual(current.exclusions, [
    { field: 'model', model: 'default', reason: 'unsupported' },
    { field: 'effort', model: plain.value, reason: 'unknown' },
    { field: 'model', model: 'opus', reason: 'ambiguous' },
  ]);
  assert.ok(Object.isFrozen(current.sourcePolicy?.settingSources));
  assert.deepEqual(current.permissionModes, modes);
});

test('duplicate, contradictory, malformed and truncated native rows never become an approved menu', () => {
  for (const rows of [null, [], [selector, selector], Array(101).fill(plain),
    [selector, { ...plain, resolvedModel: selector.resolvedModel }],
    [{ ...selector, supportsEffort: false }], [{ ...selector, supportsAutoMode: null }],
    [{ ...selector, supportedEffortLevels: ['low', 'low'] }], [{ ...selector, supportedEffortLevels: ['other'] }],
    [{ ...selector, displayName: '/private/label' }], [{ ...selector, resolvedModel: '/private/model' }],
  ]) assert.throws(() => readClaudeCodeControlMenu(rows, modes), ControlError);
  assert.throws(() => readClaudeCodeControlMenu([plain], ['manual', 'default']), ControlError);
  assert.throws(() => readClaudeCodeControlMenu([plain], modes, JSON.parse('{"settingSources":["user"]}')), ControlError);
  let accessed = false;
  const unreadable = { ...sourcePolicy, get strictMcpConfig(): true { accessed = true; return true; } };
  assert.throws(() => readClaudeCodeControlMenu([plain], modes, unreadable), ControlError);
  assert.equal(accessed, false);
});

test('host and direct launch use the same native pair and project only explicitly selected fields', () => {
  const approved = prepare(selection, ['effort', 'permissionMode', 'hooks', 'permissionRules', 'autoCompactEnabled']);
  assert.deepEqual(approved.fields, selection);
  assert.deepEqual(claudeCodeOpeningSelections(approved.sessionConfiguration), {
    model: 'sonnet', effort: 'high', permissionMode: 'manual',
  });
  assert.deepEqual(claudeCodeOpeningSelections(prepare(basic).sessionConfiguration), { model: 'sonnet' });
  assert.equal(prepare({ ...basic, permissionMode: 'plan' }).interactionMode, 'plan');
  assert.equal(prepare({ ...basic, permissionMode: 'auto' }).interactionMode, 'default');
  assert.deepEqual(prepare({ ...basic, tools: [], allowedTools: [], disallowedTools: [] }).fields.tools, []);
  assert.deepEqual(prepare({ ...basic, model: plain.value }).fields, { ...basic, model: plain.value });
  for (const field of ['model', 'activeModel', 'toolInventory', 'fastMode', 'nextMessageEffort', 'mcpStatus'] as const) {
    assert.throws(() => prepare(selection, [field]), ControlError);
  }
});

test('reject unsupported combinations and unreviewed launch material before opening', () => {
  for (const choice of [
    { model: 'sonnet' }, ...[
      { model: 'default' }, { model: 'claude-default' }, { model: selector.resolvedModel },
      { model: plain.value, effort: 'high' }, { effort: 'medium' }, { effort: null }, { permissionMode: 'manual' },
      { model: plain.value, permissionMode: 'auto' }, { model: plain.value, fastMode: true },
      { permissionMode: 'plan', tools: [] }, { permissionMode: 'plan', disallowedTools: ['ExitPlanMode'] },
      { tools: ['custom-tool'] }, { tools: ['Read'], allowedTools: ['Bash'] }, { allowedTools: ['Bash(/private)'] },
      { disallowedTools: ['Read', 'Read'] }, { disallowedTools: ['Read'], allowedTools: ['Read'] },
      { thinking: { type: 'enabled', budgetTokens: 2048 } }, { thinking: { type: 'disabled', display: 'omitted' } },
      { executionLimits: { maxBudgetUsd: 0 } }, { executionLimits: { taskBudget: { total: -1 } } },
      { executionLimits: { maxTurns: 1.5 } }, { executionLimits: { arbitrary: true } },
      { settingSources: ['user'] }, { strictMcpConfig: false }, { mcpServers: {} }, { env: {} }, { hooks: { count: 0 } },
    ].map(value => ({ ...basic, ...value })),
  ]) assert.throws(() => prepare(choice), ControlError);
});

test('an explicit thinking budget requires a non-adaptive model and survives portable replay', () => {
  const menu = readClaudeCodeControlMenu([{ ...plain, supportsAdaptiveThinking: false, supportsThinkingOff: true }], modes, sourcePolicy);
  const selection = { ...basic, model: plain.value, thinking: { type: 'enabled', budgetTokens: 2048, display: 'summarized' } } as const;
  const input = { menu, selection, sessionId: parseAgentSessionId('host'), requireBeforeInput: [] };
  const prepared = prepareClaudeCodeControls(input);
  assert.deepEqual(prepared.fields.thinking, selection.thinking);
  const recorder = createControlReceipt(claudeCodeControlSchema, { ...proposal, selection: prepared.fields });
  assert.deepEqual(parseClaudeCodeControlReceipt(recorder.receipt()), recorder.receipt());
  assert(prepareClaudeCodeControls({ ...input, selection: { ...selection, thinking: { type: 'disabled' } } }));
  for (const budgetTokens of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => prepareClaudeCodeControls({ ...input, selection: { ...selection, thinking: { type: 'enabled', budgetTokens } } }));
  }
});

const proposal = { selection, proposalRevision: 'revision', launchId: 'launch',
  runtime: { route: 'harness-login', version: '0.3.358', executableVersion: '2.1.358' } };
const requestId = 'ac917451-d521-46ce-a638-fa45b31421fd';
const sessionId = 'a1d227be-5a30-42e3-a5f4-f947c3d42ff7';

function sent(schema = claudeCodeControlSchema) {
  const recorder = createControlReceipt(schema, proposal);
  for (const name of Object.keys(selection) as (keyof typeof selection)[]) recorder.sent(name, 'queryOptions.' + name, selection[name]);
  return recorder;
}

function ready(schema = claudeCodeControlSchema, effort: string | null = 'high') {
  const recorder = sent(schema);
  recorder.reported('permissionMode', 'initialize', 'default');
  recorder.reported('effort', 'settings', effort);
  recorder.reported('hooks', 'getHooksListing', { count: 0 });
  recorder.reported('permissionRules', 'listPermissionRules', { count: 1 });
  recorder.reported('autoCompactEnabled', 'context', false);
  recorder.reported('fastModeState', 'initialize', 'off');
  return recorder;
}

test('primary replay separates delivery, active alias resolution, approvals, late conflicts, result and cleanup', () => {
  const recorder = ready();
  assert.equal(recorder.receipt().fields.find(row => row.field === 'model')?.outcome, 'unavailable');
  recorder.dispatch();
  recorder.bind({ requestId });
  recorder.bind({ sessionId });
  recorder.reported('activeModel', 'system/init', selector.resolvedModel);
  recorder.reported('model', 'system/init', selection.model);
  recorder.reported('nextMessageEffort', 'system/init', null);
  recorder.reported('toolInventory', 'system/init', { names: ['Read'], partial: true });
  recorder.reported('mcpStatus', 'system/init', { statuses: ['connected', 'connected'], partial: true });
  recorder.used('activeModel', 'assistant', selector.resolvedModel);
  recorder.child('child');
  recorder.retry();
  recorder.reported('terminalSubtype', 'result', 'success');
  recorder.reported('terminalReason', 'result', 'conversation_ended');
  recorder.settle('failed');
  recorder.conflict('model', 'system/init');
  recorder.invalidate(controlReason('mismatch', 'observe', 'model'));
  recorder.cleanup('owed');
  recorder.cleanup('confirmed');
  const receipt = parseClaudeCodeControlReceipt(JSON.parse(JSON.stringify(recorder.receipt())));
  assert.deepEqual(receipt, recorder.receipt());
  assert.deepEqual(receipt.ids, { sessionId, requestId });
  assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'mismatch');
  assert.equal(receipt.terminal, 'failed');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.ok(Object.isFrozen(receipt.observations));
  assert.throws(() => parseClaudeCodeControlReceipt({ ...receipt, version: 2 }), TypeError);
  assert.throws(() => parseClaudeCodeControlReceipt({ ...receipt, ids: { sessionId } }), TypeError);
});

for (const boundary of ['autonomous', 'scheduled', 'child', 'foreign session', 'new assistant']) {
  test(`pending assistant model evidence respects a separate result — ${boundary}`, async t => {
    const run = fixture(t);
    const drain = await run.start();
    const id = run.writes[0]!.uuid;
    const assistant = { type: 'assistant', parent_tool_use_id: null,
      message: { model: model.resolvedModel, role: 'assistant', content: [] } };
    const result = { type: 'result', subtype: 'success', terminal_reason: 'completed', is_error: false, result: 'ok' };
    run.feed(assistant, {
      ...result, origin: { kind: boundary === 'scheduled' ? 'task-notification' : 'auto-continuation' },
      ...(boundary === 'child' && { agent_id: 'child' }),
      ...(boundary === 'foreign session' && { session_id: 'other-session' }),
    });
    if (boundary === 'new assistant') run.feed(assistant);
    if (boundary === 'scheduled') run.feed({ type: 'command_lifecycle', state: 'started', command_uuid: id });
    run.feed({ ...result, user_message_uuid: id });
    assert.equal(await drain(), 'completed');
    run.observer.settle('completed');
    const cleared = boundary === 'autonomous' || boundary === 'scheduled';
    assert.deepEqual(run.values('activeModel', 'used'), cleared ? [] : [model.resolvedModel]);
    assert.deepEqual(run.values('terminalSubtype'), ['success']);
    assert.equal(run.read().invalidation, undefined);
  });
}

test('a controlled tool result can advance the history anchor of its own turn', async t => {
  const run = fixture(t);
  const drain = await run.start();
  const user_message_uuid = run.writes[0]!.uuid;
  const uuid = randomUUID();
  run.feed({ type: 'assistant', user_message_uuid, message: { id: 'msg', model: model.resolvedModel, role: 'assistant',
    content: [{ type: 'tool_use', name: 'Read', id: 'toolu_read', input: { file_path: 'sample' } }] } },
    { type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content: 'ok' }] } },
    { type: 'result', subtype: 'success', is_error: false, user_message_uuid, result: 'ok' });
  assert.equal(await drain(), 'completed');
  assert.equal(run.runtime.anchorFor(run.turn.turnId), `claude-fork-v2:${run.nativeSessionId}:${uuid}`);
});

for (const boundary of ['init', 'approved start', 'unrelated result', 'matching result', 'queued', 'child']) {
  test(`foreign command lifecycle and an anonymous result — ${boundary}`, async t => {
    const run = fixture(t);
    const drain = await run.start();
    const id = run.writes[0]!.uuid;
    const other = randomUUID();
    const lifecycle = { type: 'command_lifecycle', state: 'started', command_uuid: other };
    const result = { type: 'result', subtype: 'success', terminal_reason: 'completed', is_error: false, result: 'ok' };
    run.feed({ type: 'system', subtype: 'init' });
    if (boundary !== 'init') run.feed({ ...lifecycle, command_uuid: id });
    run.feed({ ...lifecycle, ...(boundary === 'queued' && { state: 'queued' }), ...(boundary === 'child' && { agent_id: 'child' }) });
    if (boundary.endsWith('result')) run.feed({ ...result, user_message_uuid: boundary === 'matching result' ? other : randomUUID() });
    run.feed(result);
    const ambiguous = ['init', 'approved start', 'unrelated result'].includes(boundary);
    assert.equal(await drain(), ambiguous ? 'failed' : 'completed');
    assert.deepEqual(run.values('terminalSubtype'), ambiguous ? [] : ['success']);
    if (ambiguous) assert.equal(run.read().invalidation?.code, boundary === 'unrelated result' ? 'mismatch' : 'ambiguous');
  });
}

test('a foreign command start blocks unassigned tool callbacks until settlement', async t => {
  const run = fixture(t);
  const drain = await run.start();
  run.feed({ type: 'command_lifecycle', state: 'started', command_uuid: randomUUID() });
  await flush();
  const reply = run.runtime.prompts.canUseTool('Read', { file_path: 'sample' }, {
    signal: AbortSignal.timeout(2_000), toolUseID: 'foreign', requestId: randomUUID(),
  });
  assert.equal((await Promise.race([reply, flush(null)]))?.behavior, 'deny');
  run.feed({ type: 'result', user_message_uuid: run.writes[0]!.uuid, subtype: 'success', is_error: false, result: 'ok' });
  assert.equal(await drain(), 'completed');
});

for (const buffered of [true, false]) {
  test(`a matching init cannot supply a missing model after the ${buffered ? 'buffered' : 'settled'} result`, async t => {
    const run = fixture(t);
    const drain = await run.start();
    const init = { type: 'system', subtype: 'init' };
    run.feed(init, { type: 'result', subtype: 'success', terminal_reason: 'completed',
      user_message_uuid: run.writes[0]!.uuid, is_error: false, result: 'ok' });
    async function settle() {
      assert.equal(await drain(), 'completed');
      run.observer.settle('completed');
    }
    if (!buffered) await settle();
    run.feed({ ...init, model: model.resolvedModel });
    await flush();
    assert.deepEqual(run.values('terminalSubtype'), ['success']);
    assert.equal(run.read().fields.find(field => field.field === 'model')?.outcome, 'unavailable');
    assert.deepEqual(run.values('activeModel'), []);
    assert.equal(run.read().invalidation, undefined);
    run.feed({ ...init, model: plain.value });
    await flush();
    if (buffered) await settle();
    assert.deepEqual(run.read().invalidation, controlReason('mismatch', 'observe', 'model'));
    assert.equal(run.read().terminal, 'completed');
  });
}

test('portable replay rejects model confirmation and use after a result or settlement', () => {
  const { provider, fields } = claudeCodeControlSchema;
  for (const ended of ['result', 'settle']) {
    for (const source of ['assistant', 'system/init']) {
      const recorder = ready({ provider, fields });
      recorder.dispatch();
      recorder.bind({ requestId });
      recorder.bind({ sessionId });
      if (ended === 'result') recorder.reported('terminalSubtype', 'result', 'success');
      else recorder.settle('failed');
      if (source === 'assistant') recorder.used('activeModel', source, selector.resolvedModel);
      else {
        recorder.reported('activeModel', source, selector.resolvedModel);
        recorder.reported('model', source, selection.model);
      }
      assert.throws(() => parseClaudeCodeControlReceipt(recorder.receipt()), TypeError, ended + ' ' + source);
    }
  }
});

test('null effort is reported separately from absence and cannot confirm an explicit choice', () => {
  const recorder = ready(claudeCodeControlSchema, null);
  assert.throws(() => recorder.dispatch(), ControlError);
  recorder.refuse(controlReason('mismatch', 'open', 'effort'));
  recorder.cleanup('confirmed');
  const receipt = parseClaudeCodeControlReceipt(recorder.receipt());
  assert.equal(receipt.send, 'refused');
  assert.equal(receipt.fields.find(entry => entry.field === 'effort')?.outcome, 'mismatch');
});

test('startup requires complete delivery, a single read per field and the selected permission mode before dispatch', () => {
  const { provider, fields } = claudeCodeControlSchema;
  const loose = { provider, fields };
  const early = createControlReceipt(loose, proposal);
  early.reported('permissionMode', 'initialize', 'default');
  const repeated = ready(loose);
  repeated.reported('effort', 'settings', 'high');
  const missing = sent(loose);
  missing.dispatch();
  missing.bind({ requestId });
  const contradicted = sent(loose);
  contradicted.reported('permissionMode', 'initialize', 'default');
  contradicted.reported('autoCompactEnabled', 'context', true);
  contradicted.dispatch();
  contradicted.bind({ requestId });
  for (const observer of [early, repeated, missing, contradicted]) {
    assert.throws(() => parseClaudeCodeControlReceipt(observer.receipt()), TypeError);
  }
});

test('a Fast opt-out cannot dispatch after an active initialize report or hide later activation', () => {
  const { provider, fields } = claudeCodeControlSchema;
  for (const source of ['initialize', 'system/init', 'result']) {
    const recorder = sent({ provider, fields });
    recorder.reported('permissionMode', 'initialize', 'default');
    if (source === 'initialize') recorder.reported('fastModeState', source, 'on');
    recorder.dispatch();
    recorder.bind({ requestId });
    recorder.bind({ sessionId });
    if (source === 'system/init') recorder.reported('fastModeState', source, 'on');
    recorder.reported('terminalSubtype', 'result', 'success');
    if (source === 'result') recorder.reported('fastModeState', source, 'on');
    recorder.settle('completed');
    recorder.cleanup('confirmed');
    assert.throws(() => parseClaudeCodeControlReceipt(recorder.receipt()), TypeError, source);
  }
});

test('public replay rejects the dispatch draft until the queue push binds the prompt ID', () => {
  const recorder = ready();
  recorder.dispatch();
  const draft = JSON.parse(JSON.stringify(recorder.receipt()));
  assert.throws(() => parseClaudeCodeControlReceipt(draft), TypeError);
  recorder.bind({ requestId });
  assert.deepEqual(parseClaudeCodeControlReceipt(recorder.receipt()).ids, { requestId });
});

test('only a failed queue push can leave a dispatch without a prompt ID', () => {
  const recorder = ready();
  recorder.dispatch();
  recorder.uncertain();
  assert.deepEqual(parseClaudeCodeControlReceipt(recorder.receipt()), recorder.receipt());
  recorder.settle('failed');
  recorder.cleanup('confirmed');
  assert.deepEqual(parseClaudeCodeControlReceipt(recorder.receipt()).ids, {});
  const { provider, fields } = claudeCodeControlSchema;
  for (const scenario of ['cancel', 'cleanup', 'retry', 'delayed', 'bad-id']) {
    const observer = ready({ provider, fields });
    observer.dispatch();
    if (scenario === 'cancel') observer.cancel();
    if (scenario === 'cleanup') observer.cleanup('confirmed');
    if (scenario === 'retry') observer.retry();
    if (scenario === 'delayed') { observer.uncertain(); observer.bind({ requestId }); }
    if (scenario === 'bad-id') observer.bind({ requestId: 'invalid' });
    assert.throws(() => parseClaudeCodeControlReceipt(observer.receipt()), TypeError, scenario);
  }
});

test('confirmed cleanup permits delayed settlement and invalidation without introducing new native claims', () => {
  const recorder = ready();
  recorder.dispatch();
  recorder.bind({ requestId });
  recorder.bind({ sessionId });
  recorder.cleanup('confirmed');
  recorder.uncertain();
  recorder.settle('failed');
  recorder.invalidate(controlReason('incomplete', 'observe'));
  assert.deepEqual(parseClaudeCodeControlReceipt(recorder.receipt()), recorder.receipt());
  const { provider, fields } = claudeCodeControlSchema;
  const late = ready({ provider, fields });
  late.dispatch();
  late.bind({ requestId });
  late.bind({ sessionId });
  late.cleanup('confirmed');
  late.reported('toolInventory', 'system/init', { names: ['Read'], partial: false });
  assert.throws(() => parseClaudeCodeControlReceipt(late.receipt()), TypeError);
});

test('clean completion requires a confirmed native session and a successful primary result', () => {
  const { provider, fields } = claudeCodeControlSchema;
  for (const scenario of ['no-session', 'no-result', 'too-late', 'wrong-phase', 'failed-subtype']) {
    const recorder = ready({ provider, fields });
    recorder.dispatch();
    recorder.bind({ requestId });
    if (scenario !== 'no-session') recorder.bind({ sessionId });
    if (scenario === 'wrong-phase') recorder.invalidate(controlReason('incomplete', 'send'));
    if (scenario === 'failed-subtype') {
      recorder.reported('terminalSubtype', 'result', 'error_during_execution');
      recorder.reported('terminalSubtype', 'result', 'success');
      recorder.invalidate(controlReason('ambiguous', 'observe'));
    }
    recorder.settle('completed');
    if (scenario === 'too-late') recorder.invalidate(controlReason('incomplete', 'observe'));
    recorder.cleanup('confirmed');
    assert.throws(() => parseClaudeCodeControlReceipt(recorder.receipt()), TypeError, scenario);
  }
  for (const reason of ['conversation_ended', 'five_hour_line_reached', 'aborted_tools', 'max_turns']) {
    const recorder = ready({ provider, fields });
    recorder.dispatch();
    recorder.bind({ requestId });
    recorder.bind({ sessionId });
    recorder.reported('terminalSubtype', 'result', 'success');
    recorder.reported('terminalReason', 'result', reason);
    recorder.settle('completed');
    assert.throws(() => parseClaudeCodeControlReceipt(recorder.receipt()), TypeError);
  }
});

test('a withheld primary result detail requires invalidation and cannot hide an explicit failure', () => {
  const { provider, fields } = claudeCodeControlSchema;
  for (const field of ['terminalSubtype', 'terminalReason'] as const) {
    for (const scenario of ['masked', 'missing', 'wrong-phase', 'too-late', 'failed']) {
      const recorder = ready({ provider, fields });
      recorder.dispatch();
      recorder.bind({ requestId });
      recorder.bind({ sessionId });
      if (field === 'terminalSubtype') recorder.conflict(field, 'result');
      else recorder.reported('terminalSubtype', 'result', scenario === 'failed' ? 'error_during_execution' : 'success');
      if (field === 'terminalReason') recorder.conflict(field, 'result');
      else if (scenario === 'failed') recorder.reported('terminalReason', 'result', 'max_turns');
      const invalidation = controlReason('mismatch', 'observe', field);
      if (scenario === 'masked' || scenario === 'failed') recorder.invalidate(invalidation);
      if (scenario === 'wrong-phase') recorder.invalidate(controlReason('incomplete', 'send'));
      recorder.settle('completed');
      if (scenario === 'too-late') recorder.invalidate(invalidation);
      if (scenario === 'masked') {
        const replay = parseClaudeCodeControlReceipt(recorder.receipt());
        assert.equal(replay.terminal, 'completed');
        assert.deepEqual(replay.invalidation, invalidation);
      } else assert.throws(() => parseClaudeCodeControlReceipt(recorder.receipt()), TypeError, `${field} ${scenario}`);
    }
  }
});

test('a withheld result preserves completion only with a prior observation invalidation or detail overflow', () => {
  for (const scenario of ['no-session', 'no-result', 'overflow', 'clean']) {
    const recorder = ready();
    recorder.dispatch();
    recorder.bind({ requestId });
    if (scenario !== 'no-session') recorder.bind({ sessionId });
    if (scenario === 'overflow') {
      for (let n = 0; n < AGENT_PROTOCOL_COLLECTION_MAX_LENGTH; n++) recorder.retry();
      recorder.reported('terminalSubtype', 'result', 'success');
    } else if (scenario === 'clean') recorder.reported('terminalSubtype', 'result', 'success');
    else recorder.invalidate(controlReason('incomplete', 'observe'));
    recorder.settle('completed');
    recorder.cleanup('confirmed');
    const receipt = parseClaudeCodeControlReceipt(recorder.receipt());
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.overflow, scenario === 'overflow');
    assert.equal(receipt.observations.some(fact => fact.kind === 'reported' && fact.field === 'terminalSubtype'),
      scenario === 'clean');
    assert.equal(receipt.invalidation?.code, scenario === 'no-session' || scenario === 'no-result' ? 'incomplete' : undefined);
  }
});

test('offline replay refuses impossible chronology even when the shared state machine accepts it', () => {
  const { provider, fields } = claudeCodeControlSchema;
  for (const scenario of ['early', 'foreign', 'mixed', 'no-session', 'late-startup', 'refusal', 'extension',
    'wrong-source', 'unobserved-model', 'partial', 'fallback', 'no-fallback', 'terminal-without-result']) {
    const recorder = ready({ provider, fields });
    if (scenario === 'early') recorder.bind({ sessionId });
    else if (scenario === 'refusal') {
      recorder.refuse(controlReason('denied', 'send'));
      recorder.reported('permissionMode', 'initialize', 'default');
    } else {
      recorder.dispatch();
      recorder.bind({ requestId });
      if (scenario === 'foreign') recorder.bind({ runId: 'foreign' });
      else if (scenario === 'mixed') recorder.bind({ sessionId: requestId });
      else if (scenario === 'no-session') recorder.reported('model', 'system/init', 'sonnet');
      else {
        recorder.bind({ sessionId });
        if (scenario === 'late-startup') recorder.reported('effort', 'settings', 'high');
        if (scenario === 'wrong-source') recorder.reported('model', 'assistant', 'sonnet');
        if (scenario === 'partial' || scenario === 'no-fallback') {
          recorder.reported('activeModel', 'system/init', selector.resolvedModel);
          recorder.reported('model', scenario === 'partial' ? 'stream_event/message_start' : 'system/model_refusal_no_fallback', 'sonnet');
        }
        if (scenario === 'unobserved-model') recorder.reported('model', 'system/init', 'sonnet');
        if (scenario === 'fallback') recorder.reported('model', 'system/model_refusal_fallback', 'sonnet');
        if (scenario === 'terminal-without-result') recorder.reported('terminalReason', 'result', 'completed');
        if (scenario === 'extension') {
          assert.throws(() => recorder.reported('toolInventory', 'system/init', { names: ['private'], partial: false }));
          continue;
        }
      }
    }
    assert.throws(() => parseClaudeCodeControlReceipt(recorder.receipt()), TypeError, scenario);
  }
});
