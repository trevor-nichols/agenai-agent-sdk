// ------------------------------------------------------------------------------------------------
//                compactionControl.ts - Compaction result and cancellation mapping
// ------------------------------------------------------------------------------------------------

import { AcpClientError, AcpProtocolError, AcpRemoteError, AcpRequestError } from '@agen-ai/acp-transport';
import {
  type AgentOperationInvocation,
  type AgentOperationResult,
  type AgentError,
} from '@agen-ai/agent-protocol';



import { GrokBuildNativeRuntimeError } from './nativeRuntime.js';
import { GROK_BUILD_COMPACT_CONTEXT_OPERATION_ID } from './interactionCatalog.js';
import { grokBuildRemoteFailure, grokBuildRemoteRejectedBeforeEffect } from './turnErrors.js';



export class GrokBuildInteractionOperationError extends Error {
  constructor(readonly reasonCode: string) {
    super('Grok Build session operation failed its exact interaction contract.');
    this.name = 'GrokBuildInteractionOperationError';
  }
}

export type PromptSettlement =
  | Readonly<{ kind: 'fulfilled'; value: unknown }>
  | Readonly<{ kind: 'rejected'; error: unknown }>;

type ValidatedPromptReceipt = Readonly<{ status: 'completed' | 'canceled' }>
  | Readonly<{ status: 'failed'; error: AgentError }>;

// ------------------------------------------------------------------------------------------------
//                Exact Compaction Protocol
// ------------------------------------------------------------------------------------------------

function record(value: unknown): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new GrokBuildInteractionOperationError(
      'grok_build_compaction_shape_invalid',
    );
  }
  return value as Readonly<Record<string, unknown>>;
}

export function validateInvocation(invocation: AgentOperationInvocation): void {
  if (
    invocation.operationId !== GROK_BUILD_COMPACT_CONTEXT_OPERATION_ID
    || invocation.expectedRevision !== 1
    || invocation.values.length !== 0
  ) {
    throw new GrokBuildInteractionOperationError(
      'grok_build_operation_invocation_unqualified',
    );
  }
}

export function validatePromptResponse(value: unknown): ValidatedPromptReceipt {
  const failed = (code: string, message: string): ValidatedPromptReceipt => ({
    status: 'failed', error: { category: 'provider', code, message, recovery: { kind: 'none' } },
  });
  switch (record(value).stopReason) {
    case 'end_turn': return { status: 'completed' };
    case 'cancelled': return { status: 'canceled' };
    case 'refusal': return failed('grok_build_compaction_refused', 'Grok Build refused to compact the context.');
    case 'max_tokens':
    case 'max_turn_requests': return failed('grok_build_compaction_limit_reached', 'Grok Build reached a turn limit while compacting the context.');
    default: return failed('grok_build_compaction_stop_unknown', 'Grok Build returned an unknown compaction outcome.');
  }
}

export function settlePrompt(promise: Promise<unknown>): Promise<PromptSettlement> {
  return promise.then(
    (value) => ({ kind: 'fulfilled' as const, value }),
    (error) => ({ kind: 'rejected' as const, error }),
  );
}

export function nativeCompactionReceipt(settlement: PromptSettlement | null, completionObserved: boolean): ValidatedPromptReceipt | undefined {
  if (settlement === null) return undefined;
  if (completionObserved && (settlement.kind === 'fulfilled' || settlement.error instanceof AcpRemoteError)) {
    return { status: 'completed' };
  }
  if (settlement.kind === 'fulfilled') return validatePromptResponse(settlement.value);
  if (settlement.error instanceof AcpRemoteError && grokBuildRemoteRejectedBeforeEffect(settlement.error)) return {
    status: 'failed', error: grokBuildRemoteFailure(settlement.error, 'grok-build.compact-context'),
  };
  return undefined;
}

/** ACP also forwards mapper and consumer failures verbatim; only native absence permits a checkpoint. */
export function isNativeUsageFailure(error: unknown): boolean {
  if (error instanceof GrokBuildNativeRuntimeError) {
    if (error.reasonCode === 'grok_build_process_exited' || error.reasonCode === 'grok_build_process_failed') return true;
    if (error.reasonCode !== 'grok_build_acp_protocol_failed' && error.reasonCode !== 'grok_build_acp_transport_failed') return false;
    error = error.cause;
  }
  // ACP's line framer also uses this class for stdout I/O faults, which leave native accounting unknown.
  if (error instanceof AcpProtocolError) return error.reasonCode === 'acp_stdout_stream_error';
  if (error instanceof AcpRemoteError) return true;
  if (error instanceof AcpRequestError) {
    return error.reasonCode === 'acp_request_deadline_exceeded' || error.reasonCode === 'acp_request_aborted';
  }
  return error instanceof AcpClientError
    && ['acp_peer_closed', 'acp_stdin_write_failed', 'acp_stdin_stream_error', 'acp_stdin_stream_closed'].includes(error.reasonCode);
}

export function createAbortWait(signal?: AbortSignal) {
  let remove: () => void = () => undefined;
  const promise = signal
    ? new Promise<Readonly<{ kind: 'aborted' }>>((resolve) => {
        const finish = () => resolve({ kind: 'aborted' });
        if (signal.aborted) {
          finish();
          return;
        }
        signal.addEventListener('abort', finish, { once: true });
        remove = () => signal.removeEventListener('abort', finish);
      })
    : new Promise<never>(() => undefined);
  return Object.freeze({ promise, dispose: remove });
}

export async function withinCancellationGrace<Settlement>(
  pending: Promise<Settlement>,
  timeoutMs: number,
): Promise<Settlement | null> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      pending,
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export function operationResult(
  invocation: AgentOperationInvocation,
  receipt: ValidatedPromptReceipt,
): AgentOperationResult {
  return Object.freeze({ invocationId: invocation.invocationId, ...receipt });
}

