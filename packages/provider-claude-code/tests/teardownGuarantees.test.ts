// ------------------------------------------------------------------------------------------------
//                teardownGuarantees.test.ts - Native values the protocol cannot carry never stall a turn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';
import type { ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';
import { fixture as controlled, model } from './support/controlledEvidence.js';

const KEY = 'sk-ant-api03-FAKE-teardown-key-0000';

/** plan-mode reports two models; the first model key is renamed by `rename`. */
const renamedModel = (rename: (name: string) => string) => editedRecording('plan-mode', (events) => {
  const result = events.find((event) => event.message?.type === 'result')!.message;
  const [name, value] = Object.entries(result.modelUsage)[0]!;
  delete result.modelUsage[name];
  result.modelUsage[rename(name)] = value;
});

const answer = (request: AgentRequest) => request.requestKind !== 'approval' ? undefined
  : approve(request.subject.kind === 'plan' ? request.options[0]!.optionId : 'allow-once')(request);

async function oneTurn(t: Parameters<typeof openTestInstance>[0], fixture: ClaudeCodeSdkFixture, options: Partial<ClaudeCodeProviderOptions> = {}) {
  const { instance, directory } = await openTestInstance(t, [fixture], options);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Go.', answer);
  await session.close({ reason: 'shutdown' });
  return turn.events;
}

const outcome = (events: readonly AgentEvent[]) => (events.at(-1)!.payload as { outcome: string }).outcome;
const usageRows = (events: readonly AgentEvent[]) => events.filter((event) => event.type === 'usage.observed')
  .map((event) => (event.payload as { measurement?: { attribution?: { rows?: { model: { modelId: string } }[] } } }).measurement?.attribution?.rows)
  .find((rows) => rows !== undefined)?.map((row) => row.model.modelId);

async function readControlledUsage(reader: AsyncIterator<AgentProviderOutput>) {
  const usage = [];
  const deltas = [];
  const warnings = [];
  const terminals = [];
  for (let next = await reader.next(); !next.done; next = await reader.next()) {
    if (next.value.kind !== 'event') continue;
    const { event } = next.value;
    if (event.type === 'content.delta') deltas.push(event.payload.delta);
    if (event.type === 'usage.observed') usage.push(event.payload);
    if (event.type === 'runtime.warning') warnings.push(event.payload.code);
    if (event.type === 'turn.completed') terminals.push({ ...event.payload, historyAnchor: event.providerRefs?.historyAnchor });
  }
  assert.equal(terminals.length, 1);
  return { usage, warnings, deltas, terminal: terminals[0]! };
}

for (const scenario of ['before dispatch', 'during turn', 'malformed usage', 'other prompt', 'other batch']) {
  test(`independent Claude results account only for their own query — ${scenario}`, async t => {
    const run = controlled(t);
    const independent = {
      type: 'result', subtype: 'error_during_execution', is_error: true, origin: { kind: 'task-notification' },
      modelUsage: { [scenario === 'malformed usage' ? ' invalid ' : 'claude-test']: { outputTokens: 5 } },
      usage: { output_tokens: 5 },
    };
    if (scenario === 'before dispatch') run.feed(independent);
    const reader = run.runtime.startTurn(run.turn).outputs[Symbol.asyncIterator]();
    assert.equal((await reader.next()).done, false);
    assert.equal(run.writes.length, 1);
    const foreign = scenario === 'other prompt' || scenario === 'other batch';
    if (foreign) {
      const ids = scenario === 'other prompt' ? { user_message_uuid: 'other' } : { user_message_uuids: ['first', 'other'] };
      const { origin: _origin, ...unlabeled } = independent;
      run.feed({ ...unlabeled, ...ids }, { ...unlabeled, ...ids, session_id: undefined });
      assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');
    } else if (scenario !== 'before dispatch') run.feed({ ...independent, user_message_uuids: ['independent'] });
    run.feed({ ...independent, session_id: 'other' }, { ...independent, session_id: undefined },
      { ...independent, agent_id: 'child' }, { ...independent, parent_tool_use_id: 'parent' },
      { type: 'result', subtype: 'success', is_error: false, result: 'ok', terminal_reason: 'completed',
        user_message_uuid: run.writes[0]!.uuid, modelUsage: { 'claude-test': { outputTokens: 12 } }, usage: { output_tokens: 7 } });
    const { usage, warnings, terminal } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, 'completed');
    assert.deepEqual(run.values('terminalSubtype'), ['success']);
    assert.equal(run.read().invalidation?.code, foreign ? 'mismatch' : undefined);
    const detail = usage.pop();
    assert.equal(detail?.scope.kind, 'turn');
    assert.equal(detail.measurement.kind, 'delta');
    assert.deepEqual(detail.measurement.counters.outputTokens, { kind: 'exact', value: 7 });
    const malformed = scenario === 'malformed usage';
    assert.equal(warnings.includes('claude_code_usage_not_reported'), malformed);
    assert.equal(usage.length, malformed ? 1 : 2);
    for (const [index, query] of usage.entries()) {
      assert.equal(query.scope.kind, 'materialization');
      assert.equal(query.measurement.kind, 'snapshot');
      assert.deepEqual(query.measurement.coverage, { kind: 'partial', reasons: ['native_result_incomplete'] });
      assert.deepEqual(query.measurement.counters.outputTokens, {
        kind: 'at_least', value: !malformed && index === 0 ? 5 : 12, reasons: ['native_result_incomplete'],
      });
    }
  });
}

