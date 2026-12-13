// ------------------------------------------------------------------------------------------------
//                catalog.ts - One table of every Claude Code message kind and its handling (C5, D36)
// ------------------------------------------------------------------------------------------------

import { claudeCodeMessageKind, nativeString, type NativeRecord } from '../sdk/contracts.js';

export type ClaudeCodeMessageHandling =
  | 'content'        // assistant, user and stream frames: items, deltas and tool results
  | 'turn_result'    // a `result` ends the turn whose prompt uuid it names
  | 'session_init'   // per-turn init: model, mode, tools, servers, versions, capabilities
  | 'status'         // compaction progress and the permission mode Claude reports
  | 'compaction'     // compact_boundary: a context_compaction item
  | 'retry'          // api_retry: runtime.retrying
  | 'hook'           // hook lifecycle: dynamic_tool_call named after the hook
  | 'task'           // subagent and background task lifecycle
  | 'tool_progress'  // elapsed time of a running tool
  | 'warning'        // runtime.warning through the display policy
  | 'reset'          // conversation_reset: new binding and usage epoch
  | 'lifecycle'      // command_lifecycle: prompt queued, started, completed or cancelled
  | 'local_output'   // output of a local slash command
  | 'environment'    // changes the environment observation; no turn output
  | 'no_output';     // handled deliberately with no Agent Protocol output

/** Every kind the installed SDK documents, plus `command_lifecycle` (capability `msg_lifecycle_v1`). */
export const CLAUDE_CODE_MESSAGE_HANDLING: Readonly<Record<string, ClaudeCodeMessageHandling>> = Object.freeze({
  assistant: 'content',
  user: 'content',
  stream_event: 'content',
  'result/success': 'turn_result',
  'result/error_during_execution': 'turn_result',
  'result/error_max_turns': 'turn_result',
  'result/error_max_budget_usd': 'turn_result',
  'result/error_max_structured_output_retries': 'turn_result',
  'system/init': 'session_init',
  'system/status': 'status',
  'system/compact_boundary': 'compaction',
  'system/api_retry': 'retry',
  'system/hook_started': 'hook',
  'system/hook_progress': 'hook',
  'system/hook_response': 'hook',
  'system/task_started': 'task',
  'system/task_progress': 'task',
  'system/task_updated': 'task',
  'system/task_notification': 'task',
  'system/background_tasks_changed': 'task',
  tool_progress: 'tool_progress',
  rate_limit_event: 'warning',
  'system/informational': 'warning',
  'system/permission_denied': 'warning',
  'system/model_refusal_fallback': 'warning',
  'system/model_refusal_no_fallback': 'warning',
  'system/notification': 'warning',
  'system/mirror_error': 'warning',
  'system/session_writes_lost': 'warning',
  conversation_reset: 'reset',
  command_lifecycle: 'lifecycle',
  'system/local_command_output': 'local_output',
  'system/commands_changed': 'environment',
  'system/plugin_install': 'environment',
  auth_status: 'environment',
  'system/thinking_tokens': 'no_output',
  'system/session_state_changed': 'no_output',
  'system/files_persisted': 'no_output',
  'system/memory_recall': 'no_output',
  'system/elicitation_complete': 'no_output',
  'system/control_request_progress': 'no_output',
  'system/worker_shutting_down': 'no_output',
  tool_use_summary: 'no_output',
  prompt_suggestion: 'no_output',
});

export function claudeCodeMessageHandling(message: NativeRecord): ClaudeCodeMessageHandling | undefined {
  // A kind the SDK identifies by `type` alone keeps its routing whatever additive members (a `subtype`) it carries.
  const type = nativeString(message.type);
  if (type !== undefined && Object.hasOwn(CLAUDE_CODE_MESSAGE_HANDLING, type)) return CLAUDE_CODE_MESSAGE_HANDLING[type];
  const kind = claudeCodeMessageKind(message);
  if (Object.hasOwn(CLAUDE_CODE_MESSAGE_HANDLING, kind)) return CLAUDE_CODE_MESSAGE_HANDLING[kind];
  // A result's subtype is a classification inside a known kind: a new one still ends its turn (as a failure).
  return message.type === 'result' ? 'turn_result' : undefined;
}

/** Unknown kinds are ignored with one content-free diagnostic per kind (bounded), never a failure. */
export function createClaudeCodeUnknownMessagePolicy(report: (reasonCode: string) => void) {
  const seen = new Set<string>();
  let overflowReported = false;
  return (message: NativeRecord): void => {
    const kind = claudeCodeMessageKind(message);
    if (seen.has(kind)) return;
    if (seen.size >= 64) {
      if (!overflowReported) {
        overflowReported = true;
        report('claude_code_unknown_message_kinds_not_itemized');
      }
      return;
    }
    seen.add(kind);
    report('claude_code_unknown_message_kind');
  };
}
