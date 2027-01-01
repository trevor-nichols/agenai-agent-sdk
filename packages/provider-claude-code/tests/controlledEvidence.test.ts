// ------------------------------------------------------------------------------------------------
//                controlledEvidence.test.ts - Controlled prompts and the single Claude Code query reader
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import test from 'node:test';

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { ControlError, controlReason } from '@agen-ai/provider-kit';

import { fixture, model } from './support/controlledEvidence.js';

const init = { type: 'system', subtype: 'init', model: model.resolvedModel };
const fallback = { type: 'system', subtype: 'model_refusal_fallback', direction: 'retry',
  original_model: model.resolvedModel, fallback_model: 'claude-haiku-4-5' };
const result = { type: 'result', subtype: 'success', terminal_reason: 'completed', is_error: false, result: 'ok' };
const assistant = (model: string) => ({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model, content: [] } });
const partial = (model: string) => ({ type: 'stream_event', parent_tool_use_id: null,
  event: { type: 'message_start', message: assistant(model).message } });

test('one approved Plan prompt preserves exact immutable text, native identities and original primary evidence', async t => {
  const f = fixture(t, { plan: true });
  assert.throws(() => f.runtime.startTurn({ ...f.turn, interactionMode: 'default' }), ControlError);
  assert.throws(() => f.runtime.startTurn({ ...f.turn, composed: true }), ControlError);
  assert.equal(await f.runtime.selectMode('acceptEdits'), 'closed');
  assert.equal(await f.runtime.owned('model', async () => assert.fail()), 'closed');
  const drain = await f.start(() => { f.turn.parts[0]!.text = 'changed'; });
  assert.equal(f.writes.length, 1);
  const frame = f.writes[0]!;
  assert.deepEqual(frame, { type: 'user', uuid: frame.uuid, session_id: f.nativeSessionId,
    origin: { kind: 'human' }, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: 'Review.' }] } });
  assert.ok(Object.isFrozen(frame.message.content));
  assert.deepEqual(f.read().ids, { requestId: frame.uuid });
  assert.throws(() => f.runtime.startTurn(f.turn));
  assert.equal((await f.runtime.steer(f.turn.turnId, f.turn.parts)).status, 'rejected');
  f.feed({ ...init, permissionMode: 'plan', tools: ['Read', 'mcp__private', 'Read', 2], effort: null,
    mcp_servers: [{ name: 'private', status: 'connected' }, {}], fast_mode_state: 'cooldown' },
  { ...init, agent_id: 'child', model: 'other', permissionMode: 'default' },
  { ...init, tools: [], mcp_servers: [], effort: 'high' },
  { type: 'system', subtype: 'api_retry' },
  { type: 'assistant', parent_tool_use_id: null, message: { model: model.resolvedModel, role: 'assistant', content: [] } },
  { ...result, user_message_uuids: [frame.uuid], fast_mode_state: 'off' });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  const receipt = f.read();
  assert.equal(receipt.invalidation, undefined);
  assert.deepEqual(receipt.ids, { requestId: frame.uuid, sessionId: f.nativeSessionId });
  assert.deepEqual(f.values('activeModel'), [model.resolvedModel, model.resolvedModel]);
  assert.deepEqual(f.values('model'), ['sonnet', 'sonnet']);
  assert.deepEqual(f.values('nextMessageEffort'), [null, 'high']);
  assert.deepEqual(f.values('toolInventory'), [{ names: ['Read'], partial: true }, { names: [], partial: false }]);
  assert.deepEqual(f.values('mcpStatus'), [{ statuses: ['connected'], partial: true }, { statuses: [], partial: false }]);
  assert.deepEqual(f.values('fastModeState'), ['cooldown', 'off']);
  assert.deepEqual(f.values('terminalReason'), ['completed']);
  assert.deepEqual(f.values('terminalSubtype'), ['success']);
  assert.ok(receipt.observations.some(fact => fact.kind === 'child' && fact.id === 'child'));
  assert.ok(receipt.observations.some(fact => fact.kind === 'retry'));
  assert.ok(receipt.observations.some(fact => fact.kind === 'used' && fact.field === 'activeModel'));
  assert.doesNotMatch(JSON.stringify(receipt), /private|Review|changed|other/u);
});

