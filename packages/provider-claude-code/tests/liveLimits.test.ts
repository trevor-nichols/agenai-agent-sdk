import { join } from 'node:path';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentInstanceId, parseAgentSessionId, type AgentEvent } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';
import { createScriptedClaudeSdk, type ClaudeCodeSdkFixture } from '@agen-ai/provider-claude-code/testing';

import { openTestInstance, openTestSession, runTestTurn, sessionConfiguration, temporaryDirectory, writeProbeClaude } from './support/harness.js';
import { collaborationNodes, editedRecording, type RecordedEvent } from './support/recordings.js';

const frame = (message: RecordedEvent): RecordedEvent => ({ kind: 'message', message });
const task = (subtype: string, taskId: string, extra: RecordedEvent = {}) => frame({
  type: 'system', subtype, task_id: taskId, run_id: `run-${taskId}`, ...extra,
});
const start = (id: string, extra: RecordedEvent = {}) => task('task_started', id, { task_type: 'local_agent', description: id, ...extra });
const finish = (id: string, extra: RecordedEvent = {}) => task('task_notification', id, { status: 'completed', ...extra });

function recordedTurn(insert: (recorded: RecordedEvent[]) => readonly RecordedEvent[]): ClaudeCodeSdkFixture {
  return editedRecording('subagents', (recorded) => {
    const prompt = recorded.find((event) => event.kind === 'client' && event.action === 'push_user')!;
    const init = recorded.find((event) => event.message?.subtype === 'init')!;
    const result = recorded.find((event) => event.message?.type === 'result')!;
    const added = insert(recorded).map((event) => ({ ...event, message: { ...event.message, session_id: init.message.session_id } }));
    return [prompt, init, ...added, result];
  });
}

async function throughRegistry(t: TestContext, fixture: ClaudeCodeSdkFixture) {
  const { instance, directory, diagnostics } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const { events } = await runTestTurn(session, 'Continue the work.', () => undefined);
  await session.close({ reason: 'shutdown' });
  return { events, diagnostics };
}

// The shared registry retains all published collaboration ids in its own 100-node graph.
async function throughDriver(t: TestContext, fixture: ClaudeCodeSdkFixture) {
  const directory = await temporaryDirectory(t);
  const sdk = createScriptedClaudeSdk([fixture]);
  const driver = createClaudeCodeProviderDriver({ sdk: async () => sdk as never,
    pathToClaudeCodeExecutable: await writeProbeClaude(directory), env: { PATH: '/usr/bin:/bin', HOME: directory, CLAUDE_CONFIG_DIR: join(directory, '.claude') } });
  const instance = await driver.materialize({ providerKey: driver.providerKey, instanceId: parseAgentInstanceId('claude-live-limits'), driverConfiguration: {} });
  t.after(async () => instance.dispose());
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('claude-live-limits-session'),
    workingDirectory: directory, configuration: sessionConfiguration, onBindingCreated: () => undefined });
  t.after(() => session.close({ reason: 'shutdown' }));
  const { events } = await runTestTurn(session, 'Continue the work.', () => undefined);
  return { events, session };
}

const outcome = (events: readonly AgentEvent[]) => events.find((event) => event.type === 'turn.completed')?.payload.outcome;
const failure = (events: readonly AgentEvent[]) => (events.find((event) => event.type === 'turn.completed')?.payload as { error?: { code?: string } } | undefined)?.error?.code;

test('100 completed background Bash tasks leave the next subagent visible', async (t) => {
  const fixture = recordedTurn((recorded) => {
    const shell = recorded.find((event) => event.message?.subtype === 'task_started' && event.message?.task_type === 'local_bash')!;
    const ended = recorded.find((event) => event.message?.subtype === 'task_notification' && event.message?.task_id === shell.message.task_id)!;
    const agent = recorded.find((event) => event.message?.subtype === 'task_started' && event.message?.task_type === 'local_agent')!;
    const shells = Array.from({ length: 100 }, (_, index) => {
      const native = { task_id: `bash-${index}`, run_id: `bash-run-${index}`, tool_use_id: `toolu_bash_${index}` };
      return [frame({ ...shell.message, ...native }), frame({ ...ended.message, ...native })];
    }).flat();
    return [...shells, agent];
  });
  const { events } = await throughRegistry(t, fixture);
  assert.deepEqual(collaborationNodes(events).map(({ title, status }) => [title, status]), [['reviewer', 'running']]);
  assert.equal(outcome(events), 'completed');
});

test('finished subagents release live child slots and recent runs still support inspection', async (t) => {
  const waves = Array.from({ length: 101 }, (_, index) => {
    const id = `child-${index}`;
    return [start(id, { parent_task_id: 'parent' }), finish(id)];
  }).flat();
  // After the first child aged out, a late completion for its run must not settle its replacement.
  const { events, session } = await throughDriver(t, recordedTurn(() => [start('parent'), ...waves,
    start('child-0', { parent_task_id: 'parent', run_id: 'new-child-run', description: 'Replacement child' }),
    finish('child-0'), finish('child-0', { run_id: 'new-child-run', summary: 'Replacement finished.' })]));
  const nodes = collaborationNodes(events);
  const parent = nodes.find(({ title }) => title === 'parent');
  const replacement = nodes.filter(({ title }) => title === 'Replacement child');
  assert.deepEqual(replacement.map(({ status, progress }) => [status, progress]), [
    ['running', 'Replacement child'], ['completed', 'Replacement finished.'],
  ]);
  assert.equal(replacement[0]!.parentCollaborationId, parent?.collaborationId);
  assert.notEqual(replacement[0]!.collaborationId, nodes.find(({ title }) => title === 'child-0')?.collaborationId);
  assert.equal(nodes.filter((node) => node.status === 'completed').length, 102);
  assert.equal(outcome(events), 'completed');

  const collaboration = session.collaboration;
  if (collaboration.kind !== 'supported') return assert.fail('collaboration inspection is supported');
  const inspect = (collaborationId: (typeof nodes)[number]['collaborationId']) =>
    collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId } });
  assert.deepEqual(await inspect(replacement[1]!.collaborationId), replacement[1]);
  await assert.rejects(async () => inspect(nodes[1]!.collaborationId), /not known to the session/u);
});

