// ------------------------------------------------------------------------------------------------
//                fileChanges.test.ts - What OpenCode's file tools report they changed, as file changes, through the driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import {
  createOpenCodeHarness,
  ofType,
  openCodeSyntheticTurn,
  openCodeTurn,
  OPENCODE_TEST_SESSION,
  runOpenCodeTurn,
  select,
} from './support/harness.js';

type Json = Readonly<Record<string, unknown>>;
const call = (id: string) => ({ sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_file_changes', id });

/** OpenCode's `edit` permission for the call, previewing its files as `write` does (`metadata.files`), and its record of the reply. */
function asked(id: string, preview: Json): readonly OpenCodeRecordedEvent[] {
  const files = Array.isArray(preview.files) ? preview.files as readonly Json[] : [];
  return [
    { event: { type: 'permission.asked', data: { id: `per_${id}`, sessionID: OPENCODE_TEST_SESSION, action: 'edit', resources: files.map((file) => file.file),
      save: ['*'], metadata: preview, source: { type: 'tool', messageID: 'msg_file_changes', id } } } },
    { gate: `permission:per_${id}`, event: { type: 'permission.replied', data: { sessionID: OPENCODE_TEST_SESSION, requestID: `per_${id}`, reply: 'once' } } },
  ];
}

/** One tool call ending as OpenCode 2.2.5 ends it: `success` with its content and metadata, or `failed` with neither. */
function toolCall(id: string, name: string, input: Json, ending: Readonly<{ text: string; metadata?: Json }> | 'failed',
  preview?: Json): readonly OpenCodeRecordedEvent[] {
  return [
    { event: { type: 'session.tool.input.started', data: { ...call(id), name } } },
    { event: { type: 'session.tool.called', data: { ...call(id), input, executed: false } } },
    ...(preview ? asked(id, preview) : []),
    ending === 'failed'
      ? { event: { type: 'session.tool.failed', data: { ...call(id), error: { type: 'tool.failure', message: 'Unable to apply patch' }, executed: false } } }
      : { event: { type: 'session.tool.success', data: { ...call(id), content: [{ type: 'text', text: ending.text }],
        ...(ending.metadata ? { metadata: ending.metadata } : {}), executed: false } } },
  ];
}

/** Each file change the turn completed, with the native diff streamed on it before it completed. */
async function fileItems(calls: readonly OpenCodeRecordedEvent[]) {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(calls)] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Change the files'), (request) => select(request, 'once'));
    const diffs = new Map<string, string>();
    const completed = new Set<string>();
    for (const event of events) {
      if (event.type === 'item.completed') completed.add(event.payload.itemId);
      if (event.type !== 'content.delta' || event.payload.streamKind !== 'file_change_output') continue;
      assert.ok(!completed.has(event.payload.itemId), 'a diff streamed after its item completed');
      diffs.set(event.payload.itemId, (diffs.get(event.payload.itemId) ?? '') + event.payload.delta);
    }
    return ofType(events, 'item.completed').map((event) => event.payload).flatMap((item) => (item.itemKind === 'file_change'
      ? [{ status: item.status, changes: item.details?.changes ?? [], diff: diffs.get(item.itemId) ?? '' }] : []));
  } finally {
    await harness.dispose();
  }
}

async function fileChanges(calls: readonly OpenCodeRecordedEvent[]) {
  return (await fileItems(calls)).map((item) => [item.status, item.changes]);
}

/** A diff as OpenCode writes one (`createTwoFilesPatch` of the file against itself), from its first hunk on. */
const diff = (file: string, hunks: string) =>
  `Index: /home/example/project/${file}\n===================================================================\n--- /home/example/project/${file}\n`
  + `+++ /home/example/project/${file}\n${hunks}`;
