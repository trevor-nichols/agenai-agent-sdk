import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_EVENT_BYTES_LIMIT, AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentApprovalOptionId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { codexRecord } from '../src/node/protocol.js';
import { CODEX_RECORDED_TURNS } from '../src/testing/index.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { requestShapeSession } from './support/requestShapeSession.js';
import { turnCompleted } from './support/subagentTurn.js';

const changed = 'hidden scope';
const long = '💡'.repeat(8_000);

function markings(turn: Awaited<ReturnType<Awaited<ReturnType<typeof requestShapeSession>>['open']>>) {
  return turn.events.flatMap((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_display_changed'
    ? [event.payload.message] : []).join('\n');
}

test('approval display edits mark the native prompt before it opens, without rewriting or answering structural fields', async (t) => {
  const seen: [string, string][] = [];
  const session = await requestShapeSession(t, { displayPolicy(value, context) {
    seen.push([context.kind, value]);
    return [changed, 'approval-display', 'acceptForSession', 'scope-command'].includes(value) ? undefined : value;
  } });
  const turn = await session.open([{ id: 'approval-display', method: 'item/commandExecution/requestApproval', params: {
    itemId: 'scope-command', reason: long, command: changed,
    availableDecisions: ['accept', 'acceptForSession', { applyNetworkPolicyAmendment: { network_policy_amendment: { host: changed, action: 'allow' } } }, 'cancel'],
  } }]);
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'approval');
  assert.ok(request.prompt.length > 0 && request.prompt.length < long.length);
  assert.deepEqual(request.options.map((option) => option.optionId), ['accept', 'acceptForSession', 'applyNetworkPolicyAmendment', 'cancel']);
  const warning = markings(turn);
  assert.ok(warning.includes(request.requestId));
  assert.match(warning, /\bhost\b/u);
  assert.match(warning, /\bprompt\b/u);
  assert.ok(!warning.includes(changed) && !warning.includes('💡'));
  const openedAt = turn.events.findIndex((event) => event.type === 'request.opened');
  const marks = turn.events.slice(0, openedAt).filter((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_display_changed');
  assert.ok(marks.length > 0);
  assert.ok(marks.every((event) => String(event.providerRefs?.requestId) === request.requestId));
  assert.equal(turn.events[openedAt]?.providerRefs?.requestId, 'approval-display');
  assert.equal(turn.events[openedAt]?.providerRefs?.itemId, 'scope-command');
  assert.deepEqual(seen.filter(([kind, value]) => kind === 'identity' || ['approval-display', 'acceptForSession', 'scope-command'].includes(value)), []);
  assert.deepEqual(session.replies(), []);
  assert.deepEqual(await session.answer(turn, { requestKind: 'approval', requestId: request.requestId,
    disposition: 'selected', optionId: parseAgentApprovalOptionId('acceptForSession') }),
  { id: 'approval-display', result: { decision: 'acceptForSession' } });
  await session.settle(turn, ['approval-display']);
});

for (const [family, method, params, expected] of [
  ['command and cwd', 'item/commandExecution/requestApproval',
    { itemId: 'preview-command', reason: 'Allow this run?', command: 'pnpm test\n', cwd: '/workspace/pkg' },
    { command: 'pnpm test\n', cwd: '/workspace/pkg' }],
  ['MCP URL', 'mcpServer/elicitation/request',
    { serverName: 'review', mode: 'url', message: 'Continue in your browser.', url: 'https://example.test/native' },
    { url: 'https://example.test/native' }],
] as const) {
  test(`the ${family} preview reaches the application before it can answer`, async () => {
    const turn = { ...scriptedTurn([], false), approval: { id: 'show-native-preview', method, params: { ...AT, ...params } },
      afterApproval: [turnCompleted(AT.threadId, AT.turnId)] };
    await withPlantingInstance({ turnsByPrompt: { preview: turn } }, async (codex) => {
      const result = await playTurn(codex, 'preview');
      assert.equal(result.failure, undefined);
      const outputs = result.published as AgentProviderOutput[];
      const openedAt = outputs.findIndex((output) => output.kind === 'event' && output.event.type === 'request.opened');
      assert.ok(openedAt >= 0);
      const before = outputs.slice(0, openedAt);
      const artifact = before.find((output) => output.kind === 'artifact');
      assert.ok(artifact?.kind === 'artifact' && artifact.candidate.source.kind === 'bytes');
      assert.deepEqual(JSON.parse(Buffer.from(artifact.candidate.source.bytes).toString().replaceAll(codex.workingDirectory, '/workspace')), expected);
      const reference = before.find((output) => output.kind === 'event' && output.event.type === 'artifact.referenced');
      assert.ok(reference?.kind === 'event' && reference.event.type === 'artifact.referenced');
      assert.equal(reference.event.payload.artifact.artifactId, artifact.candidate.descriptor.artifactId);
      assert.equal(reference.event.providerRefs?.requestId, result.requests[0]?.requestId);
      assert.ok(before.indexOf(artifact) < before.indexOf(reference));
    });
  });
}

test('Codex file-change preview text is visible before its approval', async () => {
  const diff = '+native preview\n';
  const item = { type: 'fileChange', id: 'preview-patch', status: 'inProgress', changes: [{ path: 'hello.txt', kind: { type: 'add' }, diff }] };
  const turn = { ...scriptedTurn([piece('item/started', { item })], false),
    approval: { id: 'show-patch-preview', method: 'item/fileChange/requestApproval', params: { ...AT, itemId: item.id, startedAtMs: 1 } },
    afterApproval: [piece('item/completed', { item: { ...item, status: 'completed' } }), turnCompleted(AT.threadId, AT.turnId)] };
  await withPlantingInstance({ turnsByPrompt: { preview: turn } }, async (codex) => {
    const result = await playTurn(codex, 'preview');
    assert.equal(result.failure, undefined);
    const openedAt = result.events.findIndex((event) => event.type === 'request.opened');
    assert.ok(openedAt >= 0);
    const text = result.events.slice(0, openedAt).flatMap((event) => event.type === 'content.delta' && event.providerRefs?.itemId === item.id
      ? [event.payload.delta] : []).join('');
    assert.equal(text, diff);
  });
});

test('an over-budget MCP display is truncated and marked with all choices still answerable', async (t) => {
  const session = await requestShapeSession(t, { displayPolicy: (value) => value === changed ? 'alternate display' : value });
  const choices = Array.from({ length: 90 }, (_, index) => ({ const: `raw-${index}`, title: index === 0 ? changed : long }));
  const turn = await session.open([{ id: 'form-display', method: 'mcpServer/elicitation/request', params: {
    serverName: 'synthetic', mode: 'form', message: long,
    requestedSchema: { type: 'object', required: ['pick'], properties: { pick: { type: 'string', oneOf: choices } } },
  } }]);
  const opened = turn.events.find((event) => event.type === 'request.opened');
  assert.ok(opened?.type === 'request.opened');
  assert.ok(Buffer.byteLength(JSON.stringify(opened)) <= AGENT_PROTOCOL_EVENT_BYTES_LIMIT);
  const request = opened.payload.request;
  assert.ok(request.requestKind === 'elicitation');
  const field = request.fields[0];
  assert.ok(field?.kind === 'single_select');
  assert.equal(field.options.length, 90);
  assert.ok(markings(turn).includes(request.requestId));
  assert.deepEqual(session.replies(), []);
  assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ kind: 'single_select', fieldId: field.fieldId, value: field.options.at(-1)!.value }] }),
  { id: 'form-display', result: { action: 'accept', content: { pick: 'raw-89' } } });
  await session.settle(turn, ['form-display']);
});

