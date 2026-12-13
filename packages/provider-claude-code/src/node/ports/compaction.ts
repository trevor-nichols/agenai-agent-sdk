// ------------------------------------------------------------------------------------------------
//                compaction.ts - Claude Code's own /compact as a session operation (D29)
// ------------------------------------------------------------------------------------------------
// Offered while the session lists Claude's built-in `compact` command (on a CLI that marks built-ins,
// only the marked row counts, because `/compact` runs that one). Invoking it sends `/compact`, with the
// optional summarization instructions Claude's argument hint names, as an ordinary prompt through the
// session's turn machinery. It completes when Claude's turn completes with Claude's compact_boundary
// arriving after the prompt was dispatched (an automatic compaction held from between turns is published
// in the turn but is not this operation's); a canceled turn is canceled; anything else failed. Operation outputs carry
// only the compaction item and session observations; the turn's other frames (its hooks, for example,
// and the per-turn usage detail view) have no operation representation in the Agent Protocol.

import {
  AGENT_OPERATION_TEXT_VALUE_MAX_LENGTH, parseAgentOperationCatalog,
  type AgentError, type AgentOperationCatalog, type AgentOperationResult,
} from '@agen-ai/agent-protocol';
import type { AgentOperationControl, AgentProviderInvokeOperationInput, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { claudeCodePublication, claudeCodePublished } from '../credentials.js';
import { createClaudeCodeWriteOwner, waitForClaudeCodeCaller } from '../session/callerWait.js';
import { displayText } from '../displayText.js';
import { claudeCodeProviderFitted } from '../fit.js';
import { claudeCodeError, ClaudeCodeProviderError } from '../errors.js';
import { nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeRuntime } from '../session/runtime.js';
import type { ClaudeCodeContextUsageSampler } from './contextUsage.js';

export const CLAUDE_CODE_COMPACT_OPERATION_ID = 'compact-context';
export const CLAUDE_CODE_COMPACT_INSTRUCTIONS_FIELD = 'instructions';

const OPERATION_EVENTS = new Set(['progress.updated', 'context.usage.updated', 'runtime.warning', 'runtime.error', 'runtime.retrying',
  'provider.diagnostic', 'usage.observed']);

/** Claude Code's own `compact` row among the commands the session lists. */
export function claudeCodeCompactCommand(rows: readonly NativeRecord[]): NativeRecord | undefined {
  const named = rows.filter((row) => row.name === 'compact');
  return rows.some((row) => typeof row.builtin === 'boolean') ? named.find((row) => row.builtin === true) : named[0];
}

async function sessionCommands(runtime: ClaudeCodeRuntime): Promise<readonly NativeRecord[]> {
  const connection = runtime.connection;
  if (!connection || runtime.status !== 'open') return [];
  const query = connection.query as unknown as { supportedCommands?: () => Promise<unknown> };
  let rows: unknown = connection.initialization.raw.commands;
  if (typeof query.supportedCommands === 'function') {
    try { rows = await query.supportedCommands(); } catch { /* The initialization's list stands. */ }
  }
  return Array.isArray(rows) ? rows.map(nativeRecord) : [];
}

function descriptor(command: NativeRecord, revision: number) {
  const description = displayText(nativeString(command.description), 'environment.summary');
  const hint = nativeString(command.argumentHint);
  const hintText = displayText(hint, 'environment.summary');
  return {
    operationId: CLAUDE_CODE_COMPACT_OPERATION_ID, revision, kind: 'session_control', title: claudeCodeProviderFitted('Compact context'),
    ...(description ? { description } : {}),
    context: 'session', timing: 'idle_session', executionMode: 'immediate',
    fields: hint ? [{
      fieldId: CLAUDE_CODE_COMPACT_INSTRUCTIONS_FIELD, fieldKind: 'text', label: claudeCodeProviderFitted('Summarization instructions'),
      ...(hintText ? { description: hintText } : {}), required: false, sensitivity: 'ordinary', multiline: true,
      maxLength: AGENT_OPERATION_TEXT_VALUE_MAX_LENGTH,
    }] : [],
    confirmation: 'none', idempotency: 'required', resultKind: 'canonical_output',
  };
}

function forwarded(output: AgentProviderOutput): boolean {
  if (output.kind === 'lifecycle') return true;
  if (output.kind !== 'event') return false;
  const event = output.event;
  if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
    return (event.payload as { itemKind?: string }).itemKind === 'context_compaction';
  }
  // The query's cumulative snapshot counts the compaction; the per-turn detail view names a turn an operation does not enter.
  if (event.type === 'usage.observed') return (event.payload as { scope?: { turnId?: unknown } }).scope?.turnId === undefined;
  return OPERATION_EVENTS.has(event.type);
}

