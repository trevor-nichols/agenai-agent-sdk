import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import { codexSessionInput } from './support/codexHarness.js';
import { withRawPlantingInstance } from './support/displayPlanting.js';
import { providerOutputIterator, settleWithin } from './support/providerExecutionReader.js';

import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { CHILD, SPAWNING_TURN, at, childDelta, childMessage, childText, eventsOf, playStarts, receipt } from './support/turnStartScript.js';

const TURN = 'turn-publication';
const CHILD_TURN = 'turn-child-start';
const spawn = (threadId: string) => at(threadId, TURN, 'item/completed', { item: {
  type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'spawn', status: 'completed',
  senderThreadId: threadId, receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: 'running' } },
} });

async function run(messages: (thread: string) => ReturnType<typeof at>[]) {
  const [turn] = await playStarts([({ id, threadId }) => [receipt(id, TURN), turnStarted(threadId, TURN), ...messages(threadId), turnCompleted(threadId, TURN)]]);
  assert.equal(turn!.error, undefined);
  return turn!;
}

const one = async (messages: Parameters<typeof run>[0]) => eventsOf(await run(messages));

test('idle and startup child output share one arrival order around the next turn receipt', async () => {
  const turns = await playStarts([SPAWNING_TURN('first '), ({ id, threadId }) => [
    childDelta('newer'), receipt(id, TURN), turnStarted(threadId, TURN), childMessage('item/completed', 'first older newer'), turnCompleted(threadId, TURN),
  ]], [], { duringModeList: [childDelta('older ')] });
  assert.deepEqual(turns.map((turn) => turn.error), [undefined, undefined]);
  assert.deepEqual(eventsOf(turns[1]!).flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []), ['older ', 'newer']);
  assert.equal(childText(turns), 'first older newer');
});

test('a frame waiting for child attribution keeps its place before a later parent frame', async () => {
  const events = await one((thread) => [
    childMessage('item/started', ''), childDelta('first child'),
    at(thread, TURN, 'item/agentMessage/delta', { itemId: 'root-message', delta: 'later parent' }),
    spawn(thread), childDelta('final child'),
  ]);
  const deltas = events.flatMap((event) => event.type === 'content.delta' ? [[event.providerRefs?.itemId, event.payload.delta] as const] : []);
  // The planted instance holds a text's tail that could begin one of its secrets; what was held follows in its own channel.
  const text = (itemId: string) => deltas.filter(([id]) => id === itemId).map(([, delta]) => delta).join('');
  const first = (itemId: string, start: string) => deltas.findIndex(([id, delta]) => id === itemId && delta.startsWith(start));
  assert.deepEqual({ child: text('child-message-start'), root: text('root-message') }, { child: 'first childfinal child', root: 'later parent' });
  assert.ok(first('child-message-start', 'first') < first('root-message', 'later') && first('root-message', 'later') < first('child-message-start', 'final'));
});

test('two native command bursts retain every piece and their interleaved arrival order', async () => {
  const commandIds = ['command-a', 'command-b'];
  const messages = Array.from({ length: 8_400 }, (_, index) => commandIds.map((id) => [id, `${index}\n`] as const)).flat();
  const events = await one((thread) => [
    ...commandIds.map((id) => at(thread, TURN, 'item/started', { item: { id, type: 'commandExecution', status: 'inProgress', command: 'printf line' } })),
    ...messages.map(([itemId, delta]) => at(thread, TURN, 'item/commandExecution/outputDelta', { itemId, delta })),
  ]);
  const published = events.flatMap((event) => event.type === 'content.delta' ? [[event.providerRefs?.itemId, event.payload.delta]] : []);
  assert.equal(published.length, 16_800);
  assert.deepEqual(published, messages);
});

