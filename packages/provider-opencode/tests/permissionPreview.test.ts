// ------------------------------------------------------------------------------------------------
//                permissionPreview.test.ts - OpenCode's decision-time context on the approval's subject
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { readOpenCodeRecording, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, select } from './support/harness.js';

function diffs(events: readonly AgentEvent[], itemId: string) {
  return events.flatMap((event) => event.type === 'content.delta' && event.payload.itemId === itemId
    && event.payload.streamKind === 'file_change_output' ? [event.payload.delta] : []).join('');
}

test('both recorded edit approvals show their native changes before answering and an unchanged result publishes no second diff', async () => {
  const recording = readOpenCodeRecording('native-turn');
  const harness = await createOpenCodeHarness({ events: [recording] });
  try {
    const decisions = ['always', 'once', 'reject'];
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Inspect and edit'), (request) => select(request, decisions.shift()!));
    const previews = recording.filter(({ event }) => event.type === 'permission.asked' && event.data.action === 'edit')
      .map(({ event }) => (event.data.metadata as { files: [{ file: string; patch: string }] }).files[0]);
    const shown = events.flatMap((event, index) => {
      if (event.type !== 'request.opened' || event.payload.request.requestKind !== 'approval' || event.payload.request.subject.kind !== 'file_change') return [];
      const { itemId } = event.payload.request.subject;
      const before = events.slice(0, index);
      const latest = before.findLast((entry) => (entry.type === 'item.started' || entry.type === 'item.updated') && entry.payload.itemId === itemId);
      const item = latest?.type === 'item.started' || latest?.type === 'item.updated' ? latest.payload : undefined;
      const completed = events.find((entry) => entry.type === 'item.completed' && entry.payload.itemId === itemId);
      return [{ changes: item?.itemKind === 'file_change' ? item.details?.changes : undefined, preview: diffs(before, itemId ?? ''),
        later: diffs(events.slice(index), itemId ?? ''), end: completed?.type === 'item.completed' ? completed.payload.status : undefined }];
    });
    assert.deepEqual(shown, previews.map(({ file, patch }, index) => ({
      changes: [{ path: file, changeKind: index === 0 ? 'modified' : 'created' }],
      preview: patch.replaceAll('/srv/agenai/workspace', harness.workspace), later: '', end: index === 0 ? 'completed' : 'failed',
    })));
  } finally {
    await harness.dispose();
  }
});

const native = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });

test('an edit approval for a write shows its proposal and a revised native result still publishes its own diff', async () => {
  const call = { id: 'call_proposal_revision', assistantMessageID: 'msg_proposal_revision' };
  const patch = '--- /dev/null\n+++ b/fresh.txt\n@@ -0,0 +1 @@\n+before formatting\n';
  const revised = '--- /dev/null\n+++ b/fresh.txt\n@@ -0,0 +1 @@\n+After formatting.\n';
  const requestID = 'per_proposal_revision';
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    native('session.tool.input.started', { ...call, name: 'write' }),
    native('session.tool.called', { ...call, input: { path: 'fresh.txt', content: 'before formatting\n' }, executed: false }),
    native('permission.asked', { id: requestID, action: 'edit', resources: ['fresh.txt'], save: ['*'],
      source: { type: 'tool', messageID: call.assistantMessageID, id: call.id }, metadata: { filepath: 'fresh.txt', diff: patch } }),
    native('permission.replied', { requestID, reply: 'once' }, `permission:${requestID}`),
    native('session.tool.success', { ...call, content: [{ type: 'text', text: 'Created file successfully: fresh.txt' }], executed: false,
      metadata: { files: [{ file: 'fresh.txt', status: 'added', patch: revised }] } }),
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Write and format'), (request) => select(request, 'once'));
    const index = events.findIndex((event) => event.type === 'request.opened');
    const opened = events[index];
    assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'approval'
      && opened.payload.request.subject.kind === 'file_change');
    const itemId = opened.payload.request.subject.itemId ?? '';
    assert.deepEqual([diffs(events.slice(0, index), itemId), diffs(events.slice(index), itemId)], [patch, revised]);
  } finally {
    await harness.dispose();
  }
});

