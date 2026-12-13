// ------------------------------------------------------------------------------------------------
//                itemOutcome.ts - How a Codex item ended, from all of its native evidence - Dependencies: protocol
// ------------------------------------------------------------------------------------------------

import type { AgentApprovalOption, AgentItemStatus, AgentRequestResolution } from '@agen-ai/agent-protocol';

import { codexObject } from './nativeTolerance.js';
import type { CodexJsonObject } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Native Evidence
// ------------------------------------------------------------------------------------------------

export type CodexItemOutcome = Extract<AgentItemStatus, 'completed' | 'failed' | 'canceled' | 'unknown'>;

type StatusEvidence = 'success' | 'failure' | 'decline';

interface ItemEvidence {
  /** The item's own status values, exactly as codex-cli 0.167.2 sends them. */
  readonly statuses: ReadonlyMap<unknown, StatusEvidence>;
  /** What an item without a status says; for a kind whose schema has a status, nothing. */
  readonly withoutStatus?: StatusEvidence;
  /** Failure Codex reports beside the status. */
  readonly failure?: (item: CodexJsonObject) => boolean;
  /** The result Codex sends with a success; an absent or unrecognized one is no success. */
  readonly result?: (item: CodexJsonObject) => boolean;
}

const present = (value: unknown): boolean => value !== undefined && value !== null;
const nonEmpty = (value: unknown): boolean => typeof value === 'string' && value !== '';

const COLLABORATION_STATES: ReadonlySet<unknown> = new Set([
  'pendingInit', 'running', 'interrupted', 'completed', 'errored', 'shutdown', 'notFound',
]);
const FAILED_COLLABORATION_STATES: ReadonlySet<unknown> = new Set(['errored', 'notFound']);

function agentStates(item: CodexJsonObject): readonly unknown[] | undefined {
  const states = codexObject(item.agentsStates);
  return states && Object.values(states).map((state) => codexObject(state)?.status);
}

/** A kind whose schema has no status, result or error: Codex sends its `item/completed` once it ended. */
const SELF_EVIDENT: ItemEvidence = { statuses: new Map(), withoutStatus: 'success' };

const ITEM_EVIDENCE: ReadonlyMap<string, ItemEvidence> = new Map<string, ItemEvidence>([
  ...[
    'userMessage', 'hookPrompt', 'agentMessage', 'functionCallOutput', 'plan', 'reasoning', 'webSearch', 'imageView',
    'sleep', 'enteredReviewMode', 'exitedReviewMode', 'contextCompaction',
  ].map((kind): [string, ItemEvidence] => [kind, SELF_EVIDENT]),
  ['commandExecution', {
    statuses: new Map([['completed', 'success'], ['failed', 'failure'], ['declined', 'decline']]),
    failure: (item) => Number.isSafeInteger(item.exitCode) && item.exitCode !== 0,
    result: (item) => item.exitCode === 0,
  }],
  ['fileChange', { statuses: new Map([['completed', 'success'], ['failed', 'failure'], ['declined', 'decline']]) }],
  ['mcpToolCall', {
    statuses: new Map([['completed', 'success'], ['failed', 'failure']]),
    failure: (item) => present(item.error),
    result: (item) => Array.isArray(codexObject(item.result)?.content),
  }],
  ['dynamicToolCall', {
    statuses: new Map([['completed', 'success'], ['failed', 'failure']]),
    failure: (item) => item.success === false,
    result: (item) => item.success === true,
  }],
  ['collabAgentToolCall', {
    statuses: new Map([['completed', 'success'], ['failed', 'failure'], ['interrupted', 'decline']]),
    failure: (item) => agentStates(item)?.some((status) => FAILED_COLLABORATION_STATES.has(status)) === true,
    result: (item) => agentStates(item)?.every((status) => COLLABORATION_STATES.has(status)) === true
      && (item.tool !== 'spawnAgent' || (Array.isArray(item.receiverThreadIds) && item.receiverThreadIds.length > 0)),
  }],
  ['imageGeneration', {
    statuses: new Map([['completed', 'success'], ['failed', 'failure']]),
    failure: (item) => present(item.failure),
    result: (item) => nonEmpty(item.savedPath),
  }],
]);

// ------------------------------------------------------------------------------------------------
//                Outcomes
// ------------------------------------------------------------------------------------------------

/**
 * How an item Codex completed ended. A decline or interrupt is `canceled`; any failure evidence is `failed`,
 * whatever else the item says; success needs a completed status (or, for a kind without one, Codex's completion),
 * its result and no failure. Anything else, including an item kind, status or result this provider does not
 * know, is `unknown`: the item stays open.
 */
export function codexItemOutcome(kind: string, item: CodexJsonObject): CodexItemOutcome {
  const evidence = ITEM_EVIDENCE.get(kind);
  if (evidence === undefined) return 'unknown';
  const status = evidence.withoutStatus ?? evidence.statuses.get(item.status);
  if (status === undefined && present(item.status)) return 'unknown';
  if (status === 'decline') return 'canceled';
  if (status === 'failure' || evidence.failure?.(item) === true) return 'failed';
  return status === 'success' && (evidence.result?.(item) ?? true) ? 'completed' : 'unknown';
}

/** An item that is only an approval ends as the member answered it: approving completes it, refusing cancels it. */
export function codexAnsweredRequestOutcome(
  options: readonly AgentApprovalOption[],
  resolution: AgentRequestResolution,
): CodexItemOutcome {
  if (resolution.requestKind !== 'approval') return 'unknown';
  if (resolution.disposition === 'canceled') return 'canceled';
  const decision = options.find(({ optionId }) => optionId === resolution.optionId)?.decision;
  return decision === 'approved' ? 'completed' : decision === 'denied' ? 'canceled' : 'unknown';
}