async function controlledReader(t: Parameters<typeof controlled>[0]) {
  const run = controlled(t);
  const reader = run.runtime.startTurn(run.turn).outputs[Symbol.asyncIterator]();
  assert.equal((await reader.next()).done, false);
  assert.equal(run.writes.length, 1);
  const id = run.writes[0]!.uuid;
  assert.ok(id);
  return {
    run, reader, id,
    lifecycle: { type: 'command_lifecycle', state: 'started', command_uuid: id },
    echo: { type: 'system', subtype: 'thinking_tokens', user_message_uuid: id },
  };
}

const success = { type: 'result', subtype: 'success', is_error: false, terminal_reason: 'completed', result: 'ok' };
const init = { type: 'system', subtype: 'init', model: model.resolvedModel };
const assistantError = { type: 'assistant', parent_tool_use_id: null, error: 'authentication_failed',
  message: { role: 'assistant', model: '<synthetic>', content: [] } };

const mixedMessage = { id: 'mixed', role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'mixed reply' }] };
for (const [type, reply] of [
  ['assistant', { type: 'assistant', parent_tool_use_id: null, message: mixedMessage }],
  ['stream_event', { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start', message: mixedMessage } }],
  ['thinking_tokens', { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 5, estimated_tokens_delta: 5 }],
] as const) {
  for (const autonomous of [false, true]) {
    test(`mixed prompt delivery on ${type} acknowledges consumption only — ${autonomous ? 'task notification' : 'primary'}`, async t => {
      const { run, reader, id } = await controlledReader(t);
      const other = randomUUID();
      run.feed({ ...reply, user_message_uuids: [id, other], user_message_uuid: other,
        ...(autonomous && { origin: { kind: 'task-notification' } }) });
      // A process can exit before its result. The reply itself must settle the pending write.
      assert.deepEqual(await Promise.race([run.consumption(), flush('pending')]), { kind: 'answered', value: undefined });
      assert.deepEqual(run.read().ids, { requestId: id });
      if (!autonomous) assert.equal(run.read().invalidation?.code, 'mismatch');
      assert.deepEqual(run.values('activeModel', 'used'), []);
      assert.deepEqual(run.values('activeModel'), []);
      assert.ok(!run.read().observations.some(fact => fact.kind === 'conflict' && fact.field === 'model'));
      assert.equal(run.read().terminal, undefined);
      run.feed(success);
      const { terminal, deltas } = await readControlledUsage(reader);
      assert.equal(terminal.outcome, 'failed');
      assert.equal(terminal.error?.code, 'claude_code_ambiguous_result');
      assert.deepEqual(deltas, []);
      assert.deepEqual(run.values('terminalSubtype'), []);
      assert.equal(run.runtime.anchorFor(run.turn.turnId), undefined);
    });
  }

  test(`mixed prompt delivery on ${type} excludes children, other sessions and other prompts`, async t => {
    const { run, reader, id } = await controlledReader(t);
    const other = randomUUID();
    const mixed = { ...reply, user_message_uuids: [id, other], user_message_uuid: other };
    run.feed({ ...mixed, agent_id: 'child' }, { ...mixed, parent_tool_use_id: 'parent' },
      { ...mixed, session_id: randomUUID() }, { ...mixed, session_id: undefined },
      { ...mixed, user_message_uuids: [randomUUID(), other] });
    assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');
    run.feed({ ...success, user_message_uuid: id });
    assert.equal((await readControlledUsage(reader)).terminal.outcome, 'completed');
    assert.deepEqual(await run.consumption(), { kind: 'answered', value: undefined });
  });
}

for (const source of ['assistant', 'stream_event', 'system/init', 'system/status', 'task notification', 'interrupted turn']) {
  for (const result of ['anonymous', 'approved UUID', 'last UUID', 'mixed']) {
    if (source === 'interrupted turn' && result === 'last UUID') continue;
    test(`mixed prompt delivery withholds unstamped ${source} continuations — ${result} result`, async t => {
      const { run, reader, id } = await controlledReader(t);
      const other = randomUUID();
      const batch = { user_message_uuids: [id, other], user_message_uuid: other };
      const message = { id: 'msg_merged', type: 'message', role: 'assistant', model: model.resolvedModel };
      const assistant = { type: 'assistant', parent_tool_use_id: null };
      const stream = { type: 'stream_event', parent_tool_use_id: null, api_message_id: message.id };
      const origin = source === 'task notification' ? { origin: { kind: 'task-notification' } } : {};
      const stamp = source === 'interrupted turn' ? { user_message_uuid: id, resume_reason: 'worker_restart' } : batch;
      if (source === 'system/init') run.feed({ ...init, user_message_uuids: batch.user_message_uuids });
      else if (source === 'system/status') run.feed(init, { type: 'system', subtype: 'status', status: 'requesting', user_message_uuids: batch.user_message_uuids });
      else run.feed(init, source === 'stream_event'
        ? { ...stream, ...batch, event: { type: 'message_start', message: { ...message, content: [] } } }
        : { ...assistant, ...stamp, ...origin, message: { ...message, content: [{ type: 'thinking', thinking: 'shared thought' }] } });
      const delivery = await Promise.race([run.consumption(), flush('pending')]);
      // Only the first reply has prompt IDs. The remaining blocks still belong to the same merged message.
      if (source === 'stream_event') {
        run.feed(
          { ...stream, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
          { ...stream, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'shared text' } } },
          { ...stream, event: { type: 'content_block_stop', index: 0 } },
          { ...stream, event: { type: 'message_stop' } },
        );
      } else {
        run.feed({ ...assistant, message: { ...message, content: [{ type: 'text', text: 'shared text' }] } });
      }
      run.feed({ ...success, ...origin, ...(result === 'mixed' && batch), ...(result === 'approved UUID' && { user_message_uuid: id }),
        ...(result === 'last UUID' && { user_message_uuid: other }),
        modelUsage: { [model.resolvedModel]: { inputTokens: 33, outputTokens: 12 } }, usage: { input_tokens: 4, output_tokens: 7 } });
      // A later result keeps a dropped terminal from hanging this test. Its totals must never settle the merged reply.
      if (result === 'last UUID') run.feed({ ...success, user_message_uuid: id,
        modelUsage: { [model.resolvedModel]: { inputTokens: 55, outputTokens: 29 } }, usage: { input_tokens: 22, output_tokens: 17 } });
      const { terminal, deltas, usage } = await readControlledUsage(reader);
      assert.equal(terminal.outcome, 'failed');
      assert.equal(terminal.error?.code, 'claude_code_ambiguous_result');
      assert.deepEqual(delivery, { kind: 'answered', value: undefined });
      assert.deepEqual(deltas, []);
      assert.deepEqual(run.values('activeModel', 'used'), []);
      assert.deepEqual(run.values('terminalSubtype'), []);
      assert.equal(run.runtime.anchorFor(run.turn.turnId), undefined);
      assert.deepEqual(usage.map(row => [row.scope.kind, row.measurement.kind]), [['materialization', 'snapshot'], ['turn', 'unavailable']]);
      assert.equal(usage[0]!.measurement.kind, 'snapshot');
      assert.deepEqual(usage[0]!.measurement.counters.outputTokens, { kind: 'exact', value: 12 });
    });
  }
}

for (const source of ['assistant', 'stream_event', 'stream without API ID', 'assistant without session ID', 'interleaved assistant error', 'tool result']) {
  test(`foreign reply keeps unstamped ${source} blocks off the approved turn`, async t => {
    const { run, reader, id } = await controlledReader(t);
    const other = randomUUID();
    const foreign = { user_message_uuid: other, user_message_uuids: [other] };
    const message = { id: 'msg_foreign', type: 'message', role: 'assistant', model: 'claude-haiku-4-5' };
    const assistant = { type: 'assistant', parent_tool_use_id: null };
    const streaming = source.startsWith('stream');
    const stream = { type: 'stream_event', parent_tool_use_id: null,
      ...(source !== 'stream without API ID' && { api_message_id: message.id }) };
    const approved = { ...assistant, uuid: randomUUID(), user_message_uuid: id,
      message: { ...message, id: 'msg_approved', model: model.resolvedModel, content: [{ type: 'text', text: 'approved text' }] } };
    const tool = source === 'tool result';
    if (tool) run.feed(init, approved, { type: 'command_lifecycle', state: 'started', command_uuid: other },
      { ...assistant, ...foreign, message: { ...message, content: [{ type: 'tool_use', id: 'toolu_foreign', name: 'Read', input: { file_path: 'sample' } }] } });
    else run.feed(init, streaming
      ? { ...stream, ...foreign, event: { type: 'message_start', message: { ...message, content: [] } } }
      : { ...assistant, ...foreign, message: { ...message, content: [{ type: 'thinking', thinking: 'foreign thought' }] } });
    if (!tool) assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');

    // A different prompt can begin while the original message still has a block to deliver.
    const interleaved = source === 'interleaved assistant error';
    if (interleaved) run.feed(approved);
    if (tool) {
      run.feed({ type: 'user', uuid: randomUUID(), parent_tool_use_id: null, message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_foreign', content: 'foreign result' }] } });
    } else if (streaming) {
      run.feed(
        { ...stream, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { ...stream, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'foreign text' } } },
        { ...stream, event: { type: 'content_block_stop', index: 0 } },
        { ...stream, event: { type: 'message_stop' } },
      );
    } else {
      run.feed({ ...assistant, ...(source === 'assistant without session ID' && { session_id: undefined }),
        ...(interleaved && { error: 'authentication_failed' }),
        message: { ...message, content: [{ type: 'text', text: 'foreign text' }] } });
    }
    run.feed({ ...success, user_message_uuid: other });
    if (!interleaved && !tool) run.feed(approved);
    run.feed({ ...success, user_message_uuid: id });
    const { terminal, deltas } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, 'completed');
    assert.deepEqual(deltas, ['approved text']);
    assert.deepEqual(run.values('activeModel', 'used'), [model.resolvedModel]);
    assert.ok(!run.read().observations.some(fact => fact.kind === 'conflict' && fact.field === 'model'));
    assert.deepEqual(run.values('terminalSubtype'), ['success']);
    assert.equal(terminal.historyAnchor, `claude-fork-v2:${run.nativeSessionId}:${approved.uuid}`);
    assert.equal(run.runtime.anchorFor(run.turn.turnId), terminal.historyAnchor);
    assert.deepEqual(await run.consumption(), { kind: 'answered', value: undefined });
  });
}

for (const source of ['assistant', 'stream_event']) {
  const stream = source === 'stream_event';
  const reply = (name: string, modelId: string, promptId: string) => {
    const message = { id: 'msg_' + name, type: 'message', role: 'assistant', model: modelId };
    const stamp = { type: source, parent_tool_use_id: null, user_message_uuid: promptId };
    const frame = { type: source, parent_tool_use_id: null, api_message_id: message.id };
    return {
      start: stream
        ? { ...frame, ...stamp, event: { type: 'message_start', message: { ...message, content: [] } } }
        : { ...stamp, message: { ...message, content: [{ type: 'thinking', thinking: name + ' thought' }] } },
      blocks: stream ? [
        { ...frame, event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
        { ...frame, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: name + ' text' } } },
        { ...frame, event: { type: 'content_block_stop', index: 0 } },
        { ...frame, event: { type: 'message_stop' } },
      ] : [{ type: source, parent_tool_use_id: null, message: { ...message, content: [{ type: 'text', text: name + ' text' }] } }],
    };
  };

  test(`interleaved replies preserve the approved ${source} continuation by message ID`, async t => {
    const { run, reader, id } = await controlledReader(t);
    const other = randomUUID();
    const approved = reply('approved', model.resolvedModel, id);
    const foreign = reply('foreign', 'claude-haiku-4-5', other);
    run.feed(init, approved.start, foreign.start, ...approved.blocks, ...foreign.blocks,
      { type: 'result', user_message_uuid: other, subtype: 'error_during_execution', is_error: true },
      { ...success, user_message_uuid: id });
    const { terminal, deltas } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, 'completed');
    assert.deepEqual(deltas, stream ? ['approved text'] : ['approved thought', 'approved text']);
    assert.deepEqual(run.values('terminalSubtype'), ['success']);
    assert.ok(!run.read().observations.some(fact => fact.kind === 'conflict' && fact.field === 'model'));
  });

  test(`a sessionless foreign ${source} stamp still excludes its unstamped blocks and anonymous result`, async t => {
    const { run, reader } = await controlledReader(t);
    const foreign = reply('foreign', 'claude-haiku-4-5', randomUUID());
    run.feed(init, { ...foreign.start, session_id: undefined }, ...foreign.blocks, success);
    const { terminal, deltas } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, 'failed');
    assert.equal(terminal.error?.code, 'claude_code_ambiguous_result');
    assert.deepEqual(deltas, []);
    assert.deepEqual(run.values('terminalSubtype'), []);
    assert.deepEqual(run.values('activeModel', 'used'), []);
    assert.ok(!run.read().observations.some(fact => fact.kind === 'conflict' && fact.field === 'model'));
    assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');
  });

  test(`an anonymous result after a foreign ${source} cannot settle the approved prompt from init alone`, async t => {
    const { run, reader } = await controlledReader(t);
    const foreign = reply('foreign', 'claude-haiku-4-5', randomUUID());
    run.feed(init, foreign.start, { ...success,
      modelUsage: { 'claude-haiku-4-5': { inputTokens: 21, outputTokens: 8 } }, usage: { input_tokens: 5, output_tokens: 2 } });
    const { terminal, deltas, usage } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, 'failed');
    assert.equal(terminal.error?.code, 'claude_code_ambiguous_result');
    assert.deepEqual(deltas, []);
    assert.deepEqual(run.values('terminalSubtype'), []);
    assert.deepEqual(run.values('activeModel', 'used'), []);
    assert.equal(run.runtime.anchorFor(run.turn.turnId), undefined);
    assert.deepEqual(usage.map(row => [row.scope.kind, row.measurement.kind]), [['materialization', 'snapshot'], ['turn', 'unavailable']]);
    assert.equal(usage[0]!.measurement.kind, 'snapshot');
    assert.deepEqual(usage[0]!.measurement.counters.outputTokens, { kind: 'exact', value: 8 });
    assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');
  });
}

