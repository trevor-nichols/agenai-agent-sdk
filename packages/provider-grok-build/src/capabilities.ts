// ------------------------------------------------------------------------------------------------
//                capabilities.ts - Agent Protocol capabilities of the native Grok adapter
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_PROTOCOL_VERSION,
  parseAgentCapabilities,
  type AgentCapabilities,
  type AgentManagedContentCatalog,
} from '@agen-ai/agent-protocol';
import { GROK_BUILD_TOKEN_USAGE_CAPABILITY } from './usageCapability.js';
import { GROK_BUILD_PROVIDER_KEY } from './identity.js';
import { grokBuildRunInputCapability } from './inputCapability.js';
import { GROK_BUILD_ENVIRONMENT_CAPABILITY } from './harnessProfile.js';
import type { GrokBuildCredentials } from './options.js';
import { grokBuildAuthMode } from './authenticationRoute.js';

export const GROK_BUILD_AUTHENTICATION_FLOWS = ['device_code', 'browser'] as const;
export const GROK_BUILD_CONFIGURATION_FIELD_COUNT = 3;
export interface GrokBuildCapabilityOptions {
  readonly credentials?: GrokBuildCredentials;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly managedContent?: AgentManagedContentCatalog;
}

export function createGrokBuildCapabilities(input: GrokBuildCapabilityOptions = {}): AgentCapabilities {
  const unsupported = { kind: 'unsupported' } as const;
  const managedKinds = [...new Set(input.managedContent?.entries.map((entry) => entry.kind))];
  return parseAgentCapabilities({
    protocolVersion: AGENT_PROTOCOL_VERSION,
    providerKey: GROK_BUILD_PROVIDER_KEY,
    sessions: { create: true, resume: true, branch: { kind: 'through_turn' } },
    turns: { structuredOutput: unsupported, interactionModes: ['default', 'plan'], interrupt: true, steer: { kind: 'supported', input: grokBuildRunInputCapability() } },
    requests: {
      approval: { kind: 'supported', providerManagedRemembrance: true, modes: [{ persistence: 'once', scopeKinds: ['exact_action'] }] },
      elicitation: { kind: 'supported', fieldKinds: ['text', 'single_select', 'multi_select', 'boolean', 'confirmation'], maxFields: 16, sensitiveFields: false },
    },
    context: {
      usage: { kind: 'supported', measurementScopes: ['materialization'] },
      compaction: { kind: 'supported', triggers: ['automatic', 'manual'], sameSessionContinuation: true },
    },
    tokenUsage: GROK_BUILD_TOKEN_USAGE_CAPABILITY,
    input: grokBuildRunInputCapability(),
    output: { streaming: true, plans: true, fileChanges: 'structured', artifactKinds: ['plan'] },
    configuration: { kind: 'selectable', fieldKinds: ['single_select'], maxFields: GROK_BUILD_CONFIGURATION_FIELD_COUNT },
    operations: {
      kind: 'supported', operationKinds: ['session_control'], fieldKinds: ['text'], executionModes: ['immediate'],
      maxOperations: 1, maxFieldsPerOperation: 1,
    },
    managedContent: managedKinds.length === 0 ? unsupported : {
      kind: 'supported', contentKinds: managedKinds, maxEntries: input.managedContent?.entries.length,
    },
    integrations: unsupported,
    environment: { instance: GROK_BUILD_ENVIRONMENT_CAPABILITY, session: GROK_BUILD_ENVIRONMENT_CAPABILITY },
    collaboration: {
      kind: 'supported', roles: ['delegate'], controlActions: ['inspect'],
      maxDepth: AGENT_COLLABORATION_GRAPH_LIMITS.maxDepth,
      maxChildrenPerNode: AGENT_COLLABORATION_GRAPH_LIMITS.maxChildrenPerNode,
      maxActiveNodes: AGENT_COLLABORATION_GRAPH_LIMITS.maxActiveNodes,
    },
    generatedResources: unsupported,
    authentication: grokBuildAuthMode(input.credentials, input.env) === 'harness_login'
      ? { kind: 'supported', flows: GROK_BUILD_AUTHENTICATION_FLOWS }
      : unsupported,
    versionReporting: true,
  });
}