test('a 101st live subagent fails the turn visibly', async (t) => {
  const { events } = await throughRegistry(t, recordedTurn(() => Array.from({ length: 101 }, (_, index) => start(`agent-${index}`))));
  assert.equal(collaborationNodes(events).length, 100);
  assert.equal(outcome(events), 'failed');
  assert.equal(failure(events), 'claude_code_collaboration_capacity_exceeded');
});

test('a subagent beyond the graph depth fails the turn visibly', async (t) => {
  const { events } = await throughDriver(t, recordedTurn(() => Array.from({ length: 17 }, (_, index) =>
    start(`nested-${index}`, index === 0 ? {} : { parent_task_id: `nested-${index - 1}` }))));
  assert.deepEqual(collaborationNodes(events).map(({ title }) => title), Array.from({ length: 16 }, (_, index) => `nested-${index}`));
  assert.equal(outcome(events), 'failed');
  assert.equal(failure(events), 'claude_code_collaboration_capacity_exceeded');
});

type PlanCall = readonly [name: 'TaskCreate' | 'TaskUpdate' | 'TodoWrite', input: Record<string, unknown>];
const create = (id: number): PlanCall => ['TaskCreate', { subject: `Step ${id}`, description: `Do step ${id}.` }];
const complete = (id: number): PlanCall => ['TaskUpdate', { taskId: String(id), status: 'completed' }];

function planTurn(calls: readonly PlanCall[]): ClaudeCodeSdkFixture {
  return recordedTurn(() => calls.flatMap(([name, input], index) => {
    const id = `toolu_plan_${index}`;
    return [frame({ type: 'assistant', message: { id: `msg_plan_${index}`, role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } }),
      frame({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'OK' }] } })];
  }));
}

const plans = (events: readonly AgentEvent[]) => events.flatMap((event) => event.type === 'turn.plan.updated' ? [event.payload.steps] : []);

test('200 completed TaskCreate steps leave room for the next native task id', async (t) => {
  const calls = Array.from({ length: 201 }, (_, index) => [create(index + 1), complete(index + 1)]).flat();
  const { events } = await throughRegistry(t, planTurn(calls));
  const snapshots = plans(events);
  assert.deepEqual(snapshots.at(-2)?.at(-1), { stepId: 'task-201', text: 'Step 201', status: 'pending' });
  assert.deepEqual(snapshots.at(-1)?.at(-1), { stepId: 'task-201', text: 'Step 201', status: 'completed' });
  assert.equal(outcome(events), 'completed');
});

test('a live TaskCreate plan limit fails visibly after accepting a freed slot', async (t) => {
  const { events } = await throughRegistry(t, planTurn([
    ...Array.from({ length: 100 }, (_, index) => create(index + 1)), complete(1), create(101), create(102),
  ]));
  const snapshots = plans(events);
  assert.equal(snapshots.at(-1)?.length, 100);
  assert.deepEqual(snapshots.at(-1)?.at(-1), { stepId: 'task-101', text: 'Step 101', status: 'pending' });
  assert.equal(outcome(events), 'failed');
  assert.equal(failure(events), 'claude_code_plan_capacity_exceeded');
});

test('a TodoWrite snapshot keeps its live steps after a long completed history', async (t) => {
  const todos = Array.from({ length: 200 }, (_, index) => ({ content: `Finished ${index}`, status: 'completed' }));
  const { events } = await throughRegistry(t, planTurn([['TodoWrite', { todos: [...todos, { content: 'Still pending', status: 'pending' }] }]]));
  const steps = plans(events).at(-1);
  assert.equal(steps?.length, 100);
  assert.deepEqual(steps?.at(-1), { stepId: 'todo-201', text: 'Still pending', status: 'pending' });
  assert.equal(outcome(events), 'completed');
});

test('unknown message kinds emit one content-free diagnostic when itemization fills', async (t) => {
  const unknown = (index: number) => frame({ type: 'system', subtype: `unknown_fixture_${index}`, text: 'Do not include native text in diagnostics.' });
  const { events, diagnostics } = await throughRegistry(t, recordedTurn(() => [
    ...Array.from({ length: 64 }, (_, index) => unknown(index)), unknown(0), unknown(64), unknown(65), unknown(64),
  ]));
  const itemized = diagnostics.filter((item) => (item as { reasonCode: string }).reasonCode === 'claude_code_unknown_message_kind');
  const overflow = diagnostics.filter((item) => (item as { reasonCode: string }).reasonCode === 'claude_code_unknown_message_kinds_not_itemized');
  assert.equal(itemized.length, 64);
  assert.equal(overflow.length, 1);
  assert.doesNotMatch(JSON.stringify(overflow), /unknown_fixture_|Do not include native text/u);
  assert.equal(outcome(events), 'completed');
});
