// ------------------------------------------------------------------------------------------------
//                capabilities.ts - What the OpenCode provider does, declared once - Dependencies: Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_PROTOCOL_VERSION,
  parseAgentCapabilities,
  parseAgentProviderKey,
  parseAgentTokenUsageCapability,
  type AgentCapabilities,
  type AgentManagedContentCatalog,
  type AgentOperationInputCapability,
  type AgentTokenUsageCapability,
} from '@agen-ai/agent-protocol';

export const OPENCODE_PROVIDER_KEY = parseAgentProviderKey('opencode');

/** Skills and agents one prompt may reference. */
export const OPENCODE_CONTENT_REFERENCES_MAX = 8;

/** `agent`, `model` and `variant`, each with `opencode-default`. */
export const OPENCODE_CONFIGURATION_FIELD_COUNT = 3;

const ENVIRONMENT_DOMAINS = Object.freeze(['content', 'commands', 'integrations'] as const);

/** OpenCode's own skills, agents, commands and MCP servers, read live for a working directory or from a session's server. */
export const OPENCODE_HARNESS_ENVIRONMENT = Object.freeze({
  instance: Object.freeze({ kind: 'read' as const, domains: ENVIRONMENT_DOMAINS }),
  session: Object.freeze({ kind: 'read' as const, domains: ENVIRONMENT_DOMAINS }),
});

// ------------------------------------------------------------------------------------------------
//                Usage And Input
// ------------------------------------------------------------------------------------------------

/**
 * OpenCode reports each session's cumulative tokens (`session.usage.updated`, disjoint input, cache and
 * output buckets); a parent's totals exclude its subagents. The session total sums the bound session and
 * every subagent session below it, so usage counts subagent work and stays monotonic.
 */
export const OPENCODE_SESSION_USAGE_VIEW = Object.freeze({
  viewId: 'opencode-session-tree-bound',
  authority: 'authoritative',
  accounting: 'snapshot',
  population: Object.freeze({ descendants: 'included', auxiliary: 'unknown' }),
  countBasis: Object.freeze({ modelCalls: 'observed', turns: 'unsupported' }),
} as const);

const REPORTED_COUNTERS = [
  'inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens', 'reasoningOutputTokens', 'modelCalls',
] as const;

export const OPENCODE_TOKEN_USAGE_CAPABILITY: AgentTokenUsageCapability = parseAgentTokenUsageCapability({
  kind: 'supported',
  views: [{ view: OPENCODE_SESSION_USAGE_VIEW, scopeKind: 'materialization', reportedCounters: REPORTED_COUNTERS, attribution: ['unknown'] }],
});

/**
 * Inline `data:` images OpenCode accepts while its model takes image input, and references to the skills and agents a
 * session's environment lists (OpenCode's prompt `skills` and `agents`), in a turn's prompt and in a steer alike.
 */
export const OPENCODE_RUN_INPUT_CAPABILITY: AgentOperationInputCapability = Object.freeze({
  contentReferences: Object.freeze({ kind: 'supported' as const, maxReferences: OPENCODE_CONTENT_REFERENCES_MAX, arguments: false,
    textFormats: Object.freeze({ prompt: 'unrestricted' as const, arguments: 'unrestricted' as const }) }),
  text: true as const,
  images: Object.freeze({
    kind: 'supported' as const,
    sourceKinds: Object.freeze(['local_file'] as const),
    mediaTypes: Object.freeze(['image/png', 'image/jpeg', 'image/webp'] as const),
    maxImages: 6,
    maxBytesPerImage: 3_932_160,
    maxTotalBytes: 23_592_960,
    maxWidthPixels: 2_000,
    maxHeightPixels: 2_000,
    maxPixelsPerImage: 4_000_000,
    supportsImageOnly: true,
  }),
});

// ------------------------------------------------------------------------------------------------
//                Capabilities
// ------------------------------------------------------------------------------------------------

/**
 * OpenCode runs as shipped: its own tools, agents, permission rules and subagents. Approvals carry OpenCode's
 * `once`, `always` (remembered by OpenCode itself) and `reject`; questions are its `question` forms; plans
 * come from its todos and its own plan agent; configuration lists the installed OpenCode's agents, models
 * and variants; subagent sessions are collaboration nodes; logins are OpenCode's own provider OAuth.
 * Managed prompts exist only when the application supplies a catalog of its own.
 */
export function createOpenCodeCapabilities(input: Readonly<{ managedContent?: AgentManagedContentCatalog }> = {}): AgentCapabilities {
  const prompts = input.managedContent?.entries.length ?? 0;
  return parseAgentCapabilities({
    environment: OPENCODE_HARNESS_ENVIRONMENT,
    protocolVersion: AGENT_PROTOCOL_VERSION,
    providerKey: OPENCODE_PROVIDER_KEY,
    sessions: { create: true, resume: true, branch: { kind: 'through_turn' } },
    turns: {
      structuredOutput: { kind: 'unsupported' },
      interactionModes: ['default', 'plan'],
      interrupt: true,
      steer: { kind: 'supported', input: OPENCODE_RUN_INPUT_CAPABILITY },
    },
    requests: {
      approval: {
        kind: 'supported',
        providerManagedRemembrance: true,
        modes: [{ persistence: 'once', scopeKinds: ['exact_action'] }],
      },
      elicitation: {
        kind: 'supported',
        fieldKinds: ['text', 'single_select', 'multi_select', 'boolean', 'confirmation'],
        maxFields: 16,
        sensitiveFields: false,
      },
    },
    context: {
      usage: { kind: 'unsupported' },
      compaction: { kind: 'supported', triggers: ['automatic', 'manual'], sameSessionContinuation: true },
    },
    tokenUsage: OPENCODE_TOKEN_USAGE_CAPABILITY,
    input: OPENCODE_RUN_INPUT_CAPABILITY,
    output: { streaming: true, plans: true, fileChanges: 'structured', artifactKinds: ['plan'] },
    configuration: { kind: 'selectable', fieldKinds: ['single_select'], maxFields: OPENCODE_CONFIGURATION_FIELD_COUNT },
    operations: {
      kind: 'supported',
      operationKinds: ['session_control'],
      fieldKinds: [],
      executionModes: ['immediate'],
      maxOperations: 4,
      maxFieldsPerOperation: 0,
    },
    managedContent: prompts > 0 ? { kind: 'supported', contentKinds: ['prompt'], maxEntries: prompts } : { kind: 'unsupported' },
    integrations: { kind: 'unsupported' },
    collaboration: {
      kind: 'supported',
      roles: ['delegate'],
      controlActions: ['steer', 'stop', 'inspect'],
      maxDepth: AGENT_COLLABORATION_GRAPH_LIMITS.maxDepth,
      maxChildrenPerNode: AGENT_COLLABORATION_GRAPH_LIMITS.maxChildrenPerNode,
      maxActiveNodes: AGENT_COLLABORATION_GRAPH_LIMITS.maxActiveNodes,
    },
    generatedResources: { kind: 'unsupported' },
    authentication: { kind: 'supported', flows: ['device_code', 'browser'] },
    versionReporting: true,
  });
}