for (const settled of [true, false]) {
  test(`an anonymous result after an approved echo needs the foreign prompt settled — ${settled ? 'matched' : 'unrelated'} result`, async t => {
    const { run, reader, echo } = await controlledReader(t);
    const other = randomUUID();
    run.feed(init, { type: 'assistant', parent_tool_use_id: null, message: mixedMessage, user_message_uuid: other },
      echo, { ...success, user_message_uuid: settled ? other : randomUUID() }, success);
    const { terminal, deltas } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, settled ? 'completed' : 'failed');
    assert.equal(terminal.error?.code, settled ? undefined : 'claude_code_ambiguous_result');
    assert.deepEqual(deltas, []);
  });
}

test('foreign reply cannot open tool grants for the approved turn', async t => {
  const { run, reader, id } = await controlledReader(t);
  const other = randomUUID();
  run.feed({ type: 'assistant', parent_tool_use_id: null, message: mixedMessage, user_message_uuid: other });
  assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');
  const reply = run.runtime.prompts.canUseTool('Read', { file_path: 'sample' }, {
    signal: AbortSignal.timeout(2_000), toolUseID: 'foreign', requestId: randomUUID(),
  });
  assert.equal((await Promise.race([reply, flush(null)]))?.behavior, 'deny');
  run.feed({ ...success, user_message_uuid: other }, { ...success, user_message_uuid: id });
  assert.equal((await readControlledUsage(reader)).terminal.outcome, 'completed');
});

