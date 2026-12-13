// ------------------------------------------------------------------------------------------------
//                deltaReview.test.ts - Cursor file, child and durability observations
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import './support/isolatedHome.mjs';
import { NestedTaskUpdateSchema, type InteractionUpdate, type SDKToolUseMessage, type ToolCall } from '@cursor/sdk';
import { createScriptedCursorSdk, loadCursorFixture } from '../src/testing/index.js';
import { createCursorCaptureSanitizer } from '../scripts/capture-sanitization.js';
import { collect, events, fakeKey, open, sessionInput, turn } from './support.js';
import { local } from './support/installed.js';

const task = { callId: 'task-native', modelCallId: 'model-root' };
const child = { description: 'Review fixture', prompt: 'Review the fixture.', agentId: 'cursor-child' };
const taskStart = { ...task, type: 'tool-call-started', toolCall: { type: 'task', args: child } } satisfies InteractionUpdate;
const taskEnd = { ...task, type: 'tool-call-completed', toolCall: { type: 'task', args: child, result: {
  status: 'success', value: { agentId: child.agentId, isBackground: false, backgroundReason: 'unspecified',
    transcriptPath: '/workspace/child-transcript.jsonl' },
} } } satisfies InteractionUpdate;

test('the paid edit reports creation and streams the exact native diff', async () => {
  const fixture = await loadCursorFixture();
  const sdk = createScriptedCursorSdk(fixture);
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'file_change'
      && event.payload.details?.changes.some(({ path }) => path === 'output.txt'));
    assert(item?.type === 'item.completed' && item.payload.itemKind === 'file_change');
    assert.deepEqual(item.payload.details?.changes, [{ path: 'output.txt', changeKind: 'created' }]);
    const diff = output.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === item.payload.itemId
      && event.payload.streamKind === 'file_change_output' ? [event.payload.delta] : []).join('');
    assert.match(diff, /^--- \/dev\/null\n\+\+\+ b\/\/workspace\/output\.txt\n/u);
    assert.match(diff, /\+green/u);
  } finally { await registry.dispose(); }
});