export function createClaudeCodeCompaction(runtime: ClaudeCodeRuntime, contextUsage: ClaudeCodeContextUsageSampler): AgentOperationControl {
  let revision = 1;
  let offered: string | undefined;

  async function listOperations(input?: { signal?: AbortSignal }): Promise<AgentOperationCatalog> {
    const command = claudeCodeCompactCommand(await waitForClaudeCodeCaller(sessionCommands(runtime), input?.signal));
    const shape = JSON.stringify(command ? claudeCodePublication<unknown>(descriptor(command, 0)) : null);
    if (offered !== undefined && shape !== offered) revision += 1;
    offered = shape;
    const draft = { revision, operations: command ? [descriptor(command, revision)] : [] };
    return claudeCodePublished(() => parseAgentOperationCatalog(claudeCodePublication<unknown>(draft)));
  }

  async function invokeOperation(input: AgentProviderInvokeOperationInput): Promise<AgentOperationResult> {
    const invocationId = input.invocation.invocationId;
    const failed = (error: AgentError): AgentOperationResult => ({ invocationId, status: 'failed', error });
    if (input.invocation.operationId !== CLAUDE_CODE_COMPACT_OPERATION_ID) {
      return failed(claudeCodeError('claude_code_operation_unknown', 'Claude Code offers no such operation.', 'invalid_request'));
    }
    const instructions = input.invocation.values.find((value) => value.fieldId === CLAUDE_CODE_COMPACT_INSTRUCTIONS_FIELD);
    const argument = instructions?.fieldKind === 'text' && instructions.value.length > 0 ? ` ${instructions.value}` : '';
    // The caller's abort before `/compact` goes out cancels it, and nothing reaches Claude; after, it ends only the caller's wait
    // (`accepted`): the compaction goes on, owned by the session, its later outputs still reach `onOutput`, and its outcome is
    // reported once it settles. An abort that is the session's own close (the runtime's marked reason) hands it to close's callers.
    let sent = false;
    const [beforeSend, afterSend] = [new AbortController(), new AbortController()];
    const abort = () => (sent ? afterSend : beforeSend).abort(input.signal?.reason);
    if (input.signal?.aborted) abort();
    else input.signal?.addEventListener('abort', abort, { once: true });
    const owner = createClaudeCodeWriteOwner();
    const leave = owner.enter();
    const execution = runtime.startTurn({
      turnId: input.observationTurnId, interactionMode: 'default', parts: [{ type: 'text', text: `/compact${argument}` }], composed: true,
      signal: beforeSend.signal,
      onProviderExecutionStarted: () => { runtime.observe(input.onProviderExecutionStarted); },
      onDispatched: () => { sent = true; },
    }, owner);
    // Every output reaches the application in Claude's order, after a failed callback and after the caller left too (checklist 4): the
    // caller's departure ends only its own wait for a callback, never the outputs the compaction still produces.
    let handed: Promise<unknown> = Promise.resolve();
    const output = async (published: AgentProviderOutput) => {
      const handing = handed.then(() => runtime.observe(input.onOutput, published));
      handed = handing;
      await waitForClaudeCodeCaller(handing, afterSend.signal, () => undefined);
    };
    try {
      return await waitForClaudeCodeCaller(settle(input, execution, output), input.signal, (): AgentOperationResult =>
        ({ invocationId, status: sent ? 'accepted' : 'canceled' }), (departed) => leave(departed === true ? runtime.departure(owner, input.signal) : departed));
    } finally {
      input.signal?.removeEventListener('abort', abort);
    }
  }

  /** The compaction's result, once Claude's turn for it settled, its callbacks settled and its usage was published. */
  async function settle(input: AgentProviderInvokeOperationInput, execution: ReturnType<ClaudeCodeRuntime['startTurn']>,
    onOutput: (output: AgentProviderOutput) => unknown): Promise<AgentOperationResult> {
    const invocationId = input.invocation.invocationId;
    const failed = (error: AgentError): AgentOperationResult => ({ invocationId, status: 'failed', error });
    let terminal: { outcome?: string; error?: AgentError } | undefined;
    try {
      for await (const output of execution.outputs) {
        contextUsage.observe(output);
        if (output.kind === 'event' && output.event.type === 'turn.completed') {
          terminal = output.event.payload as typeof terminal;
          continue;
        }
        if (forwarded(output)) await onOutput(output);
      }
    } catch (error) {
      const code = error instanceof ClaudeCodeProviderError ? error.reasonCode : 'claude_code_compaction_failed';
      return failed(claudeCodeError(code, 'Claude Code could not run /compact.', 'invalid_request'));
    }
    const compacted = runtime.takeCompaction(input.observationTurnId);
    for (const output of await contextUsage.outputs(input.observationTurnId)) await onOutput(output);
    if (terminal?.outcome === 'canceled') return { invocationId, status: 'canceled' };
    // Claude's own summary of the compacted conversation is the operation's output, never generic text in its place.
    // The provider's own sentence stands in only when Claude wrote no summary.
    const summary = runtime.takeCompactionSummary(input.observationTurnId);
    const outputText = displayText(summary?.trim() ? summary : 'Claude Code compacted the conversation.', 'operation.output');
    if (terminal?.outcome === 'completed' && compacted) return claudeCodePublication<AgentOperationResult>({ invocationId, status: 'completed', outputText });
    if (terminal?.outcome === 'completed') {
      return failed(claudeCodeError('claude_code_compaction_not_performed', 'Claude Code ended /compact without compacting the conversation.'));
    }
    return failed(terminal?.error ?? claudeCodeError('claude_code_compaction_failed', 'Claude Code did not finish /compact.'));
  }

  return Object.freeze({ kind: 'supported', listOperations, invokeOperation });
}