test('mixed prompt delivery closes tool grants and survives unrelated results', async t => {
  const { run, reader, id } = await controlledReader(t);
  const other = randomUUID();
  run.feed({ type: 'assistant', message: mixedMessage, user_message_uuids: [id, other], user_message_uuid: other });
  assert.deepEqual(await Promise.race([run.consumption(), flush('pending')]), { kind: 'answered', value: undefined });
  const reply = run.runtime.prompts.canUseTool('Read', { file_path: 'sample' }, {
    signal: AbortSignal.timeout(2_000), toolUseID: 'merged', requestId: randomUUID(),
  });
  assert.equal((await Promise.race([reply, flush(null)]))?.behavior, 'deny');
  run.feed({ ...success, agent_id: 'child' }, { ...success, user_message_uuid: randomUUID() },
    { type: 'assistant', message: mixedMessage }, { ...success, user_message_uuid: id });
  const { terminal, deltas, usage } = await readControlledUsage(reader);
  assert.deepEqual(deltas, []);
  assert.equal(terminal.error?.code, 'claude_code_ambiguous_result');
  assert.deepEqual(usage.map(row => row.scope.kind), ['materialization', 'materialization', 'turn']);
});

test('mixed prompt delivery cannot be established by a ping or a missing stream event', async t => {
  const { run, reader, id } = await controlledReader(t);
  const other = randomUUID();
  const frame = { type: 'stream_event', parent_tool_use_id: null, user_message_uuids: [id, other], user_message_uuid: other };
  run.feed(frame, { ...frame, event: { type: 'ping' } });
  assert.equal(await Promise.race([run.consumption(), flush('pending')]), 'pending');
  run.feed({ ...success, user_message_uuid: id });
  assert.equal((await readControlledUsage(reader)).terminal.outcome, 'completed');
});