test('native edits, writes and deletes preserve evidence for each file effect', async (t) => {
  const app = await local(t, async (send) => {
    const rename = 'diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n';
    const edit = '--- a/changed.txt\n+++ b/changed.txt\n@@ -1 +1 @@\n-old\n+new\n';
    const calls = [
      { type: 'edit', args: { path: 'new.txt' }, result: { status: 'success', value: { diffString: rename } } },
      { type: 'edit', args: { path: 'changed.txt' }, result: { status: 'success', value: { diffString: edit, linesAdded: 1, linesRemoved: 1 } } },
      { type: 'write', args: { path: 'overwritten.txt', fileText: '  requested\n', returnFileContentAfterWrite: true },
        result: { status: 'success', value: { path: 'overwritten.txt', fileContentAfterWrite: '  persisted\n', linesCreated: 1, fileSize: 12 } } },
      { type: 'delete', args: { path: 'deleted.txt' }, result: { status: 'success', value: { fileSize: 3 } } },
      { type: 'delete', args: { path: 'retained.txt' }, result: { status: 'error', error: { message: 'Permission denied' } } },
    ] satisfies ToolCall[];
    for (const [index, toolCall] of calls.entries()) await send({
      type: 'tool-call-completed', callId: `change-${index}`, modelCallId: 'model-root', toolCall,
    });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const items = output.flatMap((event) => event.type === 'item.completed' && event.payload.itemKind === 'file_change' ? [event.payload] : []);
  assert.deepEqual(items.map((item) => item.details?.changes.map(({ path, changeKind }) => [path, changeKind])), [
    [['new.txt', 'renamed'], ['old.txt', 'renamed']], [['changed.txt', 'modified']],
    [['overwritten.txt', 'unknown']], [['deleted.txt', 'deleted']], [['retained.txt', 'unknown']],
  ]);
  assert.deepEqual(items.map(({ status }) => status), ['completed', 'completed', 'completed', 'completed', 'failed']);
  assert.match(items[2]?.summary ?? '', /Lines written: 1\nFile size: 12/u);
  const contents = output.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'file_change_output'
    ? [event.payload.delta] : []);
  assert.match(contents.join(''), /rename from old\.txt\nrename to new\.txt\n/u);
  assert(contents.includes('  requested\n'));
  assert(contents.includes('  persisted\n'));
});

test('child reasoning and assistant deltas preserve exact chunks and stream attribution', async (t) => {
  const app = await local(t, async (send) => {
    await send(taskStart);
    for (const [type, text] of [
      ['thinking-delta', 'The'], ['thinking-delta', ' user'], ['thinking-delta', ' wants\n  '],
      ['text-delta', '  Final'], ['text-delta', ' answer.\n'],
    ] as const) await send({ ...task, type: 'tool-call-delta', taskUpdate: { type, text } });
    await send(taskEnd);
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.deepEqual(output.flatMap((event) => event.type === 'content.delta' ? [
    [event.payload.streamKind, event.payload.delta, event.providerRefs?.conversationId],
  ] : []), [
    ['reasoning_text', 'The', child.agentId], ['reasoning_text', ' user', child.agentId], ['reasoning_text', ' wants\n  ', child.agentId],
    ['assistant_text', '  Final', child.agentId], ['assistant_text', ' answer.\n', child.agentId],
  ]);
});

test('child transcript replays repeated text only at its missing native step position', async (t) => {
  const app = await local(t, async (send) => {
    await send(taskStart);
    for (const taskUpdate of [
      { type: 'step-started', stepId: 1 },
      { type: 'text-delta', text: 'Same words.' },
      { type: 'step-completed', stepId: 1, stepDurationMs: 1 },
    ] as const) await send({ ...task, type: 'tool-call-delta', taskUpdate });
    await send({ ...taskEnd, toolCall: { ...taskEnd.toolCall, result: { status: 'success', value: {
      ...taskEnd.toolCall.result.value,
      conversationSteps: [
        { assistantMessage: { text: 'Same words.' } },
        { thinkingMessage: { text: '  Checked twice.\n' } },
        { assistantMessage: { text: 'Same words.' } },
      ],
    } } } });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  assert.deepEqual(output.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.conversationId === child.agentId
    ? [[event.payload.streamKind, event.payload.delta]] : []),
  [['assistant_text', 'Same words.'], ['reasoning_text', '  Checked twice.\n'], ['assistant_text', 'Same words.']]);
});

test('an unknown status in the paid stream leaves the tool open for its known result', async () => {
  const fixture = await loadCursorFixture();
  const project = async (mutated: boolean) => {
    const rows = fixture.rows.filter(({ source }) => source === 'message').map((row) => {
      const value = row.payload;
      if (mutated && value && typeof value === 'object' && 'name' in value && value.name === 'shell'
        && 'status' in value && value.status === 'running') return { ...row, payload: { ...value, status: 'future_in_progress' } };
      return row;
    });
    const sdk = createScriptedCursorSdk({ ...fixture, rows });
    const { registry, instance } = await open({ sdk: async () => sdk });
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
      assert(item?.type === 'item.completed' && item.payload.itemKind === 'command_execution');
      return { native: sdk.calls.wire, status: item.payload.status, exitCode: item.payload.details?.exitCode,
        stdout: output.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === item.payload.itemId
          ? [event.payload.delta] : []).join(''), writes: sdk.calls.send };
    } finally { await registry.dispose(); }
  };
  const control = await project(false);
  const unknown = await project(true);
  assert.notDeepEqual(unknown.native, control.native);
  assert.deepEqual([unknown.status, unknown.exitCode, unknown.stdout, unknown.writes],
    ['completed', 0, 'cursor-smoke\n', control.writes]);
  assert.deepEqual([unknown.status, unknown.exitCode, unknown.stdout], [control.status, control.exitCode, control.stdout]);
});

for (const ordered of [false, true]) test(`tool mirrors retain independent payload and truncation in ${ordered ? 'ordered' : 'direct'} mode`, async () => {
  const fixture = await loadCursorFixture();
  const args = { command: 'printf native' };
  const callId = 'mirror-with-data';
  const partial = { type: 'tool_call', name: 'shell', status: 'running', call_id: callId, args,
    agent_id: fixture.agentId, run_id: fixture.result.id,
    result: { status: 'success', value: { stdout: 'native stdout\n', stderr: '', exitCode: 0, signal: '', executionTime: 1 } }, truncated: { args: true },
  } satisfies SDKToolUseMessage;
  const completion = { type: 'tool-call-completed', callId, modelCallId: 'model', toolCall: {
    type: 'shell', args, result: { status: 'success', value: {
      exitCode: 0, stdout: '', stderr: 'native stderr\n', executionTime: 1, signal: '',
    } },
  } } satisfies InteractionUpdate;
  const sdk = createScriptedCursorSdk({ ...fixture, rows: [
    { source: 'delta', payload: { type: 'tool-call-started', callId, modelCallId: 'model', toolCall: { type: 'shell', args } } },
    { source: 'message', payload: { ...partial, status: 'future_running' } },
    { source: 'delta', payload: completion },
  ] }, { ordered });
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const output = events(await collect(session.startTurn(turn).outputs));
    const item = output.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'command_execution');
    assert(item?.type === 'item.completed' && item.payload.itemKind === 'command_execution');
    assert.deepEqual([item.payload.status, item.payload.details?.exitCode], ['completed', 0]);
    const notice = output.find((event) => event.type === 'runtime.warning');
    assert.equal(notice?.payload.message, 'Cursor truncated native tool arguments.');
    assert.deepEqual(notice?.providerRefs, item.providerRefs);
    const chunks = output.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === item.payload.itemId ? [event.payload.delta] : []);
    assert.deepEqual(chunks, ['native stdout\n', 'native stderr\n']);
  } finally { await registry.dispose(); }
});

