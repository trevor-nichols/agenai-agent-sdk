// ------------------------------------------------------------------------------------------------
//                permissionScope.test.ts - Every native approval reaches the application, marked where the display changed it (D55)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent, AgentRequest } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { OPENCODE_PERMISSION_DISPLAY_ALTERED } from '../src/node/requests/permissions.js';
import { readOpenCodeRecording, type OpenCodeRecordedEvent, type OpenCodeRecording } from '../src/testing/index.js';
import { answerRequest } from './support/drives.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, select } from './support/harness.js';
import { redactingPolicy } from './support/policies.js';

/** Changes every value it sees, as an application's policy may. */
const tagging: ProviderDisplayPolicy = (value) => `⟦${value}⟧`;

const optionsOf = (request: AgentRequest | undefined) => (request?.requestKind === 'approval' ? request.options.map((option) => option.optionId) : []);
const promptOf = (request: AgentRequest | undefined) => (request?.requestKind === 'approval' ? request.prompt : '');

interface Shown {
  readonly request: AgentRequest;
  readonly nativeId: string;
  /** Whether the provider had written anything to OpenCode for this request when the application received it. */
  readonly writtenBefore: boolean;
}

/** Runs one turn, answering each approval `once` (or interrupting at `interruptAt`), and records what the application saw and OpenCode got. */
async function drive(events: readonly OpenCodeRecordedEvent[] | OpenCodeRecording, displayPolicy?: ProviderDisplayPolicy, interruptAt?: number) {
  const harness = await createOpenCodeHarness({ events: [events] }, displayPolicy ? { options: { displayPolicy } } : {});
  const replies = () => new Map(harness.requests().filter((entry) => /\/permission\/[^/]+\/reply$/u.test(entry.path ?? ''))
    .map((entry) => [decodeURIComponent(entry.path.split('/').at(-2)), entry.body.decision as string]));
  try {
    const session = await harness.createSession();
    const execution = session.startTurn(openCodeTurn('Work'));
    const shown: Shown[] = [];
    const events: AgentEvent[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type !== 'request.opened') continue;
      if (output.event.payload.request.requestKind !== 'approval') {
        await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) });
        continue;
      }
      const nativeId = String(output.event.providerRefs?.requestId);
      shown.push({ request: output.event.payload.request, nativeId, writtenBefore: replies().has(nativeId) });
      if (shown.length === interruptAt && session.interruption.kind === 'supported') {
        await session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' });
      } else await execution.resolveRequest({ resolution: select(output.event.payload.request, 'once') });
    }
    const marks = new Map(events.flatMap((event) => (event.type === 'runtime.warning' && event.payload.code === OPENCODE_PERMISSION_DISPLAY_ALTERED
      ? [[String(event.providerRefs?.requestId), event.payload.message] as const] : [])));
    return { shown, marks, replies: replies(), completed: events.at(-1)?.type === 'turn.completed' };
  } finally {
    await harness.dispose();
  }
}

const RECORDED: readonly Readonly<{ name: OpenCodeRecording; interruptAt?: number }>[] = [
  { name: 'native-turn' }, { name: 'nested-subagents-interrupt', interruptAt: 3 }, { name: 'todos-mcp-question-subagent' },
];

test('with a policy that changes text, all 7 recorded permissions reach the application with every option OpenCode offers and the mark, '
  + 'and OpenCode gets nothing until the application answers, then exactly its answer', { timeout: 120_000 }, async () => {
  let reached = 0;
  for (const { name, interruptAt } of RECORDED) {
    const asked = readOpenCodeRecording(name).map((entry) => entry.event).filter((event) => event.type === 'permission.asked');
    const result = await drive(name, tagging, interruptAt);
    assert.deepEqual(result.shown.map((entry) => entry.nativeId), asked.map((event) => event.data.id), `${name}: every permission OpenCode asked`);
    for (const [index, entry] of result.shown.entries()) {
      const save = asked[index]!.data.save as readonly unknown[] | undefined;
      assert.deepEqual(optionsOf(entry.request), ['once', ...(save?.length ? ['always'] : []), 'reject'], `${name}: ${entry.nativeId}'s options`);
      assert.equal(entry.writtenBefore, false, `${name}: nothing written to OpenCode for ${entry.nativeId} before the application answered`);
      assert.match(result.marks.get(entry.nativeId) ?? '', /altered: action, resources\[0(?:\.\.\d+)?\]/u, `${name}: ${entry.nativeId}'s mark`);
      const values = [asked[index]!.data.action, ...(asked[index]!.data.resources as readonly string[]), ...((save ?? []) as readonly string[])];
      assert.deepEqual(values.filter((value) => (result.marks.get(entry.nativeId) ?? '').includes(String(value))), [],
        'the mark names parts, never their content');
      if (index + 1 !== interruptAt) assert.equal(result.replies.get(entry.nativeId), 'once', `${name}: OpenCode got the application's answer`);
    }
    reached += result.shown.length;
  }
  assert.equal(reached, 7);
});