test('an offered ExitPlanMode choice authorizes the new mode once without another configuration setter', async t => {
  const f = fixture(t, { plan: true });
  const drain = await f.start();
  f.feed({ ...init, permissionMode: 'plan', user_message_uuid: f.writes[0]!.uuid });
  await flush();
  let planning = true;
  const completed = drain(request => {
    assert.equal(request.requestKind, 'approval');
    if (planning) assert.equal(request.subject.kind, 'plan');
    const expected = planning ? 'yes-default-keep-context' : 'allow-once';
    const row = request.options.find(choice => choice.optionId === expected);
    assert.ok(row);
    return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: row.optionId };
  });
  const reply = await f.runtime.prompts.canUseTool('ExitPlanMode', { plan: 'Apply a change.' }, {
    signal: AbortSignal.timeout(2_000), toolUseID: 'plan', requestId: randomUUID(),
  });
  assert.ok(reply?.behavior === 'allow');
  assert.deepEqual(reply.updatedPermissions, [{ type: 'setMode', mode: 'default', destination: 'session' }]);
  planning = false;
  f.feed({ type: 'system', subtype: 'status', permissionMode: 'default' });
  await flush();
  const followup = await f.runtime.prompts.canUseTool('Read', { file_path: 'sample' }, {
    signal: AbortSignal.timeout(2_000), toolUseID: 'read', requestId: randomUUID(),
  });
  assert.equal(followup?.behavior, 'allow');
  f.feed(result);
  assert.equal(await completed, 'completed');
  f.observer.settle('completed');
  assert.deepEqual(f.values('terminalSubtype'), ['success']);
  assert.equal(f.read().invalidation, undefined);
  assert.deepEqual(f.values('currentMode'), ['default']);
  assert.deepEqual(f.values('permissionMode'), ['plan', 'plan']);
  assert.doesNotMatch(JSON.stringify(f.read()), /Apply a change/u);
});

for (const source of ['primary', 'primary error', 'child', 'autonomous', 'shared', 'foreign start', 'model mismatch', 'gateway mismatch'] as const) {
  test(`an unread ${source} frame gates grants on completion, ambiguity or contradiction`, { timeout: 5_000 }, async t => {
    const f = fixture(t, { flowLimits: { outputCapacity: 1 } });
    const execution = f.runtime.startTurn(f.turn);
    const reader = execution.outputs[Symbol.asyncIterator]();
    const first = await reader.next();
    assert.ok(!first.done && first.value.kind === 'event' && first.value.event.type === 'turn.started');
    const id = f.writes[0]!.uuid;
    const mismatch = source === 'model mismatch' ? assistant(fallback.fallback_model)
      : source === 'gateway mismatch' ? partial('anthropic/claude-opus-4-8') : undefined;
    if (!mismatch) f.feed({ ...init, user_message_uuid: id });
    const reply = f.runtime.prompts.canUseTool('Read', { file_path: 'sample' }, {
      signal: AbortSignal.timeout(3_000), toolUseID: 'read', requestId: randomUUID(),
      suggestions: [{ type: 'addRules', rules: [{ toolName: 'Read' }], behavior: 'allow', destination: 'userSettings' }],
    });
    const primary = source === 'primary' || source === 'primary error';
    const shared = source === 'shared';
    const foreign = source === 'foreign start';
    const notices: string[] = [];
    const outcomes: string[] = [];
    for (let next = await reader.next(); !next.done; next = await reader.next()) {
      if (next.value.kind !== 'event') continue;
      const { event } = next.value;
      if (event.type === 'runtime.warning' && event.payload.code === 'claude_code_informational') notices.push(event.payload.message);
      if (event.type === 'turn.completed') {
        outcomes.push(event.payload.outcome);
        if (shared) {
          assert.equal(event.payload.error?.code, 'claude_code_ambiguous_result');
          assert.equal(event.payload.error?.recovery.kind, 'none');
        }
      }
      if (event.type !== 'request.opened') continue;
      const request = event.payload.request;
      assert.equal(request.requestKind, 'approval');
      const choose = (option: string) => execution.resolveRequest({ resolution: {
        requestId: request.requestId, requestKind: 'approval', disposition: 'selected',
        optionId: request.options.find(row => row.optionId === option)!.optionId,
      } });
      const notice = { type: 'system', subtype: 'informational' };
      const end = source === 'primary error' ? { type: 'result', subtype: 'error_max_turns', is_error: true }
        : { ...result, user_message_uuids: [id] };
      f.feed({ ...notice, content: 'before' }, { ...notice, content: 'buffered' },
        foreign ? { type: 'command_lifecycle', state: 'started', command_uuid: randomUUID() }
          : mismatch ?? { ...end, ...(source === 'child' && { agent_id: 'child' }),
          ...(source === 'autonomous' && { origin: { kind: 'task-notification' }, user_message_uuids: [randomUUID()] }),
          ...(shared && { origin: { kind: 'auto-continuation' }, user_message_uuid: id }) });
      await flush();
      assert.equal(await f.runtime.whileReading(Promise.resolve(false), () => true), true);
      assert.deepEqual(f.values('terminalSubtype'), primary ? [end.subtype] : []);
      assert.equal(f.read().send, 'dispatched');
      assert.deepEqual(f.read().invalidation, mismatch ? controlReason('mismatch', 'observe', 'model')
        : shared ? controlReason('ambiguous', 'observe') : undefined);
      if (primary || shared || mismatch || foreign) {
        for (const option of ['allow-remember', 'allow-once']) {
          const blocked = await choose(option);
          assert.equal(blocked.status, 'rejected');
          assert.equal(blocked.requestState, 'pending');
        }
        assert.equal((await choose('deny')).status, 'delivered');
        assert.equal((await reply)?.behavior, 'deny');
        if (mismatch || foreign) f.feed({ ...result, user_message_uuid: id });
      } else {
        assert.equal((await choose('allow-once')).status, 'delivered');
        assert.equal((await reply)?.behavior, 'allow');
        f.feed(result);
      }
    }
    assert.deepEqual(notices, ['before', 'buffered']);
    assert.deepEqual(outcomes, [source === 'primary error' || shared ? 'failed' : 'completed']);
    assert.equal(f.writes.length, 1);
    assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
  });
}