test('a dense elicitation marks every shortened choice across bounded warnings', async (t) => {
  const session = await requestShapeSession(t);
  const values = Array.from({ length: 75 }, (_, index) => ({ const: `choice-${index}`, title: long.slice(0, 300) }));
  const form = { type: 'string', oneOf: values };
  const turn = await session.open([{ id: 'wide-form-display', method: 'mcpServer/elicitation/request', params: {
    serverName: 'synthetic', mode: 'form', message: 'Choose one option from each category.',
    requestedSchema: { type: 'object', properties: { first: form, second: form, third: form } },
  } }]);
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  assert.equal(request.fields.length, 3);
  const warnings = markings(turn).split('\n');
  assert.ok(warnings.length > 1);
  const paths = new Set(warnings.flatMap((warning) => {
    assert.ok(warning.includes(request.requestId) && warning.length <= AGENT_PROTOCOL_TEXT_MAX_LENGTH);
    assert.ok(!warning.includes('💡'));
    return [...warning.matchAll(/fields\[\d+\]\.options\[\d+\]\.label/gu)].map(([path]) => path);
  }));
  const answers = request.fields.map((field, fieldIndex) => {
    assert.ok(field.kind === 'single_select');
    assert.equal(field.options.length, values.length);
    field.options.forEach((_choice, index) => assert.ok(paths.has(`fields[${fieldIndex}].options[${index}].label`)));
    return { kind: 'single_select' as const, fieldId: field.fieldId, value: field.options.at(-1)!.value };
  });
  assert.deepEqual(session.replies(), []);
  assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId,
    disposition: 'answered', answers }),
  { id: 'wide-form-display', result: { action: 'accept', content: { first: 'choice-74', second: 'choice-74', third: 'choice-74' } } });
  await session.settle(turn, ['wide-form-display']);
});