for (const source of ['task notification', 'foreign prompt']) {
  const foreign = source === 'foreign prompt';
  const independent = { ...success, ...(foreign ? { user_message_uuid: 'other' } : { origin: { kind: 'task-notification' } }) };

  for (const marker of ['unmarked', 'explicit', 'echo', 'lifecycle']) {
    test(`an independent result retires only unassigned assistant errors — ${source}, ${marker}`, async t => {
      const { run, reader, id, lifecycle, echo } = await controlledReader(t);
      if (marker === 'echo') run.feed(echo);
      if (marker === 'lifecycle') run.feed(lifecycle);
      run.feed(marker === 'explicit' ? { ...assistantError, user_message_uuid: id } : assistantError,
        independent, { ...success, user_message_uuid: id });
      const { terminal } = await readControlledUsage(reader);
      assert.equal(terminal.outcome, marker === 'unmarked' ? 'completed' : 'failed');
      assert.equal(terminal.error?.code, marker === 'unmarked' ? undefined : 'claude_code_authentication_failed');
      assert.equal(Boolean(run.runtime.anchorFor(run.turn.turnId)), marker !== 'unmarked');
      assert.deepEqual(run.values('terminalSubtype'), ['success']);
    });
  }

  for (const marker of ['prior init', 'fresh init', 'echo', 'lifecycle']) {
    test(`an independent result retires only unconfirmed start evidence — ${source}, ${marker}`, async t => {
      const { run, reader, lifecycle, echo } = await controlledReader(t);
      run.feed(init);
      if (marker === 'echo') run.feed(echo);
      if (marker === 'lifecycle') run.feed(lifecycle);
      run.feed(independent);
      if (marker === 'fresh init') run.feed(init);
      run.feed(success);
      const { terminal } = await readControlledUsage(reader);
      const ambiguous = marker === 'prior init';
      const confirmed = marker === 'echo' || marker === 'lifecycle';
      assert.equal(terminal.outcome, ambiguous ? 'failed' : 'completed');
      assert.equal(terminal.error?.code, ambiguous ? 'claude_code_ambiguous_result' : undefined);
      assert.deepEqual(run.values('terminalSubtype'), confirmed ? ['success'] : []);
      assert.equal(run.read().invalidation?.code, foreign ? 'mismatch' : ambiguous ? 'ambiguous' : confirmed ? undefined : 'incomplete');
    });
  }
}

