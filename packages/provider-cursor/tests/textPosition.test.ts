// ------------------------------------------------------------------------------------------------
//                textPosition.test.ts - A text position only moves forward, compared exactly at every position
// ------------------------------------------------------------------------------------------------
// Item 4 and review 43 A: a final copy the published text already holds, ending at a fragment
// boundary or inside a fragment, adds nothing; one that contradicts it publishes whole as a value
// of its own and the position stays, so a later copy equal to the stream repeats nothing. Both
// for a Task suffix (fragments in append order) and Task steps (fragments in arrival order).

import assert from 'node:assert/strict';
import test from 'node:test';
import { createCursorTextPosition } from '../src/node/textPosition.js';
import { collect, events, turn } from './support.js';
import { local } from './support/installed.js';

for (const mode of ['append order', 'arrival order'] as const) {
  const position = () => {
    let order = 0;
    return mode === 'append order' ? createCursorTextPosition() : createCursorTextPosition(() => order++);
  };
  test(`a shorter final at any position adds nothing, and the position never moves back (${mode})`, () => {
    const text = 'Child result, complete.';
    for (let cut = 0; cut <= text.length; cut++) {
      const streamed = position();
      streamed.append(text.slice(0, 5));
      streamed.append(text.slice(5));
      assert.equal(streamed.observe(text.slice(0, cut), true), undefined, `cut ${cut}`);
      assert.equal(streamed.observe(text, false), undefined, `cut ${cut}`);
      assert.deepEqual(streamed.observe(text + ' More.', false), { value: ' More.', replace: false }, `cut ${cut}`);
      assert.equal(streamed.length, text.length + ' More.'.length);
    }
  });
  // Item 4 and review 44 A: on divergence the first-arrived final stands, and an extension of it wins.
  test(`a contradicting first final publishes whole and stands, and only an extension of it publishes later (${mode})`, () => {
    for (const copy of ['Other result.', 'Child resulT', 'Child result, complete!']) {
      const streamed = position();
      streamed.append('Child result');
      streamed.append(', complete.');
      assert.deepEqual(streamed.observe(copy, true), { value: copy, replace: true }, copy);
      assert.equal(streamed.length, copy.length);
      assert.equal(streamed.observe('Child result, complete.', false), undefined, copy);
      assert.equal(streamed.later, 'Child result, complete.');
      assert.equal(streamed.observe(copy, false), undefined, copy);
      assert.deepEqual(streamed.observe(`${copy} More.`, false), { value: ' More.', replace: false }, copy);
      assert.equal(streamed.observe(copy, true), undefined, copy);
    }
  });
}

test('a joined position keeps its digest allowance through further appends and compares its full copy', () => {
  let order = 0;
  const left = createCursorTextPosition(() => order++);
  const right = createCursorTextPosition(() => order++);
  const large = 'a'.repeat(300_000);
  left.append(large);
  right.append(large);
  left.append('tail');
  left.join(right);
  for (let i = 0; i < 140_000; i++) left.append('b');
  const retained = new Set([...left.fragments, ...right.fragments].flatMap(span =>
    [span.digest, span.prefixes].filter((buffer): buffer is Buffer => buffer !== undefined)));
  const bytes = [...retained].reduce((sum, buffer) => sum + buffer.length, 32);
  assert(bytes <= 8 * 1024 * 1024);
  const full = large + large + 'tail' + 'b'.repeat(140_000);
  assert.deepEqual(left.observe(full + '!', true), { value: '!', replace: false });
});

test('a first divergent final replaces the digest table without retaining the old joined buffers', () => {
  let order = 0;
  const step = createCursorTextPosition(() => order++);
  const attached = createCursorTextPosition(() => order++);
  step.append('x');
  attached.append('y'.repeat(524_283));
  step.join(attached);
  const final = 'z'.repeat(524_285);
  assert.deepEqual(step.observe(final, true), { value: final, replace: true });
  assert.equal(step.observe(final, false), undefined);
  assert.deepEqual(attached.fragments.map(({ order, length }) => [order, length]), [[1, 524_283]]);
  const buffers = new Set([...step.fragments, ...attached.fragments].flatMap(({ digest, prefixes }) =>
    [digest, prefixes].filter((value): value is Buffer => value !== undefined)));
  const bytes = [...buffers].reduce((sum, buffer) => sum + buffer.length, step.fingerprint.length);
  assert(bytes <= 8 * 1024 * 1024, `retained ${bytes} digest bytes`);
});

test('a shorter terminal across the old budget boundary preserves a later full copy', () => {
  const position = createCursorTextPosition();
  const initial = 'a'.repeat(524_288);
  position.append(initial);
  position.append('bc');
  assert.equal(position.observe(initial + 'b', true), undefined);
  assert.equal(position.observe(initial + 'bc', false), undefined);
});

// Review 43 A's probe, through the installed executor: a shorter final Task suffix, at a fragment
// boundary or inside one, then a copy equal to the stream, publishes the stream once.
const task = { description: 'Inspect child', prompt: 'Read the offline fixture.' };
const childFinished = { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified', agentId: 'child-1', resultSuffix: 'done' } } as const;
const taskCall = { callId: 'task-1', modelCallId: 'main' };
const suffix = (resultSuffix: string) => ({ type: 'task', args: { ...task, agentId: 'child-1' },
  result: { ...childFinished, value: { ...childFinished.value, resultSuffix } } });
for (const [label, partials] of [['at a boundary', ['Child result', 'Child result, complete.']], ['inside a fragment', ['Child result, complete.']], ['past the digest budget', ['Child result' + ' word'.repeat(104_860)]]] as const) {
  test(`a shorter final Task suffix ${label}, then a copy equal to the stream, publishes the stream once`, async (t) => {
    const app = await local(t, async (send) => {
      for (const value of partials) await send({ ...taskCall, type: 'partial-tool-call', toolCall: suffix(value) } as never);
      await send({ ...taskCall, type: 'tool-call-completed', toolCall: suffix('Child result') } as never);
      await send({ ...taskCall, type: 'tool-call-completed', toolCall: suffix(partials[partials.length - 1]!) } as never);
      await send({ type: 'text-delta', text: 'Parent after.' } as never);
    });
    const session = await app.instance.adapter.createSession(app.input);
    const output = events(await collect(session.startTurn(turn).outputs));
    const child = output.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === 'child-1' ? [event.payload.delta] : []);
    assert.equal(child.join(''), partials[partials.length - 1]);
  });
}
