// ------------------------------------------------------------------------------------------------
//                publicApi.typecheck.ts - Provider author contracts with the public protocol and runtime
// ------------------------------------------------------------------------------------------------

import type { AgentCapabilities, AgentProviderKey } from '@agen-ai/agent-protocol';
import type {
  ProviderDescription,
  ProviderDiagnostic,
  ProviderDisplayPolicy,
  ProviderInterruptTurnContext,
  ProviderLimits,
  ProviderResolveRequestContext,
  ProviderRunTurnContext,
  ProviderStderrOption,
  ProviderSteerTurnContext,
} from '../src/index.js';

export function describeProvider(providerKey: AgentProviderKey, capabilities: AgentCapabilities): ProviderDescription {
  return {
    providerKey,
    displayName: 'Fixture',
    harness: { kind: 'cli', command: 'fixture', installation: 'Use the harness installer.' },
    platforms: ['darwin', 'linux'],
    authentication: { apiKey: ['FIXTURE_API_KEY'], harnessLogin: [{ flow: 'device_code', label: 'Device code' }] },
    recordedRelease: '0.1.0',
    capabilities,
  };
}

export const limits: ProviderLimits = { processStartTimeoutMs: 100, requestTimeoutMs: 1000, cancelGraceMs: 50 };
export const diagnostic: ProviderDiagnostic = { reasonCode: 'process_exit', exitCode: 1, signal: null, stderrBytes: 12 };
export const stderr: ProviderStderrOption = (chunk) => { chunk.subarray(0, 8); };
export const displayPolicy: ProviderDisplayPolicy = (value, context) => context.kind === 'identity' ? value : value.trim();

export function nativeConversation(
  context: ProviderRunTurnContext | ProviderResolveRequestContext | ProviderInterruptTurnContext | ProviderSteerTurnContext,
): string {
  return context.providerConversationId;
}

// ------------------------------------------------------------------------------------------------
//                One-use controls
// ------------------------------------------------------------------------------------------------

import type { ControlApproval, ControlOptions, ControlResult } from '../src/index.js';

export function acceptControlledLaunch(result: ControlResult<'example', { readonly mode: 'plan' }, 'mode'>,
  host: ControlOptions<'example'>): ControlApproval<'example'> | null {
  if (result.kind === 'rejected') return null;
  const { launch } = result;
  const approved = host.readApproval(launch.proposal.scope);
  return approved === launch.approval ? approved : null;
}

// @ts-expect-error A plain object cannot approve a launch.
export const inventedApproval: ControlApproval<'example'> = {};
