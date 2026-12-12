// ------------------------------------------------------------------------------------------------
//                instanceBoundary.ts - Warning delivery after credential checks at the public driver
// ------------------------------------------------------------------------------------------------

import type { AgentProviderAdapter, AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';
import { handOverGrokBuildEffortOmissionWarning, isGrokBuildEffortOmissionWarning } from './effortOmissions.js';

function withTurnWarningHandoff(outputs: AsyncIterable<AgentProviderOutput>, signal?: AbortSignal): AsyncIterable<AgentProviderOutput> {
  return {
    [Symbol.asyncIterator]() {
      const reader = outputs[Symbol.asyncIterator]();
      let withdrawn = false;
      return {
        async next() {
          while (!withdrawn) {
            const result = await reader.next();
            if (withdrawn) break;
            if (result.done || !isGrokBuildEffortOmissionWarning(result.value)) return result;
            if (!signal?.aborted && handOverGrokBuildEffortOmissionWarning(result.value)) return result;
          }
          return { done: true, value: undefined };
        },
        async return(value?: unknown) {
          withdrawn = true;
          return reader.return ? reader.return(value) : { done: true, value };
        },
      };
    },
  };
}

function withSessionWarningHandoff(session: AgentProviderSession): AgentProviderSession {
  const { configuration } = session;
  return Object.freeze<AgentProviderSession>({
    ...session,
    startTurn(input) {
      const execution = session.startTurn(input);
      return Object.freeze({ ...execution, outputs: withTurnWarningHandoff(execution.outputs, input.signal) });
    },
    configuration: configuration.kind !== 'selectable' ? configuration : Object.freeze({
      ...configuration,
      async applyConfigurationSelection(input: Parameters<typeof configuration.applyConfigurationSelection>[0]) {
        const receipt = await configuration.applyConfigurationSelection(input);
        if (!receipt.outputs?.some(isGrokBuildEffortOmissionWarning)) return receipt;
        const kept = receipt.outputs.filter((output) => !isGrokBuildEffortOmissionWarning(output)
          || (!input.signal?.aborted && handOverGrokBuildEffortOmissionWarning(output)));
        if (kept.length === receipt.outputs.length) return receipt;
        const { outputs: _outputs, ...settlement } = receipt;
        return kept.length > 0 ? { ...settlement, outputs: kept } : settlement;
      },
    }),
  });
}

/** Wrap only the ports carrying omission warnings, outside the credential guard. */
export function withGrokBuildWarningHandoff(adapter: AgentProviderAdapter): AgentProviderAdapter {
  const { resumption, branching } = adapter;
  return Object.freeze<AgentProviderAdapter>({
    ...adapter,
    async createSession(input) { return withSessionWarningHandoff(await adapter.createSession(input)); },
    resumption: resumption.kind !== 'supported' ? resumption : Object.freeze({
      ...resumption,
      async resumeSession(input: Parameters<typeof resumption.resumeSession>[0]) {
        return withSessionWarningHandoff(await resumption.resumeSession(input));
      },
    }),
    branching: branching.kind !== 'through_turn' ? branching : Object.freeze({
      ...branching,
      async branchSession(input: Parameters<typeof branching.branchSession>[0]) {
        return withSessionWarningHandoff(await branching.branchSession(input));
      },
    }),
  });
}
