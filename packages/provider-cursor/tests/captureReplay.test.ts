// ------------------------------------------------------------------------------------------------
//                captureReplay.test.ts - Check public behavior using paid Cursor SDK observations
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { createScriptedCursorSdk, loadCursorFixture } from '../src/testing/index.js';
import { capturedNested, capturedSteer } from '../src/testing/fixtures/liveCursor142.js';
import { collect, definition, events, open, sessionInput, turn } from './support.js';
import { local } from './support/installed.js';

function assertNestedTranscript(observed: ReturnType<typeof events>) {
  const steps = capturedNested.rows.flatMap((row) => {
    if (row.source !== 'delta') return [];
    const outer = row.payload;
    const update = outer.type === 'tool-call-delta' ? outer.taskUpdate : outer;
    if (update.type !== 'tool-call-completed' || update.toolCall.type !== 'task') return [];
    const result = update.toolCall.result;
    return result?.status === 'success' && result.value.conversationSteps ? [result.value] : [];
  });
  assert.equal(steps.length, 2);
  for (const { agentId, conversationSteps } of steps) {
    assert(agentId && conversationSteps);
    const expected = conversationSteps.flatMap((step) => {
      assert(step && typeof step === 'object');
      if ('thinkingMessage' in step) return [['reasoning_text', Reflect.get(step.thinkingMessage as object, 'text')]];
      if ('assistantMessage' in step) return [['assistant_text', Reflect.get(step.assistantMessage as object, 'text')]];
      return [];
    });
    const actual = observed.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === agentId
      ? [[event.payload.streamKind, event.payload.delta]] : []);
    assert.deepEqual(actual, expected);
  }
}

test('the scripted model catalog recognizes Auto under the native default alias', async () => {
  const sdk = createScriptedCursorSdk(await loadCursorFixture(), { nativeCatalog: true });
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    assert.equal((await registry.checkReadiness(definition.instanceId)).status, 'ready');
    const catalog = await instance.configuration?.listConfiguration();
    const model = catalog?.fields.find(({ key }) => key === 'model');
    assert(model?.fieldKind === 'single_select');
    assert.equal(model.options.length, 11);
    assert.deepEqual(model.options.filter(({ optionId }) => optionId === 'tern-2' || optionId === 'cursor-default')
      .map(({ optionId, label }) => [optionId, label]), [
        ['cursor-default', 'Cursor default (Auto)'], ['tern-2', 'Tern 2'],
      ]);
    const fast = catalog?.fields.find(({ key }) => key === 'model-param.fast');
    assert(fast?.fieldKind === 'single_select');
    assert.deepEqual(fast.options.map(({ optionId }) => optionId), ['cursor-default', 'false', 'true']);
    await instance.adapter.createSession(sessionInput);
    assert.deepEqual(sdk.calls.create[0]?.model, { id: 'auto' });
  } finally { await registry.dispose(); }
});

for (const recording of ['plan', 'mcp', 'nested', 'cancel'] as const) test(`the paid ${recording} recording publishes native observations`, async () => {
  const fixture = await loadCursorFixture(recording);
  const sdk = createScriptedCursorSdk(fixture);
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = await collect(session.startTurn(turn).outputs);
    const observed = events(output);
    assert.equal(observed.find((event) => event.type === 'turn.completed')?.payload.outcome, recording === 'cancel' ? 'canceled' : 'completed');
    if (recording === 'plan') {
      const artifact = output.find((entry) => entry.kind === 'artifact');
      assert(artifact?.candidate.source.kind === 'bytes');
      assert.match(Buffer.from(artifact.candidate.source.bytes).toString(), /^# Check output\.txt\n\n## Current state/u);
    } else if (recording === 'mcp') {
      const tools = observed.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'mcp_tool_call'
        ? [event.payload.details?.toolName] : []);
      assert.equal(tools.length, 2);
      assert.match(tools.join(' '), /project_fixture/u);
      assert.match(tools.join(' '), /inline_fixture/u);
    } else if (recording === 'nested') {
      const nodes = observed.flatMap((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed'
        ? [event.payload.node] : []);
      assert.deepEqual(nodes.map(({ title }) => title), ['Read input.txt color', 'Nested reviewer orchestrator']);
      assert.equal(nodes[0]?.parentCollaborationId, nodes[1]?.collaborationId);
      assertNestedTranscript(observed);
    } else {
      assert(observed.some((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution' &&
        event.payload.status === 'canceled'));
    }
    assert.deepEqual(sdk.calls.wire, fixture.rows);
  } finally { await registry.dispose(); }
});

test('the installed SDK publishes every child transcript step from the paid Task results', async (t) => {
  const app = await local(t, async (send) => {
    for (const row of capturedNested.rows) if (row.source === 'delta') await send(row.payload);
  });
  const session = await app.instance.adapter.createSession(app.input);
  assertNestedTranscript(events(await collect(session.startTurn(turn).outputs)));
});

test('the paid steering sequence delivers its single append after native model work', { timeout: 10_000 }, async (t) => {
  const ready = Promise.withResolvers<void>();
  const steered = Promise.withResolvers<string>();
  t.after(() => steered.resolve(''));
  const app = await local(t, async (send) => {
    for (const row of capturedSteer.rows) {
      if (row.source !== 'delta') continue;
      await send(row.payload);
      if (row.payload.type === 'tool-call-started') {
        ready.resolve();
        await steered.promise;
      }
    }
  }, undefined, { async steer(text) { steered.resolve(text); return 'complete_delivered'; } });
  const session = await app.instance.adapter.createSession(app.input);
  const output = collect(session.startTurn(turn).outputs);
  await ready.promise;
  if (session.steering.kind !== 'supported') throw new Error('missing native steering');
  const text = 'After the tool, reply only SHELL-STEERED.';
  const result = session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text }] });
  assert.equal(await steered.promise, text);
  assert.equal((await result).status, 'delivered');
  assert.equal(events(await output).find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
});
