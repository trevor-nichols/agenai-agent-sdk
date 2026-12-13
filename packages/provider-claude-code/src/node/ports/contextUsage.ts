// ------------------------------------------------------------------------------------------------
//                contextUsage.ts - Claude Code's getContextUsage() as session context occupancy
// ------------------------------------------------------------------------------------------------
// After each turn and each compaction operation the session asks Claude Code for its context usage
// (`detail: 'summary'`, which answers without token-count requests) and publishes what it reports:
// `totalTokens` of `maxTokens`, and the auto-compact threshold while auto-compaction is on. A query
// without the method, an unanswered call or an unrepresentable answer publishes nothing; a call left
// unanswered past its bound also writes a content-free diagnostic, so the bound is never silent. The Agent
// Protocol admits a lower occupancy only after a completed compaction, so a drop Claude reports without
// one (after `/clear`, for example) is withheld with one warning until it can be published.

import { waitForClaudeCodeCaller } from '../session/callerWait.js';
import type { AgentContextUsage, AgentSessionId, AgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderTurnExecution } from '@agen-ai/agent-runtime';
import { claudeCodeProviderFitted } from '../fit.js';
import { createClaudeCodeEventOutput } from '../turn/publication.js';

import { nativeCount, nativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeRuntime } from '../session/runtime.js';

export const CLAUDE_CODE_CONTEXT_USAGE_TIMEOUT_MS = 5_000;

type ContextUsageQuery = { getContextUsage?: (options?: { detail?: 'summary' | 'full' }) => Promise<unknown> };

/** Claude's answer as occupancy, or undefined when it is not one the protocol can carry. */
export function claudeCodeContextUsage(value: unknown): AgentContextUsage | undefined {
  const usage = nativeRecord(value);
  const used = nativeCount(usage.totalTokens);
  const max = nativeCount(usage.maxTokens);
  if (used === undefined || max === undefined || max === 0 || used > max) return undefined;
  const threshold = nativeCount(usage.autoCompactThreshold);
  const pressure = usage.isAutoCompactEnabled === true && threshold !== undefined && threshold <= max
    ? { compaction: { state: 'idle' as const, thresholdTokens: threshold } } : {};
  return { measurementScope: 'session', usedTokens: used, maxTokens: max, ...pressure };
}

export type ClaudeCodeContextUsageSampler = ReturnType<typeof createClaudeCodeContextUsageSampler>;

/** How long a turn's end waits for Claude's answer (`limits.contextUsageReadMs`), and what reports that it did not come. */
export interface ClaudeCodeContextUsageBound { readonly timeoutMs?: number; readonly unanswered: () => void }

export function createClaudeCodeContextUsageSampler(runtime: ClaudeCodeRuntime, sessionId: AgentSessionId, bound: ClaudeCodeContextUsageBound) {
  let published: AgentContextUsage | undefined;
  let compacted = false;
  let warned = false;

  async function read(): Promise<AgentContextUsage | undefined> {
    const query = runtime.connection?.query as ContextUsageQuery | undefined;
    if (!query || runtime.status !== 'open' || typeof query.getContextUsage !== 'function') return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const unanswered = Symbol('unanswered');
      const answer = await Promise.race([query.getContextUsage({ detail: 'summary' }), new Promise<typeof unanswered>((resolve) => {
        timer = setTimeout(resolve, bound.timeoutMs ?? CLAUDE_CODE_CONTEXT_USAGE_TIMEOUT_MS, unanswered);
      })]);
      if (answer === unanswered) {
        bound.unanswered();
        return undefined;
      }
      return answer === undefined ? undefined : claudeCodeContextUsage(answer);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  const event = (turnId: AgentTurnId, type: string, payload: unknown): AgentProviderOutput => createClaudeCodeEventOutput({
    context: { sessionId, turnId }, occurredAt: runtime.now().toISOString(), event: { type, payload },
  });

  return Object.freeze({
    /** Every output the session publishes passes here, so a completed compaction admits a lower sample. */
    observe(output: AgentProviderOutput): void {
      if (output.kind !== 'event' || output.event.type !== 'item.completed') return;
      const item = output.event.payload as { itemKind?: string; status?: string };
      if (item.itemKind === 'context_compaction' && item.status === 'completed') compacted = true;
    },
    async outputs(turnId: AgentTurnId, signal?: AbortSignal): Promise<readonly AgentProviderOutput[]> {
      const usage = await read();
      if (signal?.aborted || !usage || JSON.stringify(usage) === JSON.stringify(published)) return [];
      if (published && usage.usedTokens < published.usedTokens && !compacted) {
        if (warned) return [];
        warned = true;
        return [event(turnId, 'runtime.warning', { code: 'claude_code_context_usage_not_reported',
          message: claudeCodeProviderFitted('Claude Code reported less context in use without a compaction; the Agent Protocol cannot report that change.') })];
      }
      published = usage;
      compacted = false;
      warned = false;
      return [event(turnId, 'context.usage.updated', usage)];
    },
  });
}

/** The turn's outputs with Claude's context usage published just before its terminal event. */
export function withClaudeCodeContextUsage(execution: AgentProviderTurnExecution, sampler: ClaudeCodeContextUsageSampler, signal?: AbortSignal)
  : AgentProviderTurnExecution {
  const outputs: AsyncIterable<AgentProviderOutput> = {
    [Symbol.asyncIterator]() {
      const reader = execution.outputs[Symbol.asyncIterator]();
      const held: AgentProviderOutput[] = [];
      const returned = new AbortController();
      const waiting = signal ? AbortSignal.any([signal, returned.signal]) : returned.signal;
      const end = { value: undefined, done: true } as const;
      return {
        async next(): Promise<IteratorResult<AgentProviderOutput>> {
          signal?.throwIfAborted();
          if (returned.signal.aborted) return end;
          const queued = held.shift();
          if (queued) return { value: queued, done: false };
          const next = await waitForClaudeCodeCaller(reader.next(), signal);
          if (next.done) return next;
          sampler.observe(next.value);
          if (next.value.kind !== 'event' || next.value.event.type !== 'turn.completed') return next;
          const samples = await waitForClaudeCodeCaller(sampler.outputs(execution.turnId, waiting), waiting, () => {
            signal?.throwIfAborted();
            return undefined;
          });
          if (samples === undefined) return end;
          held.push(...samples, next.value);
          return { value: held.shift()!, done: false };
        },
        async return() {
          returned.abort();
          await reader.return?.();
          return end;
        },
        async throw(error: unknown) {
          returned.abort();
          if (reader.throw) return reader.throw(error);
          await reader.return?.();
          throw error;
        },
      };
    },
  };
  return { ...execution, outputs };
}
