// ------------------------------------------------------------------------------------------------
//                sweepChildren.test.ts - A subagent's own output, and every native notice (checklist 4)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import { loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { CLAUDE_CODE_NOTICE_KINDS } from '../src/node/messages/notices.js';
import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { backgroundAgent, editedRecording, subagentFrame, type RecordedEvent } from './support/recordings.js';

const child = (event: AgentEvent) => (event.providerRefs as { conversationId?: string } | undefined)?.conversationId?.startsWith('claude-agent:') === true;

async function twoTurns(t: Parameters<typeof openTestInstance>[0], fixture: Parameters<typeof openTestInstance>[1][number]) {
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const first = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  const second = await runTestTurn(session as never, 'And now?', approve('allow-once'), 'turn-2');
  await session.close({ reason: 'shutdown' });
  return Object.assign([...first.events, ...second.events], { directory });
}

test('a subagent\'s text and reasoning keep their own attributed streams, with Claude\'s exact chunks', { timeout: 20_000 }, async (t) => {
  const events = await twoTurns(t, 'subagents');
  const recorded = loadClaudeCodeFixture('subagents').events.flatMap((event) => {
    const message = (event.message ?? {}) as RecordedEvent;
    if (message.type !== 'assistant' || !message.agent_id) return [];
    return (message.message.content as RecordedEvent[]).flatMap((part) => part.type === 'text' ? [['assistant_text', part.text]]
      : part.type === 'thinking' && part.thinking ? [['reasoning_text', part.thinking]] : []) as [string, string][];
  }).map(([kind, text]) => [kind, text.split('/workspace/project').join(events.directory)] as const);
  assert.equal(recorded.length, 3);
  const published = events.filter((event) => event.type === 'content.delta' && child(event))
    .map((event) => [(event.payload as { streamKind: string }).streamKind, (event.payload as { delta: string }).delta]);
  for (const chunk of recorded) assert.ok(published.some(([kind, delta]) => kind === chunk[0] && delta === chunk[1]), `missing child chunk: ${chunk[1].slice(0, 40)}`);
});

test('a subagent\'s tool calls are its own attributed items, completed by its own results', { timeout: 20_000 }, async (t) => {
  const events = await twoTurns(t, 'subagents');
  const commands = events.filter((event) => event.type.startsWith('item.') && child(event)
    && (event.payload as { itemKind: string }).itemKind === 'command_execution');
  assert.ok(commands.some((event) => event.type === 'item.started'));
  assert.ok(commands.some((event) => event.type === 'item.completed' && (event.payload as { status: string }).status === 'completed'));
  assert.ok(commands.every((event) => typeof (event.providerRefs as { itemId?: string }).itemId === 'string'));
});

test('a subagent\'s file change is attributed, created from Claude\'s create, with Claude\'s diff; its plan never replaces the turn\'s', { timeout: 20_000 }, async (t) => {
  const fixture = backgroundAgent([
    subagentFrame({ type: 'assistant', uuid: '00000000-0000-4000-8000-00000000c001', message: { id: 'msg_child', role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_child_write', name: 'Write', input: { file_path: '/workspace/project/child.txt', content: 'from child\n' } },
      { type: 'tool_use', id: 'toolu_child_todo', name: 'TodoWrite', input: { todos: [{ content: 'Child step', status: 'in_progress', activeForm: 'Child step' }] } }] } }),
    subagentFrame({ type: 'user', uuid: '00000000-0000-4000-8000-00000000c002', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_child_write', content: 'File created.' }] },
      tool_use_result: { type: 'create', filePath: '/workspace/project/child.txt', content: 'from child\n', structuredPatch: [], originalFile: null } }),
  ], 'local_agent', [{ subtype: 'status', status: null }]);
  const events = await twoTurns(t, fixture);
  const change = events.find((event) => event.type === 'item.completed' && (event.payload as { itemKind: string }).itemKind === 'file_change')!;
  assert.ok(child(change));
  assert.deepEqual((change.payload as { details: unknown }).details, { changes: [{ path: 'child.txt', changeKind: 'created' }] });
  const diff = events.filter((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'file_change_output');
  assert.ok(diff.every(child));
  assert.equal(diff.map((event) => (event.payload as { delta: string }).delta).join(''), '--- /dev/null\n+++ b/child.txt\n@@ -0,0 +1,1 @@\n+from child\nFile created.');
  assert.equal(events.filter((event) => event.type === 'turn.plan.updated').length, 0, 'a subagent\'s plan is not the turn\'s plan');
  assert.ok(events.some((event) => event.type === 'item.started' && child(event) && (event.payload as { title?: string }).title === 'TodoWrite'));
});

