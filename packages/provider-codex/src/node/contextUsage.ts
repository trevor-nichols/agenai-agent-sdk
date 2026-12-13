// ------------------------------------------------------------------------------------------------
//                contextUsage.ts - Codex's own context-window occupancy as one session series - Dependencies: runtime
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_VERSION, type AgentContextUsage } from '@agen-ai/agent-protocol';
import {
  createAgentEventOutput,
  type AgentProviderEventOutput,
  type AgentProviderObservationEvidence,
  type AgentTokenUsageDelivery,
} from '@agen-ai/agent-runtime';

import { CODEX_CONTEXT_MEASUREMENT_SCOPE } from '../capabilities.js';

// ------------------------------------------------------------------------------------------------
//                Session Series
// ------------------------------------------------------------------------------------------------

export type CodexContextOccupancy = Readonly<{ usedTokens: number; modelContextWindow?: number | null }>;

export interface CodexContextUsage {
  /**
   * `usedTokens` is the main thread's latest `last.totalTokens`, the occupancy Codex measures against
   * its own `modelContextWindow`. A report that measures no occupancy, has no window, or exceeds it
   * withdraws any pending sample.
   */
  readonly sample: (occupancy: CodexContextOccupancy | undefined, evidence: AgentProviderObservationEvidence) => void;
  /** `preceding` is what the delivery publishes before these samples, in order. */
  readonly drain: (delivery: AgentTokenUsageDelivery, preceding?: readonly AgentProviderEventOutput[]) => AgentProviderEventOutput[];
}

const completesCompaction = ({ event }: AgentProviderEventOutput): boolean =>
  event.type === 'item.completed' && event.payload.itemKind === 'context_compaction' && event.payload.status === 'completed';

/**
 * The runtime validates one series per session across materializations, so the session keeps this one.
 * Each delivery publishes at most Codex's latest sample, never an adjusted one. A sample equal to the last
 * published one is dropped; one below it waits for a completed compaction to be published, since Codex
 * reports the compacted occupancy before it completes the compaction item.
 */
export function createCodexContextUsage(): CodexContextUsage {
  let published: AgentContextUsage | undefined;
  let compactedSincePublished = false;
  let pending: Readonly<{ usage: AgentContextUsage; evidence: AgentProviderObservationEvidence }> | undefined;

  return Object.freeze({
    sample(occupancy: CodexContextOccupancy | undefined, evidence: AgentProviderObservationEvidence): void {
      const maxTokens = occupancy?.modelContextWindow;
      pending = occupancy === undefined || maxTokens == null || maxTokens <= 0 || occupancy.usedTokens > maxTokens
        ? undefined
        : { usage: { measurementScope: CODEX_CONTEXT_MEASUREMENT_SCOPE, usedTokens: occupancy.usedTokens, maxTokens }, evidence };
    },
    drain(delivery: AgentTokenUsageDelivery, preceding: readonly AgentProviderEventOutput[] = []): AgentProviderEventOutput[] {
      if (preceding.some(completesCompaction)) compactedSincePublished = true;
      const candidate = pending;
      if (candidate === undefined) return [];
      const { usage } = candidate;
      if (published !== undefined) {
        if (usage.usedTokens < published.usedTokens && !compactedSincePublished) return [];
        if (usage.usedTokens === published.usedTokens && usage.maxTokens === published.maxTokens) {
          pending = undefined;
          return [];
        }
      }
      pending = undefined;
      published = usage;
      compactedSincePublished = false;
      return [createAgentEventOutput({
        protocolVersion: AGENT_PROTOCOL_VERSION,
        type: 'context.usage.updated',
        sessionId: delivery.sessionId,
        turnId: delivery.turnId,
        occurredAt: delivery.occurredAt,
        payload: usage,
      }, { evidence: candidate.evidence })];
    },
  });
}