test('read abort ends the reader at once, and the accepted stdout tail still carries the already-arrived native terminal: Codex gets no interrupt', async () => {
  let releaseTail: (() => void) | undefined;
  let interrupts = 0;
  await withRawPlantingInstance({ react(message, process) {
    if ('method' in message && message.method === 'turn/interrupt') interrupts += 1;
    if (!('method' in message && 'id' in message) || message.method !== 'turn/start') return undefined;
    const thread = String(message.params?.threadId);
    const tail = [
      at(thread, TURN, 'item/started', { item: { id: 'cmd', type: 'commandExecution', status: 'inProgress', command: 'printf line' } }),
      ...Array.from({ length: 300 }, (_, index) => at(thread, TURN, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: `${index}\n` })),
      at(thread, TURN, 'item/completed', { item: { id: 'cmd', type: 'commandExecution', status: 'completed', durationMs: 17, exitCode: 0 } }),
      turnCompleted(thread, TURN)];
    releaseTail = () => { for (const frame of tail) process.push(frame); };
    return [receipt(message.id, TURN), turnStarted(thread, TURN)];
  } }, async (harness) => {
    const { sessionId, configuration, workingDirectory } = codexSessionInput(harness);
    const session = await harness.instance.adapter.createSession({ sessionId, configuration, workingDirectory, onBindingCreated: () => undefined });
    try {
      const controller = new AbortController();
      const reader = providerOutputIterator(session.startTurn({ turnId: parseAgentTurnId('cut-abort-turn'), interactionMode: 'default',
        parts: [{ type: 'text', text: 'Continue.' }], signal: controller.signal }).outputs);
      const first = await settleWithin(reader.next(), 'the provider to publish its start');
      assert.ok(!first.done && first.value.kind === 'event' && first.value.event.type === 'turn.started');
      assert.ok(releaseTail);
      releaseTail();
      controller.abort();
      // The aborted reader receives nothing more, the tail behind its abort included.
      await assert.rejects(settleWithin(reader.next(), 'the aborted read'), { name: 'AbortError' });
    } finally {
      await session.close({ reason: 'other' });
    }
  });
  assert.equal(interrupts, 0);
});

for (const altered of ['status', 'type'] as const) {
  test(`a known command keeps its divergent completion text when only the native ${altered} is unknown`, async () => {
    const events = await one((thread) => [
      at(thread, TURN, 'item/started', { item: { id: 'cmd', type: 'commandExecution', status: 'inProgress', command: 'printf line' } }),
      at(thread, TURN, 'item/commandExecution/outputDelta', { itemId: 'cmd', delta: 'stderr\n' }),
      at(thread, TURN, 'item/completed', { item: { id: 'cmd', type: 'commandExecution', status: 'completed',
        aggregatedOutput: 'stdout\nextra\nstderr\n', exitCode: 0, durationMs: 17, [altered]: 'futureValue' } }),
    ]);
    const index = events.findIndex((event) => event.type === 'item.completed' && event.payload.finalContent !== undefined);
    const event = events[index];
    assert.ok(event?.type === 'item.completed');
    assert.equal(event.payload.itemKind, 'command_execution');
    if (altered === 'type') assert.equal(event.payload.status, 'completed');
    else {
      const live = events.slice(0, index).find((candidate) => candidate.type === 'item.updated' && candidate.payload.itemId === event.payload.itemId);
      assert.ok(live?.type === 'item.updated');
      assert.equal(live.payload.status, 'unknown');
      assert.equal('finalContent' in live.payload, false);
    }
    assert.deepEqual(event.payload.finalContent, [{ streamKind: 'command_output', chunkIndex: 0, text: 'stdout\nextra\nstderr\n' }]);
  });
}