const FRESH = diff('fresh.md', '@@ -0,0 +1,1 @@\n+hello\n');
const NOTES = diff('notes.md', '@@ -0,0 +1,1 @@\n+hello\n');
const LONG_EDIT = diff('src/math.ts', `@@ -1,1 +1,1 @@\n-${'a'.repeat(5_000)}\n+${'b'.repeat(5_000)}\n`);
const ADDED = diff('created.txt', '@@ -0,0 +1,1 @@\n+created\n');
const DELETED = diff('gone.txt', '@@ -1,1 +0,0 @@\n-gone\n');
const TWICE = diff('twice.txt', '@@ -1,1 +1,1 @@\n-a\n+c\n');
const BARE = '*** Begin Patch\n*** Update File: bare.txt\n@@\n-before\n+after\n*** End Patch';
const CHANGELOG = diff('CHANGELOG.md', '@@ -0,0 +1,1 @@\n+# Changes\n');
const RACED = diff('raced.md', '@@ -0,0 +1,1 @@\n+hello\n');
const CHILD = 'ses_file_changes_child0001';

test('a write\'s kind and diff come from the permission OpenCode asked for it, which previews the file; a result outranks it', async () => {
  // OpenCode formats an edited file after the write, so its result's diff can differ from the preview it asked with (edit.ts).
  const proposed = diff('src/main.ts', '@@ -1,1 +1,1 @@\n-let a = 1\n+const a = 1\n');
  const formatted = diff('src/main.ts', '@@ -1,1 +1,1 @@\n-let a = 1\n+const a = 1;\n');
  assert.deepEqual(await fileItems([
    ...toolCall('call_write_new', 'write', { path: 'fresh.md', content: 'hello\n' }, { text: 'Created file successfully: fresh.md' },
      { files: [{ file: 'fresh.md', patch: FRESH, additions: 1, deletions: 0, status: 'added' }] }),
    // However OpenCode words a write's result, the file its permission previewed as added was created.
    ...toolCall('call_write_reworded', 'write', { path: 'notes.md', content: 'hello\n' }, { text: 'Saved notes.md' },
      { files: [{ file: 'notes.md', patch: NOTES, additions: 1, deletions: 0, status: 'added' }] }),
    // The file appeared between OpenCode's preview and its write: the write's own result is the later evidence.
    ...toolCall('call_write_raced', 'write', { path: 'raced.md', content: 'hello\n' }, { text: 'Wrote file successfully: raced.md' },
      { files: [{ file: 'raced.md', patch: RACED, additions: 1, deletions: 0, status: 'added' }] }),
    ...toolCall('call_edit_formatted', 'edit', { path: 'src/main.ts', oldString: 'let', newString: 'const' }, { text: 'Edited src/main.ts (1 replacement)',
      metadata: { files: [{ file: 'src/main.ts', patch: formatted, additions: 1, deletions: 1, status: 'modified' }] } },
    { files: [{ file: 'src/main.ts', patch: proposed, additions: 1, deletions: 1, status: 'modified' }] }),
    // A subagent's write asks on a subject of its own, which ends when OpenCode reports the subagent's call succeeded.
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Write the changelog' } } },
    { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
    { event: { type: 'permission.asked', data: { id: 'per_child_write', sessionID: CHILD, action: 'edit', resources: ['CHANGELOG.md'], save: ['*'],
      metadata: { files: [{ file: 'CHANGELOG.md', patch: CHANGELOG, additions: 1, deletions: 0, status: 'added' }] },
      source: { type: 'tool', messageID: 'msg_child_write', id: 'call_child_write' } } } },
    { gate: 'permission:per_child_write', event: { type: 'permission.replied', data: { sessionID: CHILD, requestID: 'per_child_write', reply: 'once' } } },
    { event: { type: 'session.tool.success', data: { sessionID: CHILD, assistantMessageID: 'msg_child_write', id: 'call_child_write',
      content: [{ type: 'text', text: 'Created file successfully: CHANGELOG.md' }], executed: false } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
  ]), [
    { status: 'completed', changes: [{ path: 'fresh.md', changeKind: 'created' }], diff: FRESH },
    { status: 'completed', changes: [{ path: 'notes.md', changeKind: 'created' }], diff: NOTES },
    { status: 'completed', changes: [{ path: 'raced.md', changeKind: 'modified' }], diff: RACED },
    { status: 'completed', changes: [{ path: 'src/main.ts', changeKind: 'modified' }], diff: proposed + formatted },
    { status: 'completed', changes: [{ path: 'CHANGELOG.md', changeKind: 'created' }], diff: CHANGELOG },
  ]);
});

test('an edit\'s and a patch\'s kinds and diffs come from OpenCode\'s result, and no other tool\'s name is evidence', async () => {
  assert.deepEqual(await fileItems([
    ...toolCall('call_edit', 'edit', { path: 'src/math.ts', oldString: 'a', newString: 'b' }, { text: 'Edited src/math.ts (1 replacement)',
      metadata: { files: [{ file: 'src/math.ts', patch: LONG_EDIT, additions: 1, deletions: 1, status: 'modified' }] } }),
    ...toolCall('call_patch', 'patch', { patchText: '*** Begin Patch\n*** Add File: created.txt\n+created\n*** Delete File: gone.txt\n*** End Patch' },
      { text: 'Success. Updated the following files:\nA created.txt\nD gone.txt', metadata: { files: [
        { file: 'created.txt', patch: ADDED, additions: 1, deletions: 0, status: 'added' },
        { file: 'gone.txt', patch: DELETED, additions: 0, deletions: 1, status: 'deleted' }] } }),
    // A patch updating one file twice lists it twice (patch.ts), both against its final text; the first is the whole change.
    ...toolCall('call_patch_twice', 'patch', { patchText: '*** Begin Patch\n*** Update File: twice.txt\n@@\n-a\n+b\n*** Update File: twice.txt\n@@\n-b\n+c\n*** End Patch' },
      { text: 'Success. Updated the following files:\nM twice.txt\nM twice.txt', metadata: { files: [
        { file: 'twice.txt', patch: TWICE, additions: 1, deletions: 1, status: 'modified' },
        { file: 'twice.txt', patch: diff('twice.txt', '@@ -1,1 +1,1 @@\n-b\n+c\n'), additions: 1, deletions: 1, status: 'modified' }] } }),
    // A patch OpenCode applied without reporting its files' diffs is itself OpenCode's diff of them.
    ...toolCall('call_patch_bare', 'apply_patch', { patchText: BARE }, { text: 'Success. Updated the following files:\nM bare.txt' }),
    // An input that is not OpenCode's patch format names no file and is no diff.
    ...toolCall('call_patch_unparsed', 'apply_patch', { patch: 'replace line 3 with "done"' }, { text: 'Done' }),
    // Only `edit`'s name says what it does to the one path it is given (it never creates); no other tool's does.
    ...toolCall('call_edit_failed', 'edit', { path: 'src/math.ts', oldString: 'x', newString: 'y' }, 'failed'),
    ...toolCall('call_apply_path', 'apply_patch', { filePath: 'notes.md' }, { text: 'Done' }),
  ]), [
    { status: 'completed', changes: [{ path: 'src/math.ts', changeKind: 'modified' }], diff: LONG_EDIT },
    { status: 'completed', changes: [{ path: 'created.txt', changeKind: 'created' }, { path: 'gone.txt', changeKind: 'deleted' }], diff: ADDED + DELETED },
    { status: 'completed', changes: [{ path: 'twice.txt', changeKind: 'modified' }], diff: TWICE },
    { status: 'completed', changes: [{ path: 'bare.txt', changeKind: 'modified' }], diff: BARE },
    { status: 'completed', changes: [], diff: '' },
    { status: 'failed', changes: [{ path: 'src/math.ts', changeKind: 'modified' }], diff: '' },
    { status: 'completed', changes: [{ path: 'notes.md', changeKind: 'unknown' }], diff: '' },
  ]);
});

test('a file OpenCode reports without a status it names is created or deleted only by a /dev/null side of its diff\'s header', async () => {
  const created = '--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1 @@\n+new\n';
  const deleted = '--- a/old.txt\t2026-01-01\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n';
  // A removed line reading `-- /dev/null` is body, not a header.
  const body = '--- a/kept.txt\n+++ b/kept.txt\n@@ -1 +1 @@\n--- /dev/null\n+kept\n';
  assert.deepEqual(await fileItems(toolCall('call_legacy_files', 'patch', {}, { text: 'Success.', metadata: { files: [
    { file: 'new.txt', patch: created, additions: 1, deletions: 0 },
    { file: 'old.txt', patch: deleted, additions: 0, deletions: 1, status: 'gone' },
    { file: 'kept.txt', patch: body, additions: 1, deletions: 1 },
  ] } })), [{ status: 'completed', diff: created + deleted + body, changes: [
    { path: 'kept.txt', changeKind: 'unknown' }, { path: 'new.txt', changeKind: 'created' }, { path: 'old.txt', changeKind: 'deleted' }] }]);
});

// OpenCode's own "moves and updates a file" (packages/core/test/tool-patch.test.ts), and a deletion after the move: the
// result names the moved file only as `moved.txt`, modified.
const MOVE = '*** Begin Patch\n*** Add File: created.txt\n+created\n*** Update File: old.txt\n*** Move to: moved.txt\n@@\n-before\n+after\n'
  + '*** Delete File: gone.txt\n*** End Patch';
const MOVED = { text: 'Success. Updated the following files:\nA created.txt\nM moved.txt\nD gone.txt', metadata: { files: [
  { file: 'created.txt', patch: 'Index: /srv/agenai/workspace/created.txt\n+created\n', additions: 1, deletions: 0, status: 'added' },
  { file: 'moved.txt', patch: 'Index: /srv/agenai/workspace/old.txt\n-before\n+after\n', additions: 1, deletions: 1, status: 'modified' },
  { file: 'gone.txt', patch: 'Index: /srv/agenai/workspace/gone.txt\n-gone\n', additions: 0, deletions: 1, status: 'deleted' },
] } };
const AFTER_MOVE = [{ path: 'created.txt', changeKind: 'created' }, { path: 'gone.txt', changeKind: 'deleted' },
  { path: 'moved.txt', changeKind: 'renamed' }, { path: 'old.txt', changeKind: 'deleted' }];

test('a patch move removes its source and renames to its destination, from OpenCode\'s result or from the patch alone', async () => {
  assert.deepEqual(await fileChanges([
    ...toolCall('call_move_applied', 'patch', { patchText: MOVE }, MOVED),
    ...toolCall('call_move_failed', 'patch', { patchText: MOVE }, 'failed'),
    // OpenCode's parser drops each line's carriage return, and reads a move past `*** End of File` (packages/util/src/patch.ts).
    ...toolCall('call_move_crlf', 'patch', { patchText: MOVE.replaceAll('\n', '\r\n') }, 'failed'),
    ...toolCall('call_move_eof', 'patch', { patchText: MOVE.replace('*** Move to:', '*** End of File\n*** Move to:') }, 'failed'),
  ]), [['completed', AFTER_MOVE], ['failed', AFTER_MOVE], ['failed', AFTER_MOVE], ['failed', AFTER_MOVE]]);
});

test('a patch reads as OpenCode parses it: an indented header begins a file, a context line that looks like one does not', async () => {
  const patchText = '*** Begin Patch\n  *** Add File:  indented.txt\n+new\n*** Update File: guide.md\n@@\n *** Add File: example.txt\n-old\n+new\n*** End Patch';
  assert.deepEqual(await fileChanges(toolCall('call_patch_headers', 'patch', { patchText }, 'failed')),
    [['failed', [{ path: 'guide.md', changeKind: 'modified' }, { path: 'indented.txt', changeKind: 'created' }]]]);
});

test('a move onto its own path is an update, as OpenCode applies it', async () => {
  const patchText = '*** Begin Patch\n*** Update File: same.txt\n*** Move to: same.txt\n@@\n-before\n+after\n*** End Patch';
  assert.deepEqual(await fileChanges(toolCall('call_move_same', 'patch', { patchText }, 'failed')),
    [['failed', [{ path: 'same.txt', changeKind: 'modified' }]]]);
});

test('a write OpenCode reports as created or as written over a file reads created or modified', async () => {
  assert.deepEqual(await fileChanges([
    ...toolCall('call_write_new', 'write', { path: 'fresh.md', content: 'hello\n' }, { text: 'Created file successfully: fresh.md' }),
    ...toolCall('call_write_over', 'write', { path: 'notes.md', content: 'hello\n' }, { text: 'Wrote file successfully: notes.md' }),
    ...toolCall('call_write_other', 'write', { path: 'other.md', content: 'hello\n' }, { text: 'Saved other.md' }),
  ]), [
    ['completed', [{ path: 'fresh.md', changeKind: 'created' }]],
    ['completed', [{ path: 'notes.md', changeKind: 'modified' }]],
    ['completed', [{ path: 'other.md', changeKind: 'unknown' }]],
  ]);
});