test('a Fast opt-out rejects an early active init and invalidates later activation without losing the terminal', async t => {
  const active = { ...init, fast_mode_state: 'on' };
  const early = fixture(t, { fastMode: false });
  const refused = await early.start(() => early.feed(active));
  assert.deepEqual(early.writes, []);
  assert.equal(await refused(), 'failed');
  assert.equal(early.read().send, 'refused');
  assert.equal(early.read().invalidation?.field, 'fastMode');
  for (const source of ['system/init', 'result']) {
    const f = fixture(t, { fastMode: false });
    const drain = await f.start();
    f.feed({ ...init, user_message_uuid: f.writes[0]!.uuid, fast_mode_state: source === 'system/init' ? 'on' : 'off' },
      { ...result, fast_mode_state: source === 'result' ? 'on' : 'off' });
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    assert.equal(f.read().terminal, 'completed');
    assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe', 'fastMode'));
    assert.deepEqual(f.values('fastModeState'), source === 'system/init' ? ['on', 'off'] : ['off', 'on']);
  }
});

const hookFrames = (...events: string[]) => events.flatMap(hook_event => {
  const hook = { type: 'system', hook_id: randomUUID(), hook_event, hook_name: hook_event };
  const output = { ...hook, stdout: '', stderr: '', output: '' };
  return [{ ...hook, subtype: 'hook_started' }, { ...output, subtype: 'hook_progress' },
    { ...output, subtype: 'hook_response', outcome: 'success' }];
});
const promptHooks = () => hookFrames('UserPromptSubmit', 'UserPromptExpansion');