for (const unknownStatus of [false, true]) {
  test(`an altered preview in the recorded file approval is marked before the prompt opens${unknownStatus ? ' after an unknown item status' : ''}`, async () => {
    const recorded = CODEX_RECORDED_TURNS['file-change-turn']!;
    const fileStart = recorded.beforeApproval.find((message) => 'method' in message && message.method === 'item/started'
      && codexRecord(codexRecord(message.params).item).type === 'fileChange');
    assert.ok(fileStart && 'params' in fileStart);
    const params = codexRecord(fileStart.params);
    const replay = unknownStatus ? { ...recorded, beforeApproval: [...recorded.beforeApproval, {
      method: 'item/completed', params: { ...params, item: { ...codexRecord(params.item), status: 'futureState' } },
    }] } : recorded;
    await withPlantingInstance({
      turnsByPrompt: { preview: replay },
      policy: (value, context) => context.field === 'file_change_output' && value === 'hello\n' ? 'altered preview\n' : value,
    }, async (codex) => {
      const result = await playTurn(codex, 'preview');
      assert.equal(result.failure, undefined);
      const openedAt = result.events.findIndex((event) => event.type === 'request.opened');
      const request = result.requests[0];
      assert.ok(openedAt >= 0 && request);
      const before = result.events.slice(0, openedAt);
      assert.equal(before.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'file_change_output'
        ? [event.payload.delta] : []).join(''), 'altered preview\n');
      const mark = before.find((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_display_changed');
      assert.ok(mark?.type === 'runtime.warning');
      assert.equal(mark.providerRefs?.requestId, request.requestId);
      assert.equal(mark.payload.message, `Codex request ${request.requestId} has altered or truncated display fields (file_change_output).`);
    });
  });
}

for (const [name, fieldCount, optionCount] of [['count', 1, 101], ['bytes', 16, 100]] as const) {
  test(`an MCP form exceeding the ${name} limit opens after a counted mark without answering Codex`, async (t) => {
    const session = await requestShapeSession(t);
    const choices = Array.from({ length: optionCount }, (_, index) => ({ const: `answer-${index}`, title: `Choice ${index}` }));
    const fields = Array.from({ length: fieldCount }, (_, index) => [`field-${index}`, { type: 'string', oneOf: choices }]);
    const turn = await session.open([{ id: 'mcp-dense-form', method: 'mcpServer/elicitation/request', params: {
      serverName: 'synthetic', mode: 'form', message: 'Select values.',
      requestedSchema: { type: 'object', properties: Object.fromEntries(fields) },
    } }]);
    const request = turn.requests[0];
    assert.ok(request?.requestKind === 'elicitation');
    if (name === 'bytes') {
      assert.ok(request.fields.length > 0 && request.fields.length < fieldCount);
      assert.ok(request.fields.every((field) => field.kind === 'single_select' && field.options.length === optionCount));
    } else assert.equal(request.fields.length, fieldCount);
    const shown = request.fields.reduce((count, field) => count + (field.kind === 'single_select' ? field.options.length : 0), 0);
    assert.ok(shown >= fieldCount && shown < fieldCount * optionCount);
    if (name === 'count') assert.equal(shown, 100);
    const openedAt = turn.events.findIndex((event) => event.type === 'request.opened');
    const opened = turn.events[openedAt];
    assert.ok(Buffer.byteLength(JSON.stringify(opened)) <= AGENT_PROTOCOL_EVENT_BYTES_LIMIT);
    const mark = turn.events.slice(0, openedAt).find((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_choices_limited');
    assert.ok(mark?.type === 'runtime.warning');
    assert.equal(mark.providerRefs?.requestId, request.requestId);
    const omitted = fieldCount - request.fields.length + fieldCount * optionCount - shown;
    assert.match(mark.payload.message, new RegExp(`and ${omitted} more\\.$`, 'u'));
    assert.deepEqual(session.replies(), []);
    const first = request.fields[0];
    assert.ok(first?.kind === 'single_select');
    assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
      answers: [{ kind: 'single_select', fieldId: first.fieldId, value: first.options[0]!.value }] }),
    { id: 'mcp-dense-form', result: { action: 'accept', content: { 'field-0': 'answer-0' } } });
    await session.settle(turn, ['mcp-dense-form']);
  });
}

