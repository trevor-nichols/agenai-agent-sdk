// ------------------------------------------------------------------------------------------------
//                subagentStop.ts - Stopping one of Claude Code's own subagents (checklist 5)
// ------------------------------------------------------------------------------------------------
// The stop goes to the run's own task through Claude's `stopTask`, and is confirmed only by Claude's
// terminal frames for that run, which the session reads at ingress whether or not a turn is running.
// Callers share the native stop. An aborted wait leaves the task's observed state intact.

import { ClaudeCodeProviderError } from '../errors.js';
import type { CollaborationNode } from '../mapping/collaboration.js';
import { createClaudeCodeWriteOwner, waitForClaudeCodeCaller, type ClaudeCodeWriteOwner } from './callerWait.js';
import { createClaudeCodeInFlight } from './sent.js';
import type { ClaudeCodeRuntime } from './runtime.js';

export const CLAUDE_CODE_STOP_CONFIRM_MS = 10_000;

interface Stop {
  readonly completion: Promise<CollaborationNode>;
  readonly owner: ClaudeCodeWriteOwner;
}
const stops = new WeakMap<ClaudeCodeRuntime, ReturnType<typeof createClaudeCodeInFlight<string, Stop>>>();

const unconfirmed = () => new ClaudeCodeProviderError('claude_code_stop_unconfirmed', 'Claude Code did not confirm that the subagent stopped.');

async function dispatch(
  runtime: ClaudeCodeRuntime, taskId: string, node: CollaborationNode, owner: ClaudeCodeWriteOwner,
): Promise<CollaborationNode> {
  // Nothing is sent once close began; checked in the same tick as the send.
  if (runtime.status !== 'open') throw runtime.stopped();
  if (!runtime.offers('stopTask')) {
    throw new ClaudeCodeProviderError('claude_code_stop_unavailable', 'This Claude Code session cannot stop a subagent.');
  }
  const closed = new AbortController();
  void runtime.closeStarted.then(() => closed.abort());
  const closing = new Promise<never>((_, reject) => { closed.signal.addEventListener('abort', () => reject(unconfirmed()), { once: true }); });
  closing.catch(() => undefined);
  const sent = runtime.stop([owner], 'stop_task', taskId, (control) => control.stopTask(taskId));
  const answer = await Promise.race([sent ?? Promise.resolve({ kind: 'unanswered' } as const), closing]);
  if (answer.kind === 'refused') throw answer.error;
  if (answer.kind !== 'answered') throw unconfirmed();
  const terminal = await runtime.graph.terminalNode(node.collaborationId, AbortSignal.any([AbortSignal.timeout(CLAUDE_CODE_STOP_CONFIRM_MS), closed.signal]));
  if (!terminal?.terminalAt || terminal.status !== 'canceled') throw unconfirmed();
  return terminal;
}

export function stopClaudeCodeSubagent(runtime: ClaudeCodeRuntime, taskId: string, node: CollaborationNode, signal?: AbortSignal): Promise<CollaborationNode> {
  if (node.terminalAt) return waitForClaudeCodeCaller(Promise.resolve(node), signal);
  const pending = stops.get(runtime) ?? createClaudeCodeInFlight<string, Stop>();
  stops.set(runtime, pending);
  const existing = pending.get(node.collaborationId);
  if (!existing) signal?.throwIfAborted();
  const owner = existing?.owner ?? createClaudeCodeWriteOwner();
  const leave = owner.enter();
  const stop = existing ?? (() => {
    const completion = dispatch(runtime, taskId, node, owner);
    return pending.start(node.collaborationId, { completion, owner }, completion);
  })();
  const outcome = stop.completion.catch((error: unknown) => {
    if (error instanceof ClaudeCodeProviderError && error.reasonCode === 'claude_code_stop_unconfirmed') return undefined;
    throw error;
  });
  const wait = runtime.whileReading(outcome, () => undefined);
  return waitForClaudeCodeCaller(wait, signal, undefined, leave).then((terminal) => {
    if (!terminal) throw unconfirmed();
    return terminal;
  });
}