test('an independent result cannot unset a start used by a buffered primary result', async t => {
  const { run, reader } = await controlledReader(t);
  run.feed(init, success, { ...success, origin: { kind: 'task-notification' } });
  const { terminal } = await readControlledUsage(reader);
  assert.equal(terminal.outcome, 'completed');
  assert.equal(run.read().invalidation?.code, 'incomplete');
});

for (const scenario of ['batch', 'autonomous', 'unmarked', 'foreign init', 'foreign status', 'missing session', 'foreign session', 'malformed usage', 'resumed', 'resumed anonymous']) {
  test(`ambiguous controlled result preserves only verified query usage — ${scenario}`, async t => {
    const { run, reader, id, lifecycle } = await controlledReader(t);
    const resumed = scenario.startsWith('resumed');
    const other = scenario === 'foreign init' || scenario === 'foreign status';
    if (other) run.feed(lifecycle, { type: 'system', subtype: scenario === 'foreign init' ? 'init' : 'status', user_message_uuids: [randomUUID()] });
    // Only the result reveals that this unstamped reply cannot anchor the approved Task.
    if (resumed || scenario === 'batch' || scenario === 'autonomous') run.feed(init, {
      type: 'assistant', uuid: randomUUID(), parent_tool_use_id: null, message: { ...mixedMessage, model: model.resolvedModel },
    });
    run.feed({
      type: 'result', subtype: 'success', is_error: false, result: 'not attributable', terminal_reason: 'completed',
      ...(resumed ? { resume_reason: 'worker_restart', ...(scenario === 'resumed' && { user_message_uuid: id }) }
        : scenario !== 'unmarked' && !other && { user_message_uuids: ['other', id] }),
      ...(scenario === 'autonomous' && { origin: { kind: 'auto-continuation' }, user_message_uuids: [id] }),
      ...(scenario === 'missing session' && { session_id: undefined }),
      ...(scenario === 'foreign session' && { session_id: 'different' }),
      modelUsage: { [scenario === 'malformed usage' ? ' invalid ' : 'claude-test']: { inputTokens: 33, outputTokens: 12 } },
      usage: { input_tokens: 4, output_tokens: 7 },
    });
    const { usage, warnings, terminal } = await readControlledUsage(reader);
    assert.equal(terminal.outcome, 'failed');
    if (scenario !== 'foreign session') assert.equal(terminal.error?.code, 'claude_code_ambiguous_result');
    assert.equal(terminal.historyAnchor, undefined);
    assert.equal(run.runtime.anchorFor(run.turn.turnId), undefined);
    if (scenario === 'malformed usage') {
      assert.ok(warnings.includes('claude_code_usage_not_reported'));
      assert.deepEqual(usage, []);
      return;
    }
    assert.deepEqual(usage.map(row => row.scope.kind), ['materialization', 'turn']);
    const [query, detail] = usage;
    assert.equal(detail!.measurement.kind, 'unavailable');
    assert.equal(detail!.finality, 'final');
    if (scenario.endsWith('session')) assert.equal(query!.measurement.kind, 'unavailable');
    else {
      assert.equal(query!.measurement.kind, 'snapshot');
      assert.deepEqual(query!.measurement.counters.outputTokens, { kind: 'exact', value: 12 });
    }
  });
}

