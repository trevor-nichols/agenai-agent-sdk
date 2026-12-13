// ------------------------------------------------------------------------------------------------
//                usageOutput.ts - Missing-accounting checkpoints on the original turn or operation owner
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';
import type { GrokBuildTurnMappingContext, GrokBuildTurnMappingState } from './mapperTypes.js';
import type { GrokBuildIdleGap } from './turnRouter.js';

export function* grokBuildUsageCheckpoint(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly reason: 'not_reported' | 'native_result_incomplete' | 'observation_interrupted';
}): Iterable<AgentProviderOutput> {
  const { context, state } = input;
  if (!state.tokenUsage || state.usageCheckpointed || (input.reason === 'not_reported' && state.usageObservation)) return;
  state.usageCheckpointed = true;
  yield createGrokBuildRuntimeEvent(context, input.occurredAt, null, {
    type: 'usage.observed', providerRefs: grokBuildProviderRefs(context), payload: state.tokenUsage.checkpoint(input.reason),
  });
}

/** What the provider's idle buffer dropped since the last turn: usage becomes uncertain and lost statuses are reported. */
export function* grokBuildIdleGapOutputs(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly state: GrokBuildTurnMappingState;
  readonly occurredAt: string;
  readonly gap: GrokBuildIdleGap;
}): Iterable<AgentProviderOutput> {
  if (input.gap.updates > 0) {
    yield createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
      type: 'runtime.warning',
      providerRefs: grokBuildProviderRefs(input.context),
      payload: {
        code: 'grok_build_idle_updates_dropped',
        message: `Grok reported ${input.gap.updates} subagent update(s) between turns beyond the provider's buffer; they were not delivered.`,
      },
    });
  }
  if (input.gap.usage) yield* grokBuildUsageCheckpoint({ ...input, reason: 'observation_interrupted' });
}