function ask(id: string, resources: readonly string[], save: readonly string[] = ['echo *']): readonly OpenCodeRecordedEvent[] {
  return [
    { event: { type: 'permission.asked', data: { id, sessionID: OPENCODE_TEST_SESSION, action: 'shell', resources, save } } },
    { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID: OPENCODE_TEST_SESSION } } },
  ];
}

const run = (asks: readonly OpenCodeRecordedEvent[], displayPolicy?: ProviderDisplayPolicy) => drive(openCodeSyntheticTurn(asks), displayPolicy);
const byId = (result: Awaited<ReturnType<typeof run>>, id: string) => result.shown.find((entry) => entry.nativeId === id)?.request;

test('scope past the protocol\'s bounds is shown cut with …, with every option, marked by the parts cut, and answered as chosen', async () => {
  const longResource = `cat ${'x'.repeat(4_500)}`;
  const result = await run([
    ...ask('per_long_resource', [longResource]),
    ...ask('per_long_pattern', ['echo hello'], [`echo ${'y'.repeat(1_200)} *`]),
    ...ask('per_many_saved', ['echo hello'], Array.from({ length: 101 }, (_, index) => `echo ${index} *`)),
    ...ask('per_normal', ['echo hello']),
  ]);
  assert.ok(result.completed);
  assert.deepEqual(Object.fromEntries(result.replies), { per_long_resource: 'once', per_long_pattern: 'once', per_many_saved: 'once', per_normal: 'once' });
  assert.deepEqual(result.shown.map((entry) => optionsOf(entry.request)), Array.from({ length: 4 }, () => ['once', 'always', 'reject']));
  const long = promptOf(byId(result, 'per_long_resource'));
  assert.ok(long.length <= 4_000 && long.endsWith('…') && long.startsWith('OpenCode asks for permission to use shell: cat xxx'), `${long.length}`);
  assert.match(result.marks.get('per_long_resource') ?? '', /\(truncated: resources\[0\]\)/u);
  assert.match(result.marks.get('per_long_pattern') ?? '', /\(truncated: save\[0\]\)/u);
  assert.match(result.marks.get('per_many_saved') ?? '', /\(truncated: save\[\d+\.\.100\]\)/u);
  assert.equal(result.marks.has('per_normal'), false, 'a prompt shown as OpenCode wrote it carries no mark');
  assert.ok(promptOf(byId(result, 'per_normal')).endsWith(': echo hello'));
});

test('a resource the policy redacts or hides is shown as the policy returns it, or left out, and the prompt is marked by part', async () => {
  const redacted = await run(ask('per_credential_url', ['curl https://deploy:hunter2-pass@mirror.example.com/f']), redactingPolicy);
  assert.deepEqual(Object.fromEntries(redacted.replies), { per_credential_url: 'once' });
  assert.doesNotMatch(promptOf(byId(redacted, 'per_credential_url')), /hunter2/u);
  assert.match(redacted.marks.get('per_credential_url') ?? '', /\(altered: resources\[0\]\)/u);
  const hiding: ProviderDisplayPolicy = (value, context) => (context.field === 'permission.resource' && value.includes('secret') ? undefined : value);
  const hidden = await run(ask('per_hidden', ['ls', 'cat secret.txt', 'pwd']), hiding);
  assert.deepEqual(Object.fromEntries(hidden.replies), { per_hidden: 'once' });
  assert.equal(promptOf(byId(hidden, 'per_hidden')), 'OpenCode asks for permission to use shell: ls, pwd');
  assert.match(hidden.marks.get('per_hidden') ?? '', /\(hidden: resources\[1\]\)/u);
  assert.deepEqual(optionsOf(byId(hidden, 'per_hidden')), ['once', 'always', 'reject']);
});

