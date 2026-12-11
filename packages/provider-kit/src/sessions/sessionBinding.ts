// ------------------------------------------------------------------------------------------------
//                sessionBinding.ts - Exact opaque host session identity and provider binding
// ------------------------------------------------------------------------------------------------

import {
  matchesAgentSessionBinding,
  parseAgentInstanceId,
  parseAgentSessionBinding,
  parseAgentSessionId,
  type AgentInstanceId,
  type AgentSessionBinding,
  type AgentSessionId,
} from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface ProviderSessionIdentity {
  readonly instanceId: AgentInstanceId;
  readonly sessionId: AgentSessionId;
}

export interface ProviderSessionBinding extends ProviderSessionIdentity {
  readonly providerBinding: AgentSessionBinding;
}

export class ProviderSessionBindingError extends Error {
  constructor(readonly kind: 'identity_mismatch' | 'binding_mismatch') {
    super(`Agent host session ${kind.replaceAll('_', ' ')}.`);
    this.name = 'ProviderSessionBindingError';
  }
}

// ------------------------------------------------------------------------------------------------
//                Identity And Binding
// ------------------------------------------------------------------------------------------------

export function createProviderSessionIdentity(
  input: ProviderSessionIdentity,
): ProviderSessionIdentity {
  return Object.freeze({
    instanceId: parseAgentInstanceId(input.instanceId),
    sessionId: parseAgentSessionId(input.sessionId),
  });
}

export function createProviderRuntimeSessionBinding(
  identity: ProviderSessionIdentity,
  providerBinding: AgentSessionBinding,
): ProviderSessionBinding {
  return Object.freeze({
    ...createProviderSessionIdentity(identity),
    providerBinding: parseAgentSessionBinding(providerBinding),
  });
}

export function providerSessionIdentitiesEqual(
  left: ProviderSessionIdentity,
  right: ProviderSessionIdentity,
): boolean {
  return left.instanceId === right.instanceId && left.sessionId === right.sessionId;
}

export function assertProviderSessionIdentity(
  expected: ProviderSessionIdentity,
  actual: ProviderSessionIdentity,
): void {
  if (!providerSessionIdentitiesEqual(expected, actual)) {
    throw new ProviderSessionBindingError('identity_mismatch');
  }
}

export function assertProviderSessionBinding(
  expected: ProviderSessionBinding,
  identity: ProviderSessionIdentity,
  providerBinding: AgentSessionBinding,
): void {
  if (!providerSessionIdentitiesEqual(expected, identity)) {
    throw new ProviderSessionBindingError('identity_mismatch');
  }
  if (!matchesAgentSessionBinding(expected.providerBinding, providerBinding)) {
    throw new ProviderSessionBindingError('binding_mismatch');
  }
}

export function providerSessionRegistryKey(
  identity: ProviderSessionIdentity,
): string {
  return JSON.stringify([identity.instanceId, identity.sessionId]);
}

export function providerInstanceRegistryKey(
  identity: ProviderSessionIdentity,
): string {
  return identity.instanceId;
}