test('a guarded patch value is displayed and marked before its approval opens', async () => {
  const key = 'test-value-0000-patch-preview';
  const item = { type: 'fileChange', id: 'held-patch', status: 'inProgress',
    changes: [{ path: 'hello.txt', kind: { type: 'add' }, diff: `preview ${key}` }] };
  const turn = { ...scriptedTurn([piece('item/started', { item })], false),
    approval: { id: 'held-patch-approval', method: 'item/fileChange/requestApproval', params: { ...AT, itemId: item.id, startedAtMs: 1 } },
    afterApproval: [piece('item/completed', { item: { ...item, status: 'completed' } }), turnCompleted(AT.threadId, AT.turnId)] };
  await withPlantingInstance({
    turnsByPrompt: { preview: turn }, extraSecretValues: [key],
    policy: (value, context) => context.field === 'file_change_output' ? value.replace('[REDACTED]', 'displayed tail') : value,
  }, async (codex) => {
    const result = await playTurn(codex, 'preview');
    assert.equal(result.failure, undefined);
    const opening = result.events.findIndex((event) => event.type === 'request.opened');
    const before = result.events.slice(0, opening);
    assert.ok(opening >= 0);
    assert.equal(before.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), 'preview displayed tail');
    const mark = before.find((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_display_changed');
    assert.ok(mark?.type === 'runtime.warning');
    assert.equal(mark.providerRefs?.requestId, result.requests[0]?.requestId);
    assert.match(mark.payload.message, /\(file_change_output\)\.$/u);
  });
});

test('a synthesized permission prompt is bounded and marked before the original grant can be answered', async (t) => {
  const session = await requestShapeSession(t);
  const permissions = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [
    `permission-${index}-${'x'.repeat(65)}`, { enabled: true },
  ]));
  const turn = await session.open([{ id: 'permission-display', method: 'item/permissions/requestApproval', params: {
    itemId: 'long-permissions', cwd: '/workspace', permissions,
  } }]);
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'approval');
  assert.match(request.prompt, /^Approve additional Codex permissions: permission-0-/u);
  assert.equal(request.prompt.length, AGENT_PROTOCOL_TEXT_MAX_LENGTH);
  const opened = turn.events.findIndex((event) => event.type === 'request.opened');
  const mark = turn.events.slice(0, opened).find((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_display_changed');
  assert.ok(mark?.type === 'runtime.warning');
  assert.equal(mark.providerRefs?.requestId, request.requestId);
  assert.match(mark.payload.message, /\(prompt\)\.$/u);
  assert.deepEqual(session.replies(), []);
  assert.deepEqual(await session.answer(turn, { requestKind: 'approval', requestId: request.requestId,
    disposition: 'selected', optionId: parseAgentApprovalOptionId('turn') }),
  { id: 'permission-display', result: { permissions, scope: 'turn' } });
  await session.settle(turn, ['permission-display']);
});


