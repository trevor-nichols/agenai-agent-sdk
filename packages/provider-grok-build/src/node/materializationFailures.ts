// ------------------------------------------------------------------------------------------------
//                materializationFailures.ts - Stable session and native startup failures
// ------------------------------------------------------------------------------------------------

import { SessionMaterializationLifecycleError } from '@agen-ai/provider-kit';
import { AcpRemoteError } from '@agen-ai/acp-transport';
import { GrokBuildNativeRuntimeError } from './nativeContracts.js';
import { GrokBuildSessionSettingsError } from './sessionSettings.js';
import { grokBuildRemoteFailure } from './turnErrors.js';
import { GrokBuildSessionRuntimeError } from './turnReservation.js';

export function translateLifecycleError(error: unknown): never {
  if (!(error instanceof SessionMaterializationLifecycleError)) throw error;
  const reasonCode = {
    disposed: 'grok_build_session_runtime_disposed',
    provider_conversation_mismatch: 'grok_build_session_mismatch',
    start_canceled: 'grok_build_session_start_canceled',
    start_conflict: 'grok_build_session_start_conflict',
  } as const;
  throw new GrokBuildSessionRuntimeError(reasonCode[error.kind]);
}

export function normalizeLifecycleFailure(error: unknown, reasonCode: string): Error {
  return error instanceof Error
    ? error
    : new GrokBuildSessionRuntimeError(reasonCode);
}

export function translateConfigurationOpeningFailure(error: unknown): never {
  // Setters reconcile their own errors. A raw correlated error here rejected opening the replacement.
  if (error instanceof AcpRemoteError) throw new GrokBuildSessionSettingsError(grokBuildRemoteFailure(error, 'grok-build.configuration'));
  throw error;
}

/** Grok's own exit, output closure or ACP failure that ended a startup, also when its cleanup failed too. */
export function startupProcessFailure(failure: unknown): GrokBuildNativeRuntimeError | undefined {
  const candidates = failure instanceof AggregateError ? [failure, ...failure.errors] : [failure];
  return candidates.find((candidate): candidate is GrokBuildNativeRuntimeError => (
    candidate instanceof GrokBuildNativeRuntimeError && candidate.processDiagnostics !== undefined
  ));
}
