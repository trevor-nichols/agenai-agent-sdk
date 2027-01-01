// ------------------------------------------------------------------------------------------------
//                turn.ts - One SDK turn over Claude Code's query and its single teardown (checklist 4, 5, 7)
// ------------------------------------------------------------------------------------------------
// A turn pushes one prompt with a fresh uuid and ends at the `result` whose user_message_uuid(s) name
// it. Every exit path (result, process failure, close, overflow) ends through `endClaudeCodeTurn`,
// which answers open prompts, completes open items, publishes usage, restores what the turn changed and
// then publishes `turn.completed`.

import type { AgentError, AgentStructuredOutputResult, AgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeControlRuntime } from '../controls/runtime.js';
import { claudeCodeCredentialText } from '../credentials.js';
import { claudeCodeStructuredOutput, controlledClaudeCodeStructuredOutput } from '../mapping/structuredOutput.js';
import { claudeCodeError } from '../errors.js';
import type { ClaudeCodeFitted } from '../fit.js';
import type { ClaudeCodeContentMapper } from '../mapping/content.js';
import type { ClaudeCodeToolUse } from '../mapping/tools.js';
import { nativeString, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeTurnOutputs } from '../turn/publication.js';
import type { ClaudeCodeScope } from './toolRouting.js';

import type { ClaudeCodeWriteOwner } from './callerWait.js';

export interface ClaudeCodeTurnState {
  readonly writeOwner: ClaudeCodeWriteOwner;
  readonly turnId: AgentTurnId;
  readonly ordinal: number;
  readonly promptUuid: string;
  readonly outputs: ClaudeCodeTurnOutputs;
  readonly content: ClaudeCodeContentMapper;
  /** Claude's tool uses this turn, with the elapsed time Claude last reported for each (`tool_progress`). */
  /**
   * `settleText` settles the item's public stream (a file change's proposal and diff) at the result or teardown;
   * `displayAltered` names the item's display fields a display policy changed or omitted in any of its snapshots so far.
   */
  readonly tools: Map<string, {
    readonly itemId: string; /** Its input grows while Claude streams it. */ toolUse: ClaudeCodeToolUse;
    /** Whether Claude's assistant frame brought its whole input (a request for it waits for that). */ whole?: boolean; durationMs?: number; settleText?: () => void; displayAltered?: readonly string[];
  }>;
  /** A content mapper and attributed outputs per Claude subagent seen in this turn. */
  readonly children: Map<string, ClaudeCodeScope>;
  readonly structuredOutput: boolean;
  /** The application's output schema: the fields structured output may carry. */
  readonly outputSchema?: unknown;
  /** Only an unattributed refusal can be retired by an independent query result. */
  refusedOutput?: 'prompt' | 'unassigned';
  compactionItemId?: string;
  /** The prompt was pushed to Claude: frames held between turns were released before it. */
  dispatched: boolean;
  /** A post-dispatch initialization is provisional until a frame or lifecycle start names the prompt. */
  nativeStart: 'unmarked' | 'initialization' | 'prompt';
  interrupted: boolean;
  /** Warned once that Claude Code's configuration was not read in full (learning.ts). */
  unsettled?: boolean;
  /** The turn warned that encrypted keys were still being opened; the background runs started by its start. */
  keysWarned?: boolean;
  keysStarted?: number;
  ended: boolean;
  readonly settled: Promise<ClaudeCodeTurnExit['kind']>;
  readonly settle: (end: ClaudeCodeTurnExit['kind']) => void;
}

export type ClaudeCodeTurnExit =
  | Readonly<{ kind: 'result'; result: NativeRecord }>
  | Readonly<{ kind: 'failed'; error: AgentError; queryResult?: NativeRecord }>
  | Readonly<{ kind: 'closed' }>;

const FAILURES: Readonly<Record<string, Readonly<[AgentError['category'], string]>>> = Object.freeze({
  error_max_turns: ['execution_limit', 'Claude Code stopped at its maximum number of turns.'],
  error_max_budget_usd: ['budget_exhausted', 'Claude Code stopped at its maximum budget.'],
  error_max_structured_output_retries: ['provider', 'Claude Code could not produce the structured output.'],
  error_during_execution: ['provider', 'Claude Code reported an error during the turn.'],
});

const ASSISTANT_ERRORS: Readonly<Record<string, AgentError['category']>> = Object.freeze({
  authentication_failed: 'authentication', oauth_org_not_allowed: 'authentication', billing_error: 'quota_exhausted',
  rate_limit: 'rate_limited', invalid_request: 'invalid_request', server_error: 'provider', max_output_tokens: 'context_limit',
});

/** Claude's `terminal_reason` values; the reason decides before the subtype, and an unknown one is never success. */
const COMPLETED_REASONS = new Set(['completed', 'stop_hook_prevented', 'hook_stopped', 'background_requested']);
const ABORTED_REASONS = new Set(['aborted_streaming', 'aborted_tools']);
const FAILED_REASONS: Readonly<Record<string, AgentError['category']>> = Object.freeze({
  max_turns: 'execution_limit', budget_exhausted: 'budget_exhausted', prompt_too_long: 'context_limit',
  blocking_limit: 'rate_limited', rapid_refill_breaker: 'rate_limited', five_hour_line_reached: 'rate_limited',
  image_error: 'invalid_request', model_error: 'provider', conversation_ended: 'provider',
  api_error: 'provider', malformed_tool_use_exhausted: 'provider', structured_output_retry_exhausted: 'provider',
  tool_deferred: 'provider', tool_deferred_unavailable: 'provider', turn_setup_failed: 'provider',
});