test('the installed SDK reports an in-memory checkpoint warning without failing the turn', async (t) => {
  const app = await local(t, async (send) => {
    await send({ type: 'text-delta', text: 'Output survived.' });
    throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = events(await collect(session.startTurn(turn).outputs));
  const warnings = output.flatMap((event) => event.type === 'runtime.warning' ? [event.payload] : []);
  assert.equal(output.find((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
  assert.deepEqual(warnings, [{
    code: 'cursor_checkpoint_unavailable',
    message: 'Local agent storage could not open its database, so this run is continuing in memory. Its checkpoint may be unavailable after the process exits.',
    context: { component: 'checkpoint', status: 'resume_unconfirmed' },
  }]);
});

test('a nested native Markdown plan links its candidate, plan item and child outcome', async (t) => {
  function plan(callId: string, body: string) {
    return { type: 'tool-call-completed', callId, modelCallId: 'model-root',
      toolCall: { type: 'createPlan', args: { plan: body }, result: { status: 'success', value: {} } },
    } satisfies InteractionUpdate;
  }
  const app = await local(t, async (send) => {
    await send(plan('root-plan', '# Root\n'));
    await send(taskStart);
    const nested = NestedTaskUpdateSchema.parse(plan('child-plan', '  # Child\n'));
    await send({ ...task, type: 'tool-call-delta', taskUpdate: nested });
    await send(taskEnd);
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = await collect(session.startTurn(turn).outputs);
  const artifacts = output.filter((entry) => entry.kind === 'artifact');
  assert.equal(artifacts.length, 2);
  const nativeChild = artifacts[1]!;
  assert(nativeChild.candidate.source.kind === 'bytes');
  assert.equal(Buffer.from(nativeChild.candidate.source.bytes).toString(), '  # Child\n');
  const observed = events(output);
  const planItem = observed.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'plan'
    && event.providerRefs?.conversationId === child.agentId);
  const reference = observed.find((event) => event.type === 'artifact.referenced'
    && event.payload.artifact.artifactId === nativeChild.candidate.descriptor.artifactId);
  assert.deepEqual({ refs: reference?.providerRefs, child: planItem?.providerRefs?.conversationId },
    { refs: planItem?.providerRefs, child: child.agentId });
  assert.equal(artifacts[0]?.providerRefs, undefined);
  assert.deepEqual(nativeChild.providerRefs, reference?.providerRefs);
  assert(reference?.providerRefs?.itemId);
  const terminal = observed.find((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed');
  assert.equal(terminal?.type === 'collaboration.updated' && terminal.payload.node.artifactIds?.[0],
    nativeChild.candidate.descriptor.artifactId);
});

test('native child media and file results retain their attribution', async (t) => {
  const app = await local(t, async (send) => {
    await send(taskStart);
    const calls = [
      { type: 'generateImage', args: { description: 'Make an icon' }, result: {
        status: 'success', value: { filePath: 'native-icon.png', imageData: '' },
      } },
      { type: 'recordScreen', args: { mode: 'SAVE_RECORDING' }, result: {
        status: 'success', value: { path: 'native-screen.mp4', recordingDurationMs: 900 },
      } },
      { type: 'edit', args: { path: 'child.txt' }, result: {
        status: 'success', value: { diffString: '--- /dev/null\n+++ b/child.txt\n@@ -0,0 +1 @@\n+child file\n' },
      } },
      { type: 'generateImage', args: { description: 'Make a private icon' }, result: {
        status: 'success', value: { filePath: `native-${fakeKey}.png`, imageData: '' },
      } },
    ] satisfies ToolCall[];
    for (const [index, toolCall] of calls.entries()) {
      const taskUpdate = NestedTaskUpdateSchema.parse({
        type: 'tool-call-completed', callId: `child-output-${index}`, modelCallId: 'model-child', toolCall,
      });
      await send({ ...task, type: 'tool-call-delta', taskUpdate });
    }
    await send(taskEnd);
  });
  const session = await app.instance.adapter.createSession(app.input);
  const output = await collect(session.startTurn(turn).outputs);
  const artifacts = output.filter((entry) => entry.kind === 'artifact');
  assert.deepEqual(artifacts.map((entry) => [entry.candidate.descriptor.kind, entry.providerRefs?.conversationId,
    entry.candidate.source.kind === 'file' && entry.candidate.source.filePath.split('/').at(-1)]), [
    ['image', child.agentId, 'native-icon.png'], ['file', child.agentId, 'native-screen.mp4'],
  ]);
  const observed = events(output);
  const refusal = observed.find((event) => event.type === 'runtime.warning');
  assert.equal(refusal?.payload.code, 'cursor_artifact_source_private');
  assert.equal(refusal?.providerRefs?.conversationId, child.agentId);
  assert(!JSON.stringify(output).includes(fakeKey));
  const file = observed.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'file_change');
  assert.equal(file?.providerRefs?.conversationId, child.agentId);
  assert(file?.type === 'item.completed' && file.payload.itemKind === 'file_change');
  assert.deepEqual(file.payload.details?.changes, [{ path: 'child.txt', changeKind: 'created' }]);
  assert(observed.some((event) => event.type === 'content.delta' && event.payload.itemId === file.payload.itemId &&
    event.providerRefs?.conversationId === child.agentId && event.payload.delta.endsWith('+child file\n')));
  const completed = observed.find((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed');
  assert(completed?.type === 'collaboration.updated');
  assert.deepEqual(new Set(completed.payload.node.artifactIds), new Set(artifacts.map(({ candidate }) => candidate.descriptor.artifactId)));
  const taskItem = observed.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'collaboration_tool_call');
  assert(taskItem?.type === 'item.completed');
  assert.equal(taskItem.payload.summary, '/workspace/child-transcript.jsonl');
});

test('capture sanitization removes private properties and stable identity and path prefixes', () => {
  const task = 'composer_call_recorded';
  const row = { apiKeyName: 'key owner', apiKey: 'fixture-credential', details: {
    prompt: 'Use /Users/operator/.cursor/settings.json or /private/tmp/record/home/project/.cursor/settings.json',
    url: 'file:///Users/operator?q=/Users/other and https://example.test/home/operator/project',
    note: '<timestamp>Friday, Nov 20, 2026, 10:29 AM (UTC-5)</timestamp>',
    callId: `agent-${task}`, output: `${task}: fixture-credential`,
  } };
  const stringify = () => JSON.stringify(row, createCursorCaptureSanitizer({ apiKey: 'fixture-credential', home: '/private/tmp/record/home' }));
  assert.equal(stringify(), stringify());
  assert.deepEqual(JSON.parse(stringify()), { details: {
    prompt: 'Use /home/fixture/.cursor/settings.json or /home/fixture/project/.cursor/settings.json',
    url: 'file:///home/fixture?q=/home/fixture and https://example.test/home/fixture/project',
    note: '<timestamp>[omitted]</timestamp>', callId: 'agent-composer_call_fixture0001',
    output: 'composer_call_fixture0001: [credential]',
  } });
});