test('the child terminal settles its open item and collaboration from its own failure evidence', async () => {
  const events = await one((thread) => [
    spawn(thread), turnStarted(CHILD, CHILD_TURN), childMessage('item/started', ''), childDelta('child work'),
    { method: 'turn/completed', params: { threadId: CHILD, turn: { id: CHILD_TURN, status: 'failed', error: { message: 'Child task failed.' } } } },
  ]);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' && event.providerRefs?.conversationId === CHILD ? [event.payload.status] : []), ['failed']);
  const terminal = events.find((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'failed');
  assert.ok(terminal?.type === 'collaboration.updated' && terminal.payload.node.outcome?.kind === 'failed');
  assert.equal(terminal.payload.node.outcome.error.message, 'Child task failed.');
  assert.deepEqual(terminal.providerRefs, { conversationId: CHILD, turnId: CHILD_TURN });
  assert.equal(events.find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
});

test('an over-limit child error keeps its own outcome and permits the parent terminal', async () => {
  const progress = 'x'.repeat(1_999);
  const message = `${progress}💡`;
  const events = await one((thread) => [
    spawn(thread), turnStarted(CHILD, CHILD_TURN),
    { method: 'turn/completed', params: { threadId: CHILD, turn: { id: CHILD_TURN, status: 'failed', error: { message } } } },
  ]);
  const failed = events.find((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'failed');
  assert.ok(failed?.type === 'collaboration.updated' && failed.payload.node.outcome?.kind === 'failed');
  assert.equal(failed.payload.node.progress, progress);
  assert.equal(failed.payload.node.outcome.error.message, message);
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'turn.completed' && terminal.payload.outcome === 'completed');
});

test('child aggregate plan and diff are published with child references while the root plan stays independent', async () => {
  const diff = 'diff --git a/child.txt b/child.txt\n--- a/child.txt\n+++ b/child.txt\n@@ -1 +1 @@\n-old\n+new\n';
  const turn = await run((thread) => [
    at(thread, TURN, 'turn/plan/updated', { explanation: 'Root plan', plan: [{ step: 'Root step', status: 'pending' }] }),
    at(CHILD, CHILD_TURN, 'turn/plan/updated', { explanation: 'Child plan', plan: [{ step: 'Test child', status: 'inProgress' }] }),
    at(CHILD, CHILD_TURN, 'turn/diff/updated', { diff }), spawn(thread),
  ]);
  const events = eventsOf(turn);
  assert.deepEqual(events.flatMap((event) => event.type === 'turn.plan.updated' ? [event.payload.explanation] : []), ['Root plan']);
  assert.equal(events.some((event) => event.type === 'turn.diff.updated'), false);
  assert.deepEqual(events.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === CHILD
    ? [[event.providerRefs.turnId, event.payload.streamKind, event.payload.delta]] : []), [
    [CHILD_TURN, 'plan_text', 'Child plan\n- [~] Test child'],
  ]);
  assert.deepEqual(events.flatMap((event) => event.type === 'item.completed' && event.providerRefs?.conversationId === CHILD
    ? [event.payload.itemKind] : []), ['plan']);
  const reference = events.find((event) => event.type === 'artifact.referenced');
  const output = turn.outputs.find((event) => event.kind === 'artifact');
  assert.ok(reference?.type === 'artifact.referenced' && output?.kind === 'artifact');
  assert.deepEqual(reference.providerRefs, { conversationId: CHILD, turnId: CHILD_TURN });
  assert.equal(reference.payload.artifact.artifactId, output.candidate.descriptor.artifactId);
  assert.equal(reference.payload.artifact.kind, 'diff');
  assert.ok(output.candidate.source.kind === 'bytes');
  assert.equal(Buffer.from(output.candidate.source.bytes).toString(), diff);
});

const PREFIX = 'test-placeholder\n';
const SUFFIX = 'synthetic-key-tail';
const SECRET = PREFIX + SUFFIX;

for (const completion of [false, true]) {
  test(`a patch revision resolves the earlier tail before publishing when it arrives as ${completion ? 'a completed item' : 'a live snapshot'}`, async () => {
    for (const match of [false, true]) {
      const revision = match ? `${SUFFIX}\n` : 'applied diff\n';
      const changes = (diff: string) => [{ path: 'example.txt', kind: { type: 'add' }, diff }];
      const [turn] = await playStarts([({ id, threadId }) => [
        receipt(id, TURN), turnStarted(threadId, TURN),
        at(threadId, TURN, 'item/fileChange/patchUpdated', { itemId: 'patch', changes: changes(`preview\n${PREFIX}`) }),
        completion ? at(threadId, TURN, 'item/completed', { item: { id: 'patch', type: 'fileChange', status: 'completed', changes: changes(revision) } })
          : at(threadId, TURN, 'item/fileChange/patchUpdated', { itemId: 'patch', changes: changes(revision) }),
        turnCompleted(threadId, TURN),
      ]], [], { env: { CODEX_ACCESS_TOKEN: SECRET } });
      assert.equal(turn!.error, undefined);
      const patch = eventsOf(turn!).flatMap((event) => event.type === 'content.delta' && event.providerRefs?.itemId === 'patch' ? [event.payload.delta] : []);
      assert.deepEqual(patch, match ? ['preview\n', '[REDACTED]', '\n'] : ['preview\n', PREFIX, 'applied diff\n']);
    }
  });
}

test('a child whose spawn never arrives keeps its item and credential hold across a parent boundary at every split', async () => {
  const key = 'bedrock-access-secret-synthetic-0123456789abcdef';
  for (let cut = 1; cut < key.length; cut++) {
    const turns = await playStarts([({ id, threadId }) => [
      receipt(id, 'root-first'), turnStarted(threadId, 'root-first'),
      childMessage('item/started', ''), childDelta(`x ${key.slice(0, cut)}`), turnCompleted(threadId, 'root-first'),
    ], ({ id, threadId }) => [
      receipt(id, 'root-second'), turnStarted(threadId, 'root-second'), childDelta(`${key.slice(cut)} y`),
      childMessage('item/completed', `x ${key} y`), turnCompleted(threadId, 'root-second'),
    ]], [], { env: { AWS_SECRET_ACCESS_KEY: key } });
    assert.deepEqual(turns.map((turn) => turn.error), [undefined, undefined], `cut ${cut}`);
    assert.equal(childText(turns.slice(0, 1)), 'x ', `cut ${cut}`);
    assert.equal(childText(turns), 'x [REDACTED] y', `cut ${cut}`);
    const childCompletions = (index: number) => eventsOf(turns[index]!).flatMap((event) =>
      event.type === 'item.completed' && event.providerRefs?.conversationId === CHILD ? [event.payload.status] : []);
    assert.deepEqual(childCompletions(0), [], `cut ${cut}`);
    assert.deepEqual(childCompletions(1), ['completed'], `cut ${cut}`);
  }
});