export function claudeCodeOutputRefused(stop: unknown): boolean {
  return stop === 'refusal' || stop === 'content_filter' || stop === 'content_filtered';
}

/** Only accept a complete native result attributed to this approved prompt and session. */
function controlledOutput(control: ClaudeCodeControlRuntime, result: NativeRecord, refused: boolean): AgentStructuredOutputResult {
  const receipt = control.observer.receipt();
  if (!control.output || receipt.invalidation || !receipt.ids.requestId || receipt.ids.sessionId !== control.nativeSessionId
    || result.session_id !== control.nativeSessionId || result.is_error !== false) {
    return { kind: 'unavailable', reason: 'provider_error' };
  }
  const stop = result.stop_reason;
  if (refused || claudeCodeOutputRefused(stop)) {
    return { kind: 'unavailable', reason: 'refused' };
  }
  if (receipt.canceled || (result.terminal_reason !== undefined && result.terminal_reason !== 'completed')
    || (stop != null && stop !== 'end_turn' && stop !== 'stop_sequence' && stop !== 'tool_use')) {
    return { kind: 'unavailable', reason: 'incomplete' };
  }
  return controlledClaudeCodeStructuredOutput(result, control.output.schema);
}

/** The turn's terminal payload from Claude's own result; unknown terminals are failures, never success. */
/** `onAdditive` names each structured-output field the application's schema does not declare (left out). */
export function claudeCodeTurnOutcome(result: NativeRecord,
  turn: Pick<ClaudeCodeTurnState, 'interrupted' | 'structuredOutput' | 'outputSchema' | 'refusedOutput'>,
  assistantError: string | undefined, onAdditive: (path: ClaudeCodeFitted) => void = () => undefined,
  control?: ClaudeCodeControlRuntime,
): Readonly<{ outcome: 'completed' | 'failed' | 'canceled'; error?: AgentError; structuredOutput: AgentStructuredOutputResult }> {
  const subtype = nativeString(result.subtype) ?? 'unknown';
  const reason = nativeString(result.terminal_reason);
  const unavailable = (why: 'missing_output' | 'native_retries_exhausted' | 'provider_error' | 'incomplete'): AgentStructuredOutputResult =>
    turn.structuredOutput ? { kind: 'unavailable', reason: why } : { kind: 'not_requested' };
  if ((reason !== undefined && ABORTED_REASONS.has(reason)) || (turn.interrupted && subtype === 'error_during_execution')) {
    return { outcome: 'canceled', structuredOutput: unavailable('incomplete') };
  }
  if (subtype === 'success' && result.is_error !== true && assistantError === undefined && (reason === undefined || COMPLETED_REASONS.has(reason))) {
    if (control?.output) {
      if (turn.interrupted) return { outcome: 'canceled', structuredOutput: unavailable('incomplete') };
      return { outcome: 'completed', structuredOutput: controlledOutput(control, result, turn.refusedOutput !== undefined) };
    }
    const value = result.structured_output;
    const structuredOutput: AgentStructuredOutputResult = !turn.structuredOutput ? { kind: 'not_requested' }
      : value !== null && typeof value === 'object' && !Array.isArray(value) ? { kind: 'json', value: claudeCodeStructuredOutput(value, turn.outputSchema, onAdditive) as never }
        : { kind: 'unavailable', reason: 'missing_output' };
    return { outcome: 'completed', structuredOutput };
  }
  const known = FAILURES[subtype];
  const byReason = reason === undefined || subtype !== 'success' ? undefined : FAILED_REASONS[reason];
  const category = assistantError ? ASSISTANT_ERRORS[assistantError] ?? 'provider' : byReason ?? known?.[0] ?? 'provider';
  const code = assistantError ? `claude_code_${assistantError}`
    : subtype === 'success' ? (byReason ? `claude_code_${reason}` : 'claude_code_terminal_reason_unrecognized') : `claude_code_${subtype}`;
  // A declared subtype or error is a protocol value, never altered; an undeclared one is Claude's free text, so a code carries
  // it only when the guard leaves it unchanged.
  const native = assistantError !== undefined ? (ASSISTANT_ERRORS[assistantError] ? '' : assistantError) : subtype === 'success' || known ? '' : subtype;
  const message = known?.[1] ?? (assistantError ? 'Claude Code reported a model request failure.' : 'Claude Code ended the turn with an error.');
  const recovery = category === 'authentication' ? { kind: 'user_action', action: 'authenticate' } as const : { kind: 'unknown' } as const;
  return {
    outcome: 'failed', error: claudeCodeError(/^[a-z][a-z0-9_]{0,119}$/u.test(code) && claudeCodeCredentialText(native).text === native
      ? code : 'claude_code_result_unrecognized', message, category, recovery),
    structuredOutput: unavailable(subtype === 'error_max_structured_output_retries' || reason === 'structured_output_retry_exhausted'
      ? 'native_retries_exhausted' : 'provider_error'),
  };
}

/** The error Claude sets on a synthetic assistant frame (for example `authentication_failed`), when enum-shaped. */
export function claudeCodeAssistantError(message: NativeRecord): string | undefined {
  const error = nativeString(message.error);
  if (error === undefined) return undefined;
  return /^[a-z][a-z0-9_]{0,63}$/u.test(error) ? error : 'unrecognized_error';
}