test('the policy sees each part of the scope once, never the assembled prompt or always\'s explanation again', async () => {
  const fields: string[] = [];
  const recording: ProviderDisplayPolicy = (value, context) => {
    fields.push(context.field);
    return context.field === 'display' ? value.replaceAll('echo hello', '[removed]').replace(/^OpenCode saves this approval.*/su, 'Saved.') : value;
  };
  const result = await run(ask('per_composed', ['echo hello']), recording);
  assert.deepEqual(Object.fromEntries(result.replies), { per_composed: 'once' });
  assert.equal(promptOf(byId(result, 'per_composed')), 'OpenCode asks for permission to use shell: echo hello');
  const always = byId(result, 'per_composed')?.requestKind === 'approval'
    ? (byId(result, 'per_composed') as Extract<AgentRequest, { requestKind: 'approval' }>).options.find((option) => option.optionId === 'always') : undefined;
  assert.equal(always?.consequence.kind === 'provider_managed_remembrance' && always.consequence.explanation,
    'OpenCode saves this approval as a project rule it keeps itself: shell echo *');
  assert.equal(result.marks.has('per_composed'), false);
  assert.deepEqual(fields.filter((field) => field.startsWith('permission.')).sort(), ['permission.action', 'permission.pattern', 'permission.resource']);
});

test('a resource OpenCode wrote with surrounding whitespace reaches the application as written and is answered, with or without a policy', async () => {
  for (const displayPolicy of [undefined, (value: string) => value]) {
    const result = await run(ask('per_padded', ['  printf hello  '], ['printf *']), displayPolicy);
    assert.deepEqual(Object.fromEntries(result.replies), { per_padded: 'once' });
    // The protocol's prompt has no surrounding whitespace, so only the end of OpenCode's last resource can lose it.
    assert.equal(promptOf(result.shown[0]?.request), 'OpenCode asks for permission to use shell:   printf hello');
  }
  const blank = await run(ask('per_blank', ['   ', 'ls'], []));
  assert.deepEqual(Object.fromEntries(blank.replies), { per_blank: 'once' });
  assert.equal(promptOf(blank.shown[0]?.request), 'OpenCode asks for permission to use shell:    , ls');
});

test('always is offered exactly when OpenCode\'s own prompt offers it, with OpenCode\'s labels: only for saved patterns', async () => {
  const unsaved: OpenCodeRecordedEvent[] = [
    { event: { type: 'permission.asked', data: { id: 'per_no_save', sessionID: OPENCODE_TEST_SESSION, action: 'shell', resources: ['echo hello'] } } },
    { gate: 'permission:per_no_save', event: { type: 'permission.replied', data: { requestID: 'per_no_save', sessionID: OPENCODE_TEST_SESSION } } },
  ];
  const result = await run([...ask('per_saved', ['echo hello'], ['echo *']), ...ask('per_empty_save', ['echo hello'], []), ...unsaved]);
  assert.deepEqual(Object.fromEntries(result.replies), { per_saved: 'once', per_empty_save: 'once', per_no_save: 'once' });
  const labels = (request: AgentRequest | undefined) => (request?.requestKind === 'approval' ? request.options.map((option) => [option.optionId, option.label]) : []);
  assert.deepEqual(result.shown.map((entry) => labels(entry.request)), [
    [['once', 'Allow once'], ['always', 'Always allow'], ['reject', 'Reject']],
    [['once', 'Allow once'], ['reject', 'Reject']],
    [['once', 'Allow once'], ['reject', 'Reject']],
  ]);
});

test('a tool name outside the Basic Multilingual Plane is cut to the subject\'s bound in UTF-16 units, and the approval is shown', async () => {
  const asked: OpenCodeRecordedEvent[] = [
    { event: { type: 'permission.asked', data: { id: 'per_astral', sessionID: OPENCODE_TEST_SESSION, action: '🔧'.repeat(130), resources: ['ls'], save: [] } } },
    { gate: 'permission:per_astral', event: { type: 'permission.replied', data: { requestID: 'per_astral', sessionID: OPENCODE_TEST_SESSION } } },
  ];
  const result = await run(asked);
  assert.deepEqual(Object.fromEntries(result.replies), { per_astral: 'once' });
  const subject = result.shown[0]?.request.requestKind === 'approval' ? result.shown[0].request.subject.title : '';
  assert.equal(subject, '🔧'.repeat(60));
});

test('any number of resources within the protocol\'s prompt bound is shown; the provider sets no count of its own', async () => {
  const resources = Array.from({ length: 101 }, (_, index) => `echo ${index}`);
  const result = await run(ask('per_many_resources', resources));
  assert.deepEqual(Object.fromEntries(result.replies), { per_many_resources: 'once' });
  assert.ok(promptOf(result.shown[0]?.request).endsWith(`: ${resources.join(', ')}`));
});
