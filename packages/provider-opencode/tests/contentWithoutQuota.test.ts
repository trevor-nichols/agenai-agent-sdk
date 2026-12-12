// ------------------------------------------------------------------------------------------------
//                contentWithoutQuota.test.ts - No provider quota drops OpenCode's text, its final value included (item 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const MEBIBYTE = 1_024 * 1_024;
const part = (id: string) => ({ sessionID: OPENCODE_TEST_SESSION, assistantMessageID: id, ordinal: 0 });
const stream = (id: string, deltas: readonly string[], ended?: string): readonly OpenCodeRecordedEvent[] => [
  { event: { type: 'session.text.started', data: part(id) } },
  ...deltas.map((delta) => ({ event: { type: 'session.text.delta', data: { ...part(id), delta } } })),
  ...(ended === undefined ? [] : [{ event: { type: 'session.text.ended', data: { ...part(id), text: ended } } }]),
];
const long = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(MEBIBYTE));

test('OpenCode\'s text past 4 MiB is published to its last character, and a final value that rewrites it is published whole', { timeout: 120_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...stream('msg_long', [...long, 'short']),
    ...stream('msg_rewritten', ['draft'], 'Rewritten final answer'),
  ])] });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Write a lot'));
    const texts = new Map<string, string>();
    for (const event of events) if (event.type === 'content.delta') texts.set(event.payload.itemId, (texts.get(event.payload.itemId) ?? '') + event.payload.delta);
    const published = [...texts.values()];
    assert.equal(published[0]?.length, 4 * MEBIBYTE + 'short'.length);
    assert.ok(published[0]?.endsWith('dshort'), 'the short delta after 4 MiB is published');
    assert.deepEqual(published.slice(1), ['draft', 'Rewritten final answer']);
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : undefined, 'completed');
  } finally {
    await harness.dispose();
  }
});

/** One `todowrite` call as OpenCode 2.2.5 reports it: the new list is its result's metadata. */
function todoWrite(sessionID: string, todos: readonly Readonly<{ content: string; status: string }>[]): readonly OpenCodeRecordedEvent[] {
  const call = { sessionID, assistantMessageID: 'msg_long_plan', id: 'call_long_plan' };
  return [
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'todowrite' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { todos }, executed: false } } },
    { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'Updated' }], metadata: { todos }, executed: false } } },
  ];
}

test('a todo list past the plan\'s protocol bounds is cut there with a marker and a warning; a subagent\'s plan carries all of it', { timeout: 60_000 }, async () => {
  const CHILD = 'ses_long_plan_child00001';
  const todos = Array.from({ length: 105 }, (_, index) => ({ content: index === 3 ? 'x'.repeat(5_000) : `Step ${index}`, status: 'pending' }));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...todoWrite(OPENCODE_TEST_SESSION, todos),
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Plan it' } } },
    { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
    ...todoWrite(CHILD, todos),
    { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
  ])] });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Plan a lot'));
    const plan = events.flatMap((event) => (event.type === 'turn.plan.updated' ? [event.payload.steps] : [])).at(-1);
    assert.equal(plan?.length, 100);
    assert.equal(plan?.[3]?.text, `${'x'.repeat(3_999)}…`);
    const warning = events.find((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_plan_truncated');
    assert.ok(warning, 'the cut plan is marked');
    const childPlan = events.flatMap((event) => (event.type === 'content.delta' && event.payload.streamKind === 'plan_text' ? [event.payload.delta] : [])).join('');
    assert.equal(childPlan, todos.map((todo) => `[ ] ${todo.content}`).join('\n'));
  } finally {
    await harness.dispose();
  }
});

test('a plan whose steps would exceed the protocol\'s event bytes carries what fits, the step at the bound cut and the rest left out, and says so',
  { timeout: 30_000 }, async () => {
    // Four 4,000-character CJK steps are 48,000 bytes of text: two fit in the 32 KiB an event carries, the third is cut.
    const todos = Array.from({ length: 4 }, (_, index) => ({ content: `${'計'.repeat(3_999)}${index}`, status: 'pending' }));
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(todoWrite(OPENCODE_TEST_SESSION, todos))] });
    try {
      const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Plan in Japanese'));
      const last = events.at(-1);
      assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
      const steps = events.flatMap((event) => (event.type === 'turn.plan.updated' ? [event.payload.steps] : [])).at(-1) ?? [];
      assert.deepEqual(steps.slice(0, 2).map((step) => step.text), todos.slice(0, 2).map((todo) => todo.content));
      assert.equal(steps.length, 3);
      assert.ok(steps[2]!.text.endsWith('…') && todos[2]!.content.startsWith(steps[2]!.text.slice(0, -1)) && steps[2]!.text.length > 1_000);
      const warning = events.find((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_plan_truncated');
      assert.ok(warning?.type === 'runtime.warning' && warning.payload.message.includes('1 of its 4 steps are left out, and 1 step is cut'),
        warning?.type === 'runtime.warning' ? warning.payload.message : 'no warning');
    } finally {
      await harness.dispose();
    }
  });
