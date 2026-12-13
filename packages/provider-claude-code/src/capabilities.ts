// ------------------------------------------------------------------------------------------------
//                capabilities.ts - Agent Protocol capabilities of the native Claude Code provider (D11)
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS, AGENT_OUTPUT_SCHEMA_PROFILE, AGENT_PROTOCOL_VERSION, parseAgentCapabilities,
  type AgentCapabilities,
} from '@agen-ai/agent-protocol';

import { CLAUDE_CODE_ENVIRONMENT_CAPABILITY, CLAUDE_CODE_TOKEN_USAGE_CAPABILITY, claudeCodeInputCapability } from './capabilityValues.js';
import { CLAUDE_CODE_PROVIDER_KEY } from './identity.js';

export const CLAUDE_CODE_LOGIN_FLOWS = ['terminal'] as const;

export interface CreateClaudeCodeCapabilitiesInput {
  /** The driver's credential route; omitted, the user's logged-in Claude Code, as the driver defaults to. */
  readonly credentials?: 'harness-login' | 'api-key';
}

/** What an instance declares on that route with the driver's other options left at their defaults. */
export function createClaudeCodeCapabilities(input: CreateClaudeCodeCapabilitiesInput = {}): AgentCapabilities {
  return claudeCodeRouteCapabilities(input.credentials === 'api-key' ? 'api_key' : 'harness_login');
}

/** Login and sign-out exist only on the logged-in route: with an API key, Claude's status reports that key. */
export function claudeCodeRouteCapabilities(route: 'api_key' | 'harness_login'): AgentCapabilities {
  const unsupported = { kind: 'unsupported' } as const;
  return parseAgentCapabilities({
    protocolVersion: AGENT_PROTOCOL_VERSION,
    providerKey: CLAUDE_CODE_PROVIDER_KEY,
    sessions: { create: true, resume: true, branch: { kind: 'through_turn' } },
    turns: {
      structuredOutput: {
        kind: 'supported', mechanism: 'native', schemaProfile: AGENT_OUTPUT_SCHEMA_PROFILE, scope: 'session',
        maxSchemaBytes: 16_384, maxOutputBytes: 16_384, resume: false, branch: false,
      },
      interactionModes: ['default', 'plan'],
      interrupt: true,
      steer: { kind: 'supported', input: claudeCodeInputCapability() },
    },
    requests: {
      approval: {
        kind: 'supported', providerManagedRemembrance: true,
        modes: [{ persistence: 'once', scopeKinds: ['exact_action'] }, { persistence: 'session', scopeKinds: ['all_edits'] }],
      },
      elicitation: {
        kind: 'supported', fieldKinds: ['text', 'single_select', 'multi_select', 'boolean', 'confirmation'], maxFields: 16, sensitiveFields: false,
      },
    },
    context: {
      usage: { kind: 'supported', measurementScopes: ['session'] },
      compaction: { kind: 'supported', triggers: ['automatic', 'manual'], sameSessionContinuation: true },
    },
    tokenUsage: CLAUDE_CODE_TOKEN_USAGE_CAPABILITY,
    input: claudeCodeInputCapability(),
    output: { streaming: true, plans: true, fileChanges: 'structured', artifactKinds: ['plan'] },
    configuration: { kind: 'selectable', fieldKinds: ['single_select'], maxFields: 3 },
    operations: {
      kind: 'supported', operationKinds: ['session_control'], fieldKinds: ['text'], executionModes: ['immediate'],
      maxOperations: 1, maxFieldsPerOperation: 1,
    },
    managedContent: unsupported,
    integrations: unsupported,
    environment: { instance: CLAUDE_CODE_ENVIRONMENT_CAPABILITY, session: CLAUDE_CODE_ENVIRONMENT_CAPABILITY },
    collaboration: {
      kind: 'supported', roles: ['delegate'], controlActions: ['stop', 'inspect'],
      maxDepth: AGENT_COLLABORATION_GRAPH_LIMITS.maxDepth,
      maxChildrenPerNode: AGENT_COLLABORATION_GRAPH_LIMITS.maxChildrenPerNode,
      maxActiveNodes: AGENT_COLLABORATION_GRAPH_LIMITS.maxActiveNodes,
    },
    generatedResources: unsupported,
    authentication: route === 'harness_login' ? { kind: 'supported', flows: CLAUDE_CODE_LOGIN_FLOWS } : unsupported,
    versionReporting: true,
  });
}
