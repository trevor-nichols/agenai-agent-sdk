// ------------------------------------------------------------------------------------------------
//                unmatchedResponses.ts - Responses Grok wrote with no pending request
// ------------------------------------------------------------------------------------------------

import type { AcpClient } from '@agen-ai/acp-transport';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createGrokBuildRuntimeEvent, grokBuildProviderRefs } from './mapperEvent.js';
import type { GrokBuildTurnMappingContext } from './mapperTypes.js';

/** The transport's note for each response it ignored; `total` counts every one so far. */
const IGNORED_RESPONSE_NOTE = /^acp_unmatched_response_ignored total=(\d+) /u;

/**
 * Grok 1.0.88 in an empty `GROK_HOME` can answer a `skills-reload` request nobody sent, and a late answer can
 * follow a request that timed out or was aborted. The ACP client drops such a response; this returns how many
 * it dropped since the last call.
 */
export function createGrokBuildIgnoredResponseCounter(client: Pick<AcpClient, 'diagnostics'>): () => number {
  let reported = 0;
  return () => {
    let total = reported;
    for (const line of client.diagnostics()) {
      const match = IGNORED_RESPONSE_NOTE.exec(line);
      if (match) total = Math.max(total, Number(match[1]));
    }
    const fresh = total - reported;
    reported = total;
    return fresh;
  };
}

export function* grokBuildIgnoredResponseWarning(input: {
  readonly context: GrokBuildTurnMappingContext;
  readonly occurredAt: string;
  readonly count: number;
}): Iterable<AgentProviderOutput> {
  if (input.count === 0) return;
  yield createGrokBuildRuntimeEvent(input.context, input.occurredAt, null, {
    type: 'runtime.warning',
    providerRefs: grokBuildProviderRefs(input.context),
    payload: {
      code: 'grok_build_unmatched_response_ignored',
      message: `Grok wrote ${input.count} response(s) with no pending request; the provider ignored them and the session continued.`,
    },
  });
}
