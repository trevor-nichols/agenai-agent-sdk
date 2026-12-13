// ------------------------------------------------------------------------------------------------
//                turnEvents.ts - Grok Build retained turn event semantics - Dependencies: ACP
// ------------------------------------------------------------------------------------------------

import type { AcpJsonValue } from '@agen-ai/acp-transport';
import type { AgentError } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { GrokBuildPendingRequest } from './mapperTypes.js';
import type { GrokBuildNativeRequest } from './nativeRequests.js';
import type { GrokBuildIdleGap, GrokBuildTurnNotification } from './turnRouter.js';

// ------------------------------------------------------------------------------------------------
//                Provider Event Union
// ------------------------------------------------------------------------------------------------

export type GrokBuildTurnQueueEvent =
  | Readonly<{ kind: 'request_unavailable'; pending: GrokBuildPendingRequest }>
  | Readonly<{
      kind: 'request_resolved';
      pending: GrokBuildPendingRequest;
      outputs: readonly AgentProviderOutput[];
    }>
  | Readonly<{ kind: 'notification'; notification: GrokBuildTurnNotification }>
  | Readonly<{ kind: 'request'; request: GrokBuildNativeRequest }>
  | Readonly<{ kind: 'idle_gap'; gap: GrokBuildIdleGap }>
  | Readonly<{ kind: 'prompt_completed'; response: AcpJsonValue }>
  | Readonly<{ kind: 'prompt_rejected'; failure: AgentError }>
  | Readonly<{ kind: 'prompt_failed'; error: Error }>
  | Readonly<{ kind: 'session_failed'; error: Error }>;