for (const exhausted of [false, true]) {
  test(`the MCP form ${exhausted ? 'keeps an exhausted required budget pending' : 'reserves all choices for the last required field'}`, async (t) => {
    const session = await requestShapeSession(t);
    const names = Array.from({ length: 16 }, (_, index) => `list-${index}`);
    const required = exhausted ? names : [names.at(-1)!];
    const native = Array.from({ length: 100 }, (_, index) => `value-${index}`);
    const turn = await session.open([{ id: 'required-multi-select', method: 'mcpServer/elicitation/request', params: {
      serverName: 'synthetic', mode: 'form', message: 'Choose all required values.',
      requestedSchema: { type: 'object', required, properties: Object.fromEntries(names.map((name) => [name, {
        type: 'array', items: { type: 'string', enum: native },
        minItems: required.includes(name) ? 100 : 2, maxItems: 100,
      }])) },
    } }]);
    const request = turn.requests[0];
    assert.ok(request?.requestKind === 'elicitation');
    const opened = turn.events.findIndex((event) => event.type === 'request.opened');
    assert.ok(opened >= 0);
    assert.ok(Buffer.byteLength(JSON.stringify(turn.events[opened])) <= AGENT_PROTOCOL_EVENT_BYTES_LIMIT);
    const mark = turn.events.slice(0, opened).find((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_choices_limited');
    assert.ok(mark?.type === 'runtime.warning');
    assert.equal(mark.providerRefs?.requestId, request.requestId);
    const kept = request.fields.reduce((sum, field) => sum + (field.kind === 'multi_select' ? field.options.length : 0), 0);
    const directFields = request.fields.filter((field) => field.kind === 'multi_select');
    const omitted = names.length - directFields.length + 1_600 - kept;
    assert.match(mark.payload.message, new RegExp(`and ${omitted} more\\.$`, 'u'));
    assert.deepEqual(session.replies(), []);

    const answers = directFields.filter((field) => field.required).map((field) => {
      assert.ok(field.kind === 'multi_select');
      assert.equal(field.maxSelections, 100);
      assert.equal(field.options.length, 100);
      return { kind: 'multi_select' as const, fieldId: field.fieldId, values: field.options.map((option) => option.value) };
    });
    const resolution = { requestKind: 'elicitation' as const, requestId: request.requestId, disposition: 'answered' as const, answers };
    if (exhausted) {
      assert.ok(answers.length > 0 && answers.length < required.length);
      assert.equal(answers.length, request.fields.length - 1);
      const overflow = request.fields.at(-1);
      assert.ok(overflow?.kind === 'text' && overflow.label === 'Additional answers');
      assert.deepEqual(await turn.execution.resolveRequest({ resolution: {
        ...resolution, answers: [...answers, { fieldId: overflow.fieldId, kind: 'text', value: '{}' }],
      } }), {
        status: 'rejected', requestState: 'pending', error: {
          code: 'codex_request_answer_invalid', message: 'An answer is required for each required MCP field.',
          category: 'invalid_request', recovery: { kind: 'retry' },
        },
      });
      assert.deepEqual(session.replies(), []);
      assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' }),
        { id: 'required-multi-select', result: { action: 'cancel' } });
    } else {
      assert.equal(answers.length, 1);
      assert.equal(request.fields.length, 16);
      assert.ok(request.fields.every((field) => field.kind === 'multi_select' && field.options.length >= 2));
      assert.deepEqual(await session.answer(turn, resolution),
        { id: 'required-multi-select', result: { action: 'accept', content: { 'list-15': native } } });
    }
    await session.settle(turn, ['required-multi-select']);
  });
}

test('a required long enum that exceeds the picker uses JSON with its native constraints', async (t) => {
  const session = await requestShapeSession(t);
  const values = Array.from({ length: 101 }, (_, index) => `value-${index}`);
  const turn = await session.open([{ id: 'no-answerable-field', method: 'mcpServer/elicitation/request', params: {
    serverName: 'synthetic', mode: 'form', message: 'Choose all values.',
    requestedSchema: { type: 'object', required: ['all'], properties: {
      all: { type: 'array', items: { type: 'string', enum: values }, minItems: 101 },
    } },
  } }]);
  const request = turn.requests[0];
  assert.ok(request?.requestKind === 'elicitation');
  const field = request.fields[0];
  assert.equal(request.fields.length, 1);
  assert.ok(field?.kind === 'text');
  assert.equal(field.label, 'Additional answers');
  assert.match(field.description ?? '', /"all": array of enum strings \(required\) \{"minItems":101\}/u);
  const opened = turn.events.findIndex((event) => event.type === 'request.opened');
  assert.ok(turn.events.slice(0, opened).some((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_request_choices_limited'));
  assert.deepEqual(session.replies(), []);
  assert.deepEqual(await session.answer(turn, { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: [{ kind: 'text', fieldId: field.fieldId, value: JSON.stringify({ all: values }) }] }),
  { id: 'no-answerable-field', result: { action: 'accept', content: { all: values } } });
  await session.settle(turn, ['no-answerable-field']);
});
