// ------------------------------------------------------------------------------------------------
//                plans.test.ts - OpenCode todos as turn plans and its plan agent as plan mode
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

/** One `todowrite` call as OpenCode 2.2.5 reports it (`packages/core/src/tool/plugin/todo.ts`): the new list is its result's metadata. */
function todoWrite(id: string, todos: readonly Readonly<{ content: string; status: string }>[], summary: string): readonly OpenCodeRecordedEvent[] {
  const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_todo_clear', id };
  return [
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'todowrite' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { todos }, executed: false } } },
    { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: summary }], metadata: { todos }, executed: false } } },
  ];
}

test('each todo list OpenCode reports becomes the turn plan, step for step', async () => {
  const harness = await createOpenCodeHarness({ events: ['todos-mcp-question-subagent'] });
  try {
    const session = await harness.createSession();
    const events = await runOpenCodeTurn(session, openCodeTurn('Plan, ask and delegate'), (request) =>
      request.requestKind === 'approval' ? select(request, 'once') : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' });
    const plans = ofType(events, 'turn.plan.updated').map((event) => event.payload.steps.map((step) => [step.text, step.status]));
    const texts = ['Create this todo list', 'Echo hello with spike', 'Fetch example.com', 'Ask for preferred color', 'Have explore locate the definition of add'];
    assert.equal(plans.length, 5);
    assert.deepEqual(plans[0], texts.map((text, index) => [text, index === 0 ? 'completed' : index === 1 ? 'in_progress' : 'pending']));
    assert.deepEqual(plans.at(-1), texts.map((text) => [text, 'completed']));
    assert.ok(ofType(events, 'item.completed').every((event) => event.payload.itemKind !== 'dynamic_tool_call'
      || event.payload.details?.toolName !== 'spike_echo_word'), 'the MCP tool is not mistaken for a native tool');
    const mcp = ofType(events, 'item.completed').map((event) => event.payload).find((item) => item.itemKind === 'mcp_tool_call');
    assert.deepEqual(mcp?.itemKind === 'mcp_tool_call' && mcp.details, { serverName: 'spike', toolName: 'echo_word' });
  } finally {
    await harness.dispose();
  }
});

test('a todo list OpenCode clears ("Todos cleared") replaces the turn plan with an empty one', async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...todoWrite('call_todo_one', [{ content: 'Write the probe file', status: 'in_progress' }], 'Todos updated: 0/1 completed, 1 in progress. In progress: "Write the probe file"'),
    ...todoWrite('call_todo_clear', [], 'Todos cleared'),
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Plan, then clear the plan'));
    const plans = ofType(events, 'turn.plan.updated').map((event) => event.payload.steps.map((step) => [step.text, step.status]));
    assert.deepEqual(plans, [[['Write the probe file', 'in_progress']], []]);
  } finally {
    await harness.dispose();
  }
});

test('plan mode runs OpenCode\'s own plan agent, offers its answer as the plan, and the next turn returns to OpenCode default', async () => {
  const harness = await createOpenCodeHarness({ events: ['plan-agent', 'native-turn'] });
  try {
    const session = await harness.createSession();
    const planned = await collectOpenCodeTurn(session, openCodeTurn('Plan a multiply function', '1', 'plan'));
    const artifacts = planned.outputs.flatMap((output) => output.kind === 'artifact' ? [output.candidate] : []);
    assert.equal(artifacts.length, 1);
    const recorded = '1. Add an exported `multiply(a: number, b: number)` function to `src/math.ts` that returns `a * b`.\n'
      + '2. Add `src/math.test.ts` using Node’s built-in test runner. Assert that `multiply(3, 4)` returns `12`, `multiply(-3, 4)` returns `-12`, and `multiply(3, 0)` returns `0`.\n'
      + '3. Run the test with a TypeScript-capable Node runtime and confirm all assertions pass.';
    const [artifact] = artifacts;
    assert.equal(artifact?.descriptor.kind, 'plan');
    assert.equal(artifact.source.kind === 'bytes' && Buffer.from(artifact.source.bytes).toString('utf8'), recorded);
    assert.equal(planned.events.at(-1)?.type, 'turn.completed');

    await runOpenCodeTurn(session, openCodeTurn('Now build it', '2'), (request) => select(request, 'once'));
    const selections = harness.requests().filter((entry) => entry.method === 'POST' && (entry.path.endsWith('/agent') || entry.path.endsWith('/prompt')))
      .map((entry) => [entry.path.replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body.agent ?? null]);
    assert.deepEqual(selections, [['agent', 'plan'], ['prompt', null], ['agent', 'build'], ['prompt', null]]);
  } finally {
    await harness.dispose();
  }
});
