// ------------------------------------------------------------------------------------------------
//                cutOracle.test.ts - The cut-point oracle allows an open part exactly the text D56 holds (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { cutProblems } from './support/cutOracle.js';
import { runCut, type CutRun } from './support/cutPoints.js';
import { OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION } from './support/harness.js';

/** The run's outputs with the last `count` characters of the carried subagent part's text taken away. */
function withoutCarriedTail(outputs: readonly AgentProviderOutput[], count: number): Readonly<{ outputs: AgentProviderOutput[]; removed: string }> {
  const index = outputs.findLastIndex((output) => output.kind === 'event' && output.event.type === 'content.delta'
    && output.event.providerRefs?.conversationId !== OPENCODE_TEST_SESSION && output.event.payload.streamKind === 'assistant_text');
  const output = outputs[index];
  assert.ok(output?.kind === 'event' && output.event.type === 'content.delta' && output.event.payload.delta.length > count);
  const { delta } = output.event.payload;
  const shortened = { ...output, event: { ...output.event, payload: { ...output.event.payload, delta: delta.slice(0, -count) } } } as AgentProviderOutput;
  return { outputs: outputs.map((entry, at) => (at === index ? shortened : entry)), removed: delta.slice(-count) };
}

test('a carried part may lack exactly the run D56 holds for a value the run protects, and nothing else', { timeout: 120_000 }, async () => {
  const name = 'todos-mcp-question-subagent';
  const events = readOpenCodeRecording(name);
  // The root's execution ends by an interrupt while its subagent's text part is still open, so that part is carried. It
  // ends with a backtick (`src/math.ts:1``), which no value the run protects holds (a server password is base64url, its
  // `Basic` token base64, the test key `sk-…`): the run never holds that part's end, whatever its passwords are.
  const cut = 87;
  const run = await runCut(name, events, cut, 'interrupt');
  assert.equal(run.carries, true);
  const problems = (candidate: CutRun) => cutProblems(events, cut, candidate, 'cut').problems;
  assert.deepEqual(problems(run), []);

  const ordinary = withoutCarriedTail(run.outputs, 3);
  assert.equal(ordinary.removed, ':1`');
  assert.equal(problems({ ...run, outputs: ordinary.outputs }).length, 1, `losing ${JSON.stringify(ordinary.removed)} is a problem`);

  const last = withoutCarriedTail(run.outputs, 1);
  assert.equal(last.removed, '`');
  assert.equal(problems({ ...run, outputs: last.outputs }).length, 1);
  const held = { ...run, outputs: last.outputs, protectedValues: [...run.protectedValues, `${last.removed}${'q'.repeat(40)}`] };
  assert.deepEqual(problems(held), []);
});

test('a part the caller leaves while it is all a run from inside a value the run protects may lack all of it, its start waiting '
  + 'for D56 rule (4), and nothing else', { timeout: 120_000 }, async () => {
  // model-variant's second answer, `OK`, lies inside a random server password's first half about one run in 200, and the
  // caller then leaves with none of it: here it is a run from inside the test key's first half, held on every run.
  const inside = OPENCODE_TEST_KEY.slice(3, 16);
  const events = readOpenCodeRecording('model-variant').map((entry) => {
    const { data } = entry.event;
    if (data.delta === 'OK') return { ...entry, event: { ...entry.event, data: { ...data, delta: inside } } };
    return entry.event.type === 'session.text.ended' && data.text === 'OK' ? { ...entry, event: { ...entry.event, data: { ...data, text: inside } } } : entry;
  });
  const cut = events.findIndex((entry) => entry.event.data.delta === inside);
  const run = await runCut('model-variant', events, cut, 'cancel');
  const text = run.outputs.flatMap((output) => (output.kind === 'event' && output.event.type === 'content.delta' ? [output.event.payload.delta] : [])).join('');
  assert.equal(text, 'Hi again!');
  const problems = (candidate: CutRun) => cutProblems(events, cut, candidate, 'cut').problems;
  assert.deepEqual(problems(run), []);
  assert.equal(problems({ ...run, protectedValues: run.protectedValues.filter((value) => value !== OPENCODE_TEST_KEY) }).length, 1);
});