test('a model key holding a credential is published verbatim, in code-point order, and the turn completes', { timeout: 20_000 }, async (t) => {
  const events = await oneTurn(t, renamedModel((name) => `${KEY}${name}`), { credentials: { apiKey: KEY } });
  assert.equal(outcome(events), 'completed');
  const rows = usageRows(events)!;
  assert.equal(rows.length, 2);
  assert.ok(rows.some((id) => id.startsWith(KEY)), rows.join());
  assert.deepEqual(rows, [...rows].sort());
});

test('usage Claude reports that the protocol cannot carry is a warning, and the turn keeps Claude\'s outcome', { timeout: 20_000 }, async (t) => {
  const events = await oneTurn(t, renamedModel((name) => ` ${name} `));
  assert.equal(outcome(events), 'completed');
  assert.ok(events.some((event) => event.type === 'runtime.warning' && (event.payload as { code: string }).code === 'claude_code_usage_not_reported'));
});

test('a display policy that throws refuses only the value it was given; the turn still completes', { timeout: 20_000 }, async (t) => {
  const events = await oneTurn(t, editedRecording('plan-mode', () => undefined), {
    displayPolicy: (value, context) => { if (context.field === 'delta') throw new Error('application policy bug'); return value; },
  });
  assert.equal(outcome(events), 'completed');
  assert.equal(events.some((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'assistant_text'), false);
  assert.ok(events.some((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'file_change'));
});