const priorFrames = (id: string) => [
  result, { ...result, user_message_uuids: [id] },
  { type: 'result', subtype: 'error_during_execution', is_error: true, session_id: undefined },
  ...promptHooks(), ...hookFrames('PreToolUse', 'PermissionRequest', 'PostToolBatch', 'MessageDisplay', 'PostCompact', 'Stop'),
  { type: 'command_lifecycle', command_uuid: id, state: 'started' },
  { type: 'assistant', message: { role: 'assistant', content: [] } },
  { type: 'stream_event', event: { type: 'message_start' } },
  { type: 'user', origin: { kind: 'human' } }, { type: 'user', isSynthetic: true, isReplay: true },
  { type: 'user', isSynthetic: true, tool_use_result: {} },
  { type: 'user', isSynthetic: true, message: { content: [{ type: 'tool_result', tool_use_id: id }] } },
  { type: 'system', subtype: 'thinking_tokens', user_message_uuid: id },
  { ...fallback, refused_user_message_uuid: id }, fallback, { ...fallback, scope: 'session', refused_user_message_uuid: null },
  { type: 'tool_progress', tool_use_id: id, parent_tool_use_id: null }, { type: 'tool_use_summary', preceding_tool_use_ids: [id] },
  ...['thinking_tokens', 'permission_denied', 'model_refusal_no_fallback', 'local_command_output', 'memory_recall',
    'compact_boundary'].map(subtype => ({ type: 'system', subtype })),
  { type: 'prompt_suggestion' }, { ...init, user_message_uuids: [id] },
];

for (const beforeStart of [false, true]) {
  test(`prior primary activity ${beforeStart ? 'before start' : 'during dispatch'} invalidates a fresh session`, async t => {
    const id = randomUUID();
    for (const frame of priorFrames(id)) {
      const f = fixture(t);
      if (beforeStart) {
        f.feed(frame);
        await flush();
        assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe'), JSON.stringify(frame));
      }
      const drain = await f.start(() => beforeStart ? f.feed(init) : f.feed(frame, init));
      assert.deepEqual(f.writes, [], JSON.stringify(frame));
      assert.equal(await drain(), 'failed');
      const receipt = f.read();
      assert.equal(receipt.send, 'refused');
      assert.deepEqual(receipt.refusal, controlReason('mismatch', 'send'));
      assert.deepEqual(receipt.invalidation, controlReason('mismatch', 'observe'));
      assert.deepEqual(receipt.ids, {});
      assert.ok(!JSON.stringify(receipt).includes(id));
      assert.deepEqual(f.values('terminalSubtype'), []);
      assert.equal(receipt.terminal, undefined);
      assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
    }
  });
}

test('startup snapshots, child and autonomous results leave the one fresh prompt available', async t => {
  const f = fixture(t);
  const other = { ...result, user_message_uuid: randomUUID() };
  const drain = await f.start(() => f.feed(init, { type: 'system', subtype: 'status', permissionMode: 'default' },
    { type: 'system', subtype: 'informational', content: 'Ready.' },
    ...hookFrames('SessionStart', 'Setup', 'InstructionsLoaded', 'Notification'),
    ...promptHooks().map(frame => ({ ...frame, agent_id: 'child' })),
    ...promptHooks().map(frame => ({ ...frame, origin: { kind: 'task-notification' } })),
    { ...fallback, scope: 'local', refused_user_message_uuid: randomUUID() }, { ...fallback, agent_id: 'child' },
    { ...fallback, origin: { kind: 'auto-continuation' } }, { type: 'tool_progress', parent_tool_use_id: 'parent' },
    { type: 'tool_use_summary', origin: { kind: 'task-notification' } },
    { type: 'user', isSynthetic: true, message: { role: 'user', content: 'Startup context.' } },
    { ...other, agent_id: 'child' }, { ...other, parent_tool_use_id: 'parent' }, { ...other, origin: { kind: 'task-notification' } }));
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.values('terminalSubtype'), []);
  f.feed(...promptHooks(), { ...fallback, scope: 'local', refused_user_message_uuid: randomUUID() }, { ...result, user_message_uuid: f.writes[0]!.uuid });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.equal(f.read().invalidation, undefined);
  assert.deepEqual(f.values('terminalSubtype'), ['success']);
});

