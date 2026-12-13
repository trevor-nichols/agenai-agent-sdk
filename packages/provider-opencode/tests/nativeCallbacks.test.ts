// ------------------------------------------------------------------------------------------------
//                nativeCallbacks.test.ts - Every request OpenCode can be answered on reaches the application
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import {
  collectOpenCodeTurn,
  createOpenCodeHarness,
  ofType,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
} from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const CHILD = 'ses_callback_child00001';

const permission = (id: string, fields: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent =>
  ({ event: { type: 'permission.asked', data: { id, sessionID, ...fields } } });

test('partially readable permissions and forms reach the application with the native choices', async () => {
  const action = 'a'.repeat(257);
  const ids = ['per_long_action', 'per_numeric_action', 'per_mixed_resources', 'per_missing_resources', 'per_mixed_saved', 'frm_unlisted_fields'];
  const harness = await createOpenCodeHarness({ events: [[...openCodeSyntheticTurn([
    permission('per_long_action', { action, resources: ['ls'], save: ['ls *'] }),
    permission('per_numeric_action', { action: 42, resources: ['ls'], save: ['ls *'] }),
    permission('per_mixed_resources', { action: 'shell', resources: ['ls', 7], save: ['ls *'] }),
    permission('per_missing_resources', { action: 'shell', save: ['ls *'] }),
    permission('per_mixed_saved', { action: 'shell', resources: ['ls'], save: ['ls *', null] }),
    { event: { type: 'form.created', data: { form: { id: 'frm_unlisted_fields', sessionID, title: 'Questions', fields: 'not a list' } } } },
  ]).slice(0, -1), { gate: 'form:frm_unlisted_fields', event: { type: 'session.execution.succeeded', data: { sessionID } } }]] });
  try {
    const { events, outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Ask'), (request) => {
      if (request.requestKind === 'approval') return select(request, 'once');
      const [field] = request.fields;
      assert.ok(field?.kind === 'text');
      assert.equal(field.label, 'Additional answers (JSON object)');
      return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [{ kind: 'text', fieldId: field.fieldId, value: '{"__proto__":"native value","other":[ "x", "y" ]}' }] };
    });
    const opened = new Map(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'request.opened'
      ? [[String(output.event.providerRefs?.requestId), output.event.payload.request] as const] : []));
    const answered = new Map(harness.requests().filter((entry) => /\/(permission|form)\/[^/]+\/reply$/u.test(entry.path ?? ''))
      .map((entry) => [decodeURIComponent(entry.path.split('/').at(-2)), entry.body?.decision ?? entry.method]));
    const outcomes = Object.fromEntries(ids.map((id) => [id, `${opened.has(id) ? 'shown, ' : ''}${answered.get(id) ?? 'unanswered'}`]));
    assert.deepEqual(outcomes, {
      per_long_action: 'shown, once', per_numeric_action: 'shown, once', per_mixed_resources: 'shown, once', per_missing_resources: 'shown, once',
      per_mixed_saved: 'shown, once', frm_unlisted_fields: 'shown, POST',
    });
    const long = opened.get('per_long_action');
    assert.ok(long?.requestKind === 'approval' && long.prompt === `OpenCode asks for permission to use ${action}: ls`);
    const saved = opened.get('per_mixed_saved');
    assert.deepEqual(saved?.requestKind === 'approval' && saved.options.map((option) => option.optionId), ['once', 'always', 'reject'],
      'the unreadable saved value does not remove OpenCode’s remembrance option');
    assert.deepEqual(harness.requests().find((entry) => entry.path?.endsWith('/form/frm_unlisted_fields/reply'))?.body,
      { answer: { ['__proto__']: 'native value', other: ['x', 'y'] } });
    const unreadable = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
      ? [[output.event.providerRefs?.requestId, (output.evidence?.data as { unreadable?: string[] } | undefined)?.unreadable]] : []);
    assert.deepEqual(unreadable, [
      ['per_long_action', undefined], ['per_numeric_action', ['action']], ['per_mixed_resources', ['resources[1]']], ['per_missing_resources', ['resources']],
      ['per_mixed_saved', ['save[1]']], ['frm_unlisted_fields', ['fields']],
    ]);
    const cut = outputs.find((output) => output.kind === 'event' && output.event.type === 'runtime.warning' && output.event.providerRefs?.requestId === 'per_long_action');
    assert.deepEqual(cut?.kind === 'event' ? (cut.evidence?.data as { truncated?: string[] } | undefined)?.truncated : undefined, ['title'],
      'the long action\'s subject title is cut to the approval\'s bound, and marked');
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});

test('a subagent\'s tool call that needs two permissions keeps one live subject for both', async () => {
  const tool = { type: 'tool', messageID: 'msg_callback_child', id: 'call_callback_child_shell' };
  const ask = (id: string, action: string, resources: readonly string[]): readonly OpenCodeRecordedEvent[] => [
    { event: { type: 'permission.asked', data: { id, sessionID: CHILD, action, resources, save: [], source: tool } } },
    { gate: `permission:${id}`, event: { type: 'permission.replied', data: { requestID: id, sessionID: CHILD } } },
  ];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: sessionID, title: 'Look outside' } } },
    { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
    ...ask('per_child_directory', 'external_directory', ['/tmp/*']),
    ...ask('per_child_shell', 'shell', ['ls /tmp']),
    { event: { type: 'session.tool.success', data: { sessionID: CHILD, assistantMessageID: tool.messageID, id: tool.id, content: [] } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Delegate'), (request) => select(request, 'once'));
    const subjects = ofType(events, 'request.opened').map((event) => event.payload.request)
      .map((request) => request.requestKind === 'approval' && request.subject.kind !== 'plan' ? request.subject.itemId : undefined);
    assert.equal(subjects.length, 2);
    assert.equal(subjects[0], subjects[1], 'both permissions name the same tool call');
    assert.deepEqual(ofType(events, 'item.completed').filter((event) => event.payload.itemId === subjects[0]).map((event) => event.payload.status),
      ['completed'], 'the subject ends once, when OpenCode reports the tool call finished');
    assert.deepEqual(harness.requests().filter((entry) => /\/permission\/per_child_[a-z]+\/reply$/u.test(entry.path ?? '')).map((entry) => entry.body.decision),
      ['once', 'once']);
    assert.equal(events.at(-1)?.type, 'turn.completed');
  } finally {
    await harness.dispose();
  }
});