const contexts = [
  ['read', { path: '/path/read' }, {}, ['/path/read']],
  ['list', { path: '/path/list' }, {}, ['/path/list']],
  ['glob', { pattern: '**/*.ts' }, {}, ['**/*.ts']],
  ['grep', { pattern: 'agent\\s+runtime' }, {}, ['agent\\s+runtime']],
  ['shell', { command: 'printf one && printf two' }, {}, ['printf one && printf two']],
  ['subagent', { agent: 'explore', description: 'Inspect the implementation' }, {}, ['explore', 'Inspect the implementation']],
  ['webfetch', {}, { url: 'https://example.com/reference' }, ['https://example.com/reference']],
  ['websearch', {}, { provider: 'opencode', query: 'agent runtime' }, ['agent runtime', 'opencode']],
  ['lsp', { operation: 'hover', path: 'src/main.ts', line: 7, character: 2 }, {}, ['hover', 'src/main.ts', '7:2']],
  ['external_directory', {}, { parentDir: '/path/parent' }, ['/path/parent']],
  ['doom_loop', {}, {}, ['This keeps the session running despite repeated failures.']],
  ['custom_plugin', {}, {}, []],
] as const;

test('the approval subject carries each TUI context field beyond the prompt resources', async () => {
  const body = contexts.flatMap(([action, input, metadata], index) => {
    const id = `call_context_${index}`;
    const requestID = `per_context_${index}`;
    const call = { id, assistantMessageID: 'msg_permission_context' };
    return [
      native('session.tool.input.started', { ...call, name: action }),
      native('session.tool.called', { ...call, input, executed: false }),
      ...(action === 'websearch' ? [native('session.tool.progress', { ...call, metadata: { provider: 'opencode', query: 'preliminary query' } })] : []),
      native('permission.asked', { id: requestID, action, resources: ['matched scope'], save: ['*'],
        metadata: action === 'websearch' ? { query: 'agent runtime' } : metadata,
        source: { type: 'tool', id, messageID: call.assistantMessageID } }),
      native('permission.replied', { requestID, reply: 'once' }, `permission:${requestID}`),
      native('session.tool.success', { ...call, content: [], executed: false }),
    ];
  });
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body)] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Run tools with approval'), (request) => select(request, 'once'));
    const got = events.flatMap((event, index) => {
      if (event.type !== 'request.opened' || event.payload.request.requestKind !== 'approval') return [];
      const { subject, options } = event.payload.request;
      assert.ok('itemId' in subject);
      // The call's stream holds a field's last characters while they could begin a credential (D56), so what precedes the
      // request is a beginning of the stream, and the whole stream is the fields in order.
      const text = (from: number, to: number) => events.slice(from, to).flatMap((entry) => entry.type === 'content.delta'
        && entry.payload.itemId === subject.itemId ? [entry.payload.delta] : []).join('');
      const [before, whole] = [text(0, index), text(0, events.length)];
      assert.ok(whole.startsWith(before), `${before} does not begin ${whole}`);
      return [[event.payload.request.prompt, options.map(({ optionId }) => optionId), whole]];
    });
    assert.deepEqual(got, contexts.map(([action,,, context]) => [`OpenCode asks for permission to use ${action}: matched scope`, ['once', 'always', 'reject'],
      context.join('')]));
  } finally {
    await harness.dispose();
  }
});

test('a display policy hiding an edit proposal marks its native patch field ahead of the approval', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] }, { options: {
    displayPolicy: (value, context) => context.field === 'content.file_change' ? undefined : value,
  } });
  try {
    const decisions = ['always', 'once', 'reject'];
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Inspect and edit'),
      (request) => select(request, decisions.shift()!));
    const changes = outputs.flatMap((output, index) => {
      if (output.kind !== 'event' || output.event.type !== 'request.opened'
        || output.event.payload.request.requestKind !== 'approval' || output.event.payload.request.subject.kind !== 'file_change') return [];
      const mark = outputs[index - 1];
      if (mark?.kind !== 'event' || mark.event.type !== 'runtime.warning') return [undefined];
      const details = mark.evidence?.data;
      const hidden = details && typeof details === 'object' && 'hidden' in details ? details.hidden : undefined;
      return [[mark.event.payload.code, mark.event.providerRefs?.requestId, output.event.providerRefs?.requestId, hidden,
        output.event.payload.request.options.map(({ optionId }) => optionId)]];
    });
    assert.deepEqual(changes, ['per_1eeb0027f0016NXzAZDDsJH8ZP', 'per_1eeb04dcc001Pu4nsv6uT3Ken1'].map((id) =>
      ['opencode_permission_display_altered', id, id, ['metadata.files[0].patch'], ['once', 'always', 'reject']]));
  } finally {
    await harness.dispose();
  }
});