test('unconfirmed session or anonymous prompt evidence cannot qualify native success', async t => {
  for (const scenario of ['no session', 'anonymous', 'sessionless echo', 'missing result session']) {
    const f = fixture(t);
    const drain = await f.start();
    const user_message_uuid = f.writes[0]!.uuid;
    if (scenario === 'no session') f.feed({ ...result, user_message_uuid, session_id: undefined });
    if (scenario === 'anonymous') f.feed(init, assistant(model.resolvedModel), result);
    if (scenario === 'sessionless echo') f.feed({ type: 'assistant', user_message_uuid, session_id: undefined,
      message: { model: model.resolvedModel, role: 'assistant', content: [] } }, result);
    if (scenario === 'missing result session') f.feed({ ...init, user_message_uuid }, { ...result, session_id: undefined });
    assert.equal(await drain(), 'completed', scenario);
    f.observer.settle('completed');
    const receipt = f.read();
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.ids.sessionId, scenario === 'no session' ? undefined : f.nativeSessionId);
    assert.deepEqual(receipt.invalidation, controlReason('incomplete', 'observe'));
    assert.deepEqual(f.values('activeModel', 'used'), []);
    assert.deepEqual(f.values('terminalSubtype'), []);
    assert.deepEqual(f.values('terminalReason'), []);
  }
});

test('contradictory Claude Code key sources or workspace facts invalidate even before a prompt', async t => {
  for (const route of ['harness-login', 'api-key'] as const) {
    const expected = route === 'api-key' ? 'ANTHROPIC_API_KEY' : 'none';
    const valid = { ...init, apiKeySource: expected, cwd: process.cwd(), claude_code_version: 'test' };
    for (const contradiction of [
      { apiKeySource: 'apiKeyHelper' }, { apiKeySource: route === 'api-key' ? 'none' : 'ANTHROPIC_API_KEY' },
      { apiKeySource: null }, { cwd: '/private/other' }, { claude_code_version: 'other' },
    ]) {
      const f = fixture(t, { route });
      const drain = await f.start(() => f.feed({ ...valid, ...contradiction }, valid));
      assert.equal(await drain(), 'failed');
      assert.deepEqual(f.writes, []);
      assert.equal(f.read().send, 'refused');
      assert.equal(f.read().refusal?.code, 'mismatch');
      assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe'));
      assert.doesNotMatch(JSON.stringify(f.read()), /apiKeyHelper|apiKeySource|ANTHROPIC_API_KEY|private|other/u);
    }
    const f = fixture(t, { route });
    const drain = await f.start(() => f.feed(init, valid));
    f.feed({ ...valid, user_message_uuid: f.writes[0]!.uuid }, result);
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    assert.equal(f.read().invalidation, undefined);
    f.feed({ ...valid, apiKeySource: 'apiKeyHelper' }, valid);
    await flush();
    assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe'));
    assert.doesNotMatch(JSON.stringify(f.read()), /apiKeyHelper|apiKeySource|ANTHROPIC_API_KEY/u);
  }
});

test('foreign prompts and child results cannot settle this prompt or confirm its model', async t => {
  const f = fixture(t);
  const drain = await f.start();
  const id = f.writes[0]!.uuid;
  f.feed({ ...init, session_id: 'different' }, { ...init, user_message_uuid: id, user_message_uuids: ['wrong'] },
    { ...result, agent_id: 'child', user_message_uuid: id }, { ...result, origin: { kind: 'task-notification' } },
    { ...result, parent_tool_use_id: 'parent', user_message_uuids: [id, 'other'] },
    { ...result, user_message_uuid: 'other', user_message_uuids: ['another', 'other'] });
  await flush();
  assert.deepEqual(f.values('model'), []);
  assert.deepEqual(f.values('terminalReason'), []);
  assert.equal(f.read().invalidation?.code, 'mismatch');
  f.feed({ ...result, user_message_uuid: id });
  assert.equal(await drain(), 'completed');
  assert.deepEqual(f.values('terminalReason'), ['completed']);
});

