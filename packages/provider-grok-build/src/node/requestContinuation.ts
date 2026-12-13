// ------------------------------------------------------------------------------------------------
//                requestContinuation.ts - A member's answer as Grok's own native response
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from '@agen-ai/acp-transport';
import type { AgentRequestResolution } from '@agen-ai/agent-protocol';

import type {
  GrokBuildPendingRequest,
  GrokBuildTurnMappingState,
} from './mapperTypes.js';

export interface GrokBuildRequestContinuation {
  readonly pending: GrokBuildPendingRequest;
  /** Grok's response; null answers with Grok's own cancel. */
  readonly result: AcpJsonValue | null;
}

export class GrokBuildRequestContinuationError extends Error {
  constructor(readonly reasonCode: string) {
    super('The Grok Build request resolution did not match the retained request.');
    this.name = 'GrokBuildRequestContinuationError';
  }
}

export function parseGrokBuildRequestResolution(input: {
  readonly resolution: AgentRequestResolution;
  readonly state: GrokBuildTurnMappingState;
}): GrokBuildRequestContinuation {
  const pending = input.state.requests.get(input.resolution.requestId);
  if (!pending) throw new GrokBuildRequestContinuationError('grok_build_request_context_missing');
  if (pending.status === 'resolved' || pending.status === 'canceled') {
    throw new GrokBuildRequestContinuationError('grok_build_request_already_resolved');
  }
  try {
    return Object.freeze({ pending, result: pending.answer(input.resolution) });
  } catch {
    throw new GrokBuildRequestContinuationError('grok_build_request_resolution_invalid');
  }
}
