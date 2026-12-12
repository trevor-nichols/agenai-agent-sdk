// ------------------------------------------------------------------------------------------------
//                providerOutput.ts - Shared neutral technical output construction
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import {
  createAgentLifecycleOutput,
  createAgentProviderReadiness,
  type AgentProcessLifecycleType,
  type AgentProviderLifecycleOutput,
  type AgentProviderReadiness,
  type AgentProviderReadinessStatus,
} from '@agen-ai/agent-runtime';

// ------------------------------------------------------------------------------------------------
//                Lifecycle And Readiness
// ------------------------------------------------------------------------------------------------

export function createProviderLifecycleOutput(input: {
  readonly type: AgentProcessLifecycleType;
  readonly occurredAt: string;
  readonly message?: string;
  readonly exitCode?: number;
  readonly error?: AgentError;
  readonly diagnostics?: unknown;
}): AgentProviderLifecycleOutput {
  return createAgentLifecycleOutput({
    type: input.type,
    occurredAt: input.occurredAt,
    ...(input.message === undefined ? {} : { message: input.message }),
    ...(input.exitCode === undefined ? {} : { exitCode: input.exitCode }),
    ...(input.error === undefined ? {} : { error: input.error }),
  });
}

export function createProviderReadiness(input: {
  readonly status: AgentProviderReadinessStatus;
  readonly checkedAt: string;
  readonly version?: string;
  readonly reason?: AgentError;
  readonly reasonCode?: string;
  readonly message?: string;
  readonly diagnostics?: unknown;
  readonly diagnosticsBytesLimit?: number;
}): AgentProviderReadiness {
  const reason: AgentError | undefined =
    input.reason ??
    (input.reasonCode
      ? {
          code: input.reasonCode,
          message: input.message ?? input.reasonCode,
          category: 'unknown',
          recovery: { kind: 'unknown' },
        }
      : undefined);
  return createAgentProviderReadiness({
    status: input.status,
    checkedAt: input.checkedAt,
    ...(input.version === undefined ? {} : { version: input.version }),
    ...(reason === undefined ? {} : { reason }),
    diagnostics: input.diagnostics ?? {},
    ...(input.diagnosticsBytesLimit === undefined
      ? {}
      : { diagnosticsBytesLimit: input.diagnosticsBytesLimit }),
  });
}