for (const origin of ['batch', 'scheduled', 'continuation', 'contradictory', 'singular'] as const) {
  test(`one ${origin} result consumes the approved prompt without proving its outcome`, async t => {
    const f = fixture(t);
    const drain = await f.start();
    const id = f.writes[0]!.uuid;
    const other = randomUUID();
    const claims = {
      batch: { user_message_uuids: [id, other], user_message_uuid: other },
      scheduled: { origin: { kind: 'task-notification' }, user_message_uuids: [other, id], user_message_uuid: id },
      continuation: { origin: { kind: 'auto-continuation' }, user_message_uuid: id },
      contradictory: { user_message_uuids: [id], user_message_uuid: other },
      singular: { user_message_uuids: [other], user_message_uuid: id },
    };
    f.feed({ ...result, ...claims[origin] });
    await flush();
    assert.deepEqual(f.read().invalidation, controlReason('ambiguous', 'observe'));
    assert.equal(await drain(), 'failed');
    assert.deepEqual(await Promise.race([f.consumption(), flush()]), { kind: 'answered', value: undefined });
    f.observer.settle('failed');
    const receipt = f.read();
    assert.equal(receipt.terminal, 'failed');
    assert.deepEqual(f.values('terminalSubtype'), []);
    assert.deepEqual(f.values('terminalReason'), []);
    f.feed({ ...result, user_message_uuid: id });
    await flush();
    assert.deepEqual(f.read(), receipt);
    assert.ok(!JSON.stringify(receipt).includes(other));
    assert.throws(() => f.runtime.startTurn(f.turn));
    assert.equal(f.writes.length, 1);
    assert.deepEqual(await f.runtime.close(), { cleanup: 'completed' });
  });
}

for (const source of ['assistant', 'stream_event/message_start']) {
  test(`a contradictory primary ${source} before the prompt echo survives a matching init`, async t => {
    const f = fixture(t);
    const drain = await f.start(() => f.feed(init));
    const frame = source === 'assistant' ? assistant : partial;
    f.feed(frame(fallback.fallback_model));
    await flush();
    assert.deepEqual(f.read().invalidation, controlReason('mismatch', 'observe', 'model'));
    assert.ok(f.read().observations.some(fact => fact.kind === 'conflict' && fact.source === source && fact.field === 'model'));
    assert.deepEqual(f.values('activeModel', 'used'), []);
    f.feed(init, { ...result, user_message_uuid: f.writes[0]!.uuid });
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    const receipt = f.read();
    assert.equal(receipt.fields.find(row => row.field === 'model')?.outcome, 'mismatch');
    assert.deepEqual(f.values('activeModel'), [model.resolvedModel]);
    assert.deepEqual(f.values('activeModel', 'used'), source === 'assistant' ? [fallback.fallback_model] : []);
    assert.deepEqual(f.values('terminalSubtype'), ['success']);
  });
}

test('only complete primary model evidence can become use after a prompt echo', async t => {
  const f = fixture(t);
  const drain = await f.start(() => f.feed(init));
  const other = assistant(fallback.fallback_model);
  f.feed({ ...other, parent_tool_use_id: 'parent' }, { ...other, agent_id: 'child' },
    { ...other, origin: { kind: 'auto-continuation' } }, { ...partial(fallback.fallback_model), agent_id: 'child' },
    partial(model.resolvedModel), assistant('<synthetic>'),
    ...Array.from({ length: AGENT_PROTOCOL_COLLECTION_MAX_LENGTH + 1 }, () => assistant(model.resolvedModel)));
  await flush();
  assert.deepEqual(f.values('activeModel', 'used'), []);
  f.feed({ ...result, user_message_uuid: f.writes[0]!.uuid });
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  assert.deepEqual(f.values('activeModel', 'used'), [model.resolvedModel]);
  assert.equal(f.read().overflow, false);
  assert.equal(f.read().invalidation, undefined);
  assert.equal(f.read().fields.find(row => row.field === 'model')?.outcome, 'unavailable');
});

test('a session fallback can precede the first prompt echo after a startup init', async t => {
  for (const target of ['match', 'null', 'absent', 'foreign', 'sessionless']) {
    const f = fixture(t);
    const drain = await f.start(() => f.feed(init));
    const user_message_uuid = f.writes[0]!.uuid;
    const frame = { ...fallback, scope: 'session', refused_user_message_uuid: user_message_uuid };
    if (target === 'match') f.feed(frame, { type: 'system', subtype: 'api_retry' });
    if (target === 'null') f.feed({ ...frame, refused_user_message_uuid: null });
    if (target === 'absent') f.feed(fallback);
    if (target === 'foreign') f.feed({ ...frame, refused_user_message_uuid: randomUUID() });
    if (target === 'sessionless') f.feed({ ...frame, session_id: undefined });
    f.feed({ ...result, user_message_uuid });
    assert.equal(await drain(), 'completed');
    f.observer.settle('completed');
    const receipt = f.read();
    const reason = target === 'foreign' ? 'ambiguous' : target === 'sessionless' ? 'incomplete' : 'mismatch';
    assert.deepEqual(receipt.invalidation, controlReason(reason, 'observe', 'model'));
    assert.equal(receipt.observations.some(fact => fact.kind === 'reroute' && fact.to === fallback.fallback_model), reason === 'mismatch');
    assert.equal(receipt.observations.some(fact => fact.kind === 'retry'), target === 'match');
    assert.deepEqual(f.values('terminalSubtype'), ['success']);
  }
});

