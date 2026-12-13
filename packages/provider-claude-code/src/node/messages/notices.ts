// ------------------------------------------------------------------------------------------------
//                notices.ts - Every Claude Code warning and degraded-state notice (checklist 4)
// ------------------------------------------------------------------------------------------------
// The one inventory of the SDK message types (0.3.328 `SDKMessage`) that tell the user something went
// wrong or fell back. Each reaches the application as `runtime.warning`, with Claude's own text where the
// message has one, and the turn keeps its native outcome. API retries are `runtime.retrying` and
// compaction boundaries are items (router.ts); every other message type is listed in catalog.ts.

import { displayText } from '../displayText.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { nativeArray, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';

export interface ClaudeCodeNotice {
  readonly code: string;
  readonly message: ClaudeCodeFitted;
}

/** Native message kind to its notice: Claude's text field, or a provider sentence where the message has none. */
export const CLAUDE_CODE_NOTICE_KINDS: Readonly<Record<string, (message: NativeRecord) => readonly ClaudeCodeNotice[]>> = Object.freeze({
  'system/informational': (message) => one('claude_code_informational', message.content, 'Claude Code reported a notice.'),
  'system/notification': (message) => one('claude_code_notification', message.text, 'Claude Code reported a notification.'),
  'system/permission_denied': (message) => one('claude_code_permission_denied', message.message,
    'Claude Code denied a tool use under its permission rules.'),
  'system/model_refusal_fallback': (message) => one('claude_code_model_refusal_fallback', message.content,
    'Claude Code fell back to another model after a refusal.'),
  'system/model_refusal_no_fallback': (message) => one('claude_code_model_refusal_no_fallback', message.content,
    'Claude Code reported a model refusal.'),
  'system/mirror_error': (message) => one('claude_code_mirror_error', message.error, 'Claude Code could not mirror the session.'),
  'system/session_writes_lost': () => one('claude_code_session_writes_lost', undefined,
    'Claude Code could not save part of the session: the disk is full or over quota.'),
  'system/worker_shutting_down': (message) => one('claude_code_worker_shutting_down', message.reason, 'Claude Code is shutting down.'),
  'system/files_persisted': (message) => nativeArray(message.failed).map(nativeRecord).flatMap((failure) =>
    one('claude_code_file_not_persisted', failure.error, 'Claude Code could not persist a file.')),
  'system/status': (message) => (message.compact_result === 'failed'
    ? one('claude_code_compaction_failed', message.compact_error, 'Claude Code could not compact the conversation.') : []),
  'system/plugin_install': (message) => (message.status === 'failed'
    ? one('claude_code_plugin_install_failed', message.error, 'Claude Code could not install a plugin.') : []),
  auth_status: (message) => (nativeString(message.error) !== undefined
    ? one('claude_code_auth_status_error', message.error, 'Claude Code reported an authentication problem.') : []),
  rate_limit_event: (message) => {
    const status = nativeString(nativeRecord(message.rate_limit_info).status);
    return status === 'allowed' ? [] : one(status === 'rejected' ? 'claude_code_rate_limited' : 'claude_code_rate_limit_warning', undefined,
      status === 'rejected' ? 'Claude Code reported that a rate limit was reached.' : 'Claude Code reported that a rate limit is near.');
  },
});

function one(code: string, text: unknown, sentence: string): readonly ClaudeCodeNotice[] {
  return [{ code, message: displayText(nativeString(text), 'warning.message') ?? claudeCodeProviderFitted(sentence) }];
}

/** The notices one native message carries (empty for every other kind). */
export function claudeCodeNotices(message: NativeRecord): readonly ClaudeCodeNotice[] {
  const kind = message.type === 'system' ? `system/${String(message.subtype)}` : String(message.type);
  return Object.hasOwn(CLAUDE_CODE_NOTICE_KINDS, kind) ? CLAUDE_CODE_NOTICE_KINDS[kind]!(message) : [];
}