const NOTICES: readonly [string, RecordedEvent][] = [
  ['claude_code_informational', { type: 'system', subtype: 'informational', content: 'Heads up.', level: 'warning' }],
  ['claude_code_notification', { type: 'system', subtype: 'notification', key: 'k', text: 'Something changed.', priority: 'high' }],
  ['claude_code_permission_denied', { type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 't', message: 'Denied by rule.' }],
  ['claude_code_model_refusal_fallback', { type: 'system', subtype: 'model_refusal_fallback', trigger: 'refusal', direction: 'retry',
    original_model: 'a', fallback_model: 'b', request_id: null, content: 'Fell back.' }],
  ['claude_code_model_refusal_no_fallback', { type: 'system', subtype: 'model_refusal_no_fallback', original_model: 'a', request_id: null, content: 'Refused.' }],
  ['claude_code_mirror_error', { type: 'system', subtype: 'mirror_error', error: 'Mirror failed.', key: { projectKey: 'p', sessionId: 's' } }],
  ['claude_code_session_writes_lost', { type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC', lost: ['transcript'] }],
  ['claude_code_worker_shutting_down', { type: 'system', subtype: 'worker_shutting_down', reason: 'Updating.' }],
  ['claude_code_file_not_persisted', { type: 'system', subtype: 'files_persisted', files: [], failed: [{ filename: 'f', error: 'No space.' }], processed_at: 'x' }],
  ['claude_code_compaction_failed', { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Too short.' }],
  ['claude_code_plugin_install_failed', { type: 'system', subtype: 'plugin_install', status: 'failed', name: 'p', error: 'Bad plugin.' }],
  ['claude_code_auth_status_error', { type: 'auth_status', isAuthenticating: false, output: [], error: 'Token expired.' }],
  ['claude_code_rate_limited', { type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }],
  ['claude_code_rate_limit_warning', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }],
];

test('every native warning and degraded-state notice is a runtime.warning, and the turn keeps its native outcome', { timeout: 20_000 }, async (t) => {
  const fixture = editedRecording('native-turn', (events) => [...events.slice(0, 245),
    ...NOTICES.map(([, message]) => ({ kind: 'message', message: { uuid: '00000000-0000-4000-8000-00000000d001', session_id: events[245]!.message.session_id, ...message } })),
    ...events.slice(245)]);
  const { instance, directory } = await openTestInstance(t, [fixture]);
  const { session } = await openTestSession(instance, directory);
  const turn = await runTestTurn(session as never, 'Go.', approve('allow-once'));
  const warnings = turn.events.filter((event) => event.type === 'runtime.warning').map((event) => (event.payload as { code: string }).code);
  for (const [code] of NOTICES) assert.ok(warnings.includes(code), `missing warning ${code}`);
  assert.equal((turn.events.at(-1)!.payload as { outcome: string }).outcome, 'completed');
  await session.close({ reason: 'shutdown' });
});

/** Every member of the SDK's `SDKMessage` union, and what it becomes (notices are exactly the inventory's kinds). */
const DISPOSITIONS: Readonly<Record<string, string>> = {
  SDKAssistantMessage: 'content', SDKUserMessage: 'content', SDKUserMessageReplay: 'content', SDKPartialAssistantMessage: 'content',
  SDKResultMessage: 'turn result', SDKSystemMessage: 'session init', SDKConversationResetMessage: 'conversation reset',
  SDKCompactBoundaryMessage: 'context_compaction item', SDKLocalCommandOutputMessage: 'assistant item',
  SDKHookStartedMessage: 'hook item', SDKHookProgressMessage: 'hook item', SDKHookResponseMessage: 'hook item',
  SDKAPIRetryMessage: 'runtime.retrying', SDKTaskNotificationMessage: 'collaboration node', SDKTaskStartedMessage: 'collaboration node',
  SDKTaskUpdatedMessage: 'collaboration node', SDKTaskProgressMessage: 'collaboration node', SDKBackgroundTasksChangedMessage: 'no notice: task list',
  SDKStatusMessage: 'notice:system/status', SDKModelRefusalFallbackMessage: 'notice:system/model_refusal_fallback',
  SDKModelRefusalNoFallbackMessage: 'notice:system/model_refusal_no_fallback', SDKPluginInstallMessage: 'notice:system/plugin_install',
  SDKAuthStatusMessage: 'notice:auth_status', SDKWorkerShuttingDownMessage: 'notice:system/worker_shutting_down',
  SDKNotificationMessage: 'notice:system/notification', SDKFilesPersistedEvent: 'notice:system/files_persisted',
  SDKRateLimitEvent: 'notice:rate_limit_event', SDKPermissionDeniedMessage: 'notice:system/permission_denied',
  SDKMirrorErrorMessage: 'notice:system/mirror_error', SDKInformationalMessage: 'notice:system/informational',
  SDKSessionWritesLostMessage: 'notice:system/session_writes_lost',
  SDKControlRequestProgressMessage: 'no notice: progress of a control request', SDKToolProgressMessage: 'no notice: elapsed time',
  SDKThinkingTokensMessage: 'no notice: token estimate', SDKSessionStateChangedMessage: 'no notice: idle or running',
  SDKCommandsChangedMessage: 'no notice: environment', SDKToolUseSummaryMessage: 'no notice: summary of tool calls',
  SDKMemoryRecallMessage: 'no notice: memories recalled', SDKElicitationCompleteMessage: 'no notice: elicitation done',
  SDKPromptSuggestionMessage: 'no notice: suggested prompt',
};

test('the notice inventory covers every message type the installed SDK declares', () => {
  const sdk = createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk');
  const types = readFileSync(sdk.replace(/[^/]+$/u, 'sdk.d.ts'), 'utf8');
  const union = /export declare type SDKMessage = ([^;]+);/u.exec(types)![1]!.split('|').map((name) => name.trim()).sort();
  assert.deepEqual(union, Object.keys(DISPOSITIONS).sort());
  const notices = Object.values(DISPOSITIONS).filter((value) => value.startsWith('notice:')).map((value) => value.slice('notice:'.length)).sort();
  assert.deepEqual(notices, Object.keys(CLAUDE_CODE_NOTICE_KINDS).sort());
});