test('reroutes, retries and late mode or model contradictions remain distinct from the approved selector', async t => {
  const f = fixture(t);
  const drain = await f.start();
  f.feed(init, { ...fallback, scope: 'local' }, { ...fallback, refused_user_message_uuid: f.writes[0]!.uuid },
  { type: 'assistant', message: { model: 'claude-haiku-4-5', role: 'assistant', content: [] } }, init, result);
  assert.equal(await drain(), 'completed');
  f.observer.settle('completed');
  const before = f.read();
  assert.equal(before.observations.filter(fact => fact.kind === 'reroute' && fact.to === 'claude-haiku-4-5').length, 1);
  assert.ok(before.observations.some(fact => fact.kind === 'conflict' && fact.source === 'system/model_refusal_fallback'));
  assert.equal(before.fields.find(entry => entry.field === 'model')?.outcome, 'mismatch');
  assert.deepEqual(f.values('toolInventory'), []);
  assert.deepEqual(f.values('nextMessageEffort'), []);
  f.feed({ type: 'system', subtype: 'status', permissionMode: 'acceptEdits' },
    { ...init, permissionMode: 'default', model: '/private/id', tools: 'unknown', mcp_servers: null });
  await flush();
  const after = f.read();
  assert.equal(before.fields.find(entry => entry.field === 'permissionMode')?.outcome, 'matched');
  assert.equal(after.fields.find(entry => entry.field === 'permissionMode')?.outcome, 'mismatch');
  assert.ok(after.observations.some(fact => fact.kind === 'conflict' && fact.field === 'model' && fact.timing === 'after_terminal'));
  assert.deepEqual(f.values('toolInventory'), [{ names: [], partial: true }]);
  assert.deepEqual(f.values('mcpStatus'), [{ statuses: [], partial: true }]);
  assert.doesNotMatch(JSON.stringify(after), /private/u);
});

test('a queued mode change, incomplete startup or expired authority refuses before any queue write', async t => {
  for (const reason of ['mismatch', 'incomplete', 'expired']) {
    const f = fixture(t, { missing: reason === 'incomplete', onReserve() {
      if (reason === 'expired') throw new ControlError('expired', 'send');
    } });
    const drain = await f.start(() => {
      if (reason === 'mismatch') f.feed({ type: 'system', subtype: 'status', permissionMode: 'acceptEdits' },
        { type: 'system', subtype: 'status', permissionMode: 'default' });
    });
    assert.equal(await drain(), 'failed');
    assert.deepEqual(f.writes, []);
    assert.equal(f.read().send, 'refused');
    assert.equal(f.read().refusal?.code, reason);
  }
});

test('immediate cancellation owns a concurrent prompt verification failure and sends nothing', async t => {
  const controller = new AbortController();
  let rejected = false;
  const f = fixture(t, {
    async beforePrompt(signal) {
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      rejected = true;
      throw new ControlError('incomplete', 'send');
    },
  });
  const reader = f.runtime.startTurn({ ...f.turn, signal: controller.signal }).outputs[Symbol.asyncIterator]();
  const pending = reader.next();
  controller.abort();
  await assert.rejects(pending, error => error === controller.signal.reason);
  await flush(); // Node's test runner fails on an unhandled rejection from the independently started read.
  assert.equal(rejected, true);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.read().ids, {});
});

test('a failed queue handoff after reservation is uncertain and cannot replay', async t => {
  const f = fixture(t, { pushFails: true });
  const drain = await f.start();
  assert.equal(await drain(), 'failed');
  assert.equal(f.writes.length, 1);
  assert.equal(f.read().send, 'uncertain');
  assert.deepEqual(f.read().ids, {});
  assert.throws(() => f.runtime.startTurn(f.turn));
});
