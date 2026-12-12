// ------------------------------------------------------------------------------------------------
//                capabilities.ts - What the native Codex provider declares - Dependencies: Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  AGENT_COLLABORATION_GRAPH_LIMITS,
  AGENT_OUTPUT_SCHEMA_BYTES_LIMIT,
  AGENT_OUTPUT_SCHEMA_PROFILE,
  AGENT_OUTPUT_VALUE_BYTES_LIMIT,
  AGENT_PROTOCOL_VERSION,
  parseAgentCapabilities,
  parseAgentProviderKey,
  parseAgentTokenUsageCapability,
  type AgentCapabilities,
  type AgentContextMeasurementScope,
  type AgentImageInputCapability,
  type AgentOperationInputCapability,
} from '@agen-ai/agent-protocol';
import { AGENT_ARTIFACT_CANDIDATE_MAX_BYTES } from '@agen-ai/agent-runtime';

import { CODEX_NATIVE_PERMISSION_FIELDS } from './permissionFields.js';

// ------------------------------------------------------------------------------------------------
//                Shared Values
// ------------------------------------------------------------------------------------------------

export const CODEX_HARNESS_ENVIRONMENT = Object.freeze({
  instanceObservation: 'read',
  observation: 'read_and_watch',
  domains: Object.freeze(['content', 'extensions', 'integrations'] as const),
} as const);

export const CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN = 100;

/**
 * One authoritative snapshot series for the session: each thread's latest cumulative total, the
 * session's own and every subagent's, so descendants are included.
 */
export const CODEX_THREAD_USAGE_VIEW = Object.freeze({
  viewId: 'codex-thread-usage',
  authority: 'authoritative',
  accounting: 'snapshot',
  population: Object.freeze({ descendants: 'included', auxiliary: 'unknown' }),
  countBasis: Object.freeze({ modelCalls: 'unsupported', turns: 'unsupported' }),
} as const);
/**
 * Cached input is inside input and reasoning inside output, per Codex's own non-cached and blended
 * arithmetic. Responses `cache_write_tokens` is a serde default outside the documented usage object,
 * so its zero is not a measurement and `totalTokens` is never mapped.
 */
export const CODEX_REPORTED_COUNTERS = Object.freeze(
  ['inputTokens', 'cacheReadInputTokens', 'outputTokens', 'reasoningOutputTokens'] as const,
);
export const CODEX_TOKEN_USAGE_CAPABILITY = parseAgentTokenUsageCapability({
  kind: 'supported',
  views: [{ view: CODEX_THREAD_USAGE_VIEW, scopeKind: 'materialization', reportedCounters: CODEX_REPORTED_COUNTERS, attribution: ['unknown'] }],
});
/** Occupancy belongs to Codex's persisted thread, so it stays comparable when the session rematerializes. */
export const CODEX_CONTEXT_MEASUREMENT_SCOPE = 'session' satisfies AgentContextMeasurementScope;

/** Codex reads `localImage` inputs itself; these bounds keep one turn's images reasonable for a model request. */
const CODEX_IMAGE_CAPABILITY: Extract<AgentImageInputCapability, { kind: 'supported' }> = Object.freeze({
  kind: 'supported',
  sourceKinds: Object.freeze(['local_file'] as const),
  mediaTypes: Object.freeze(['image/png', 'image/jpeg', 'image/webp'] as const),
  maxImages: 6,
  maxBytesPerImage: 10 * 1_024 * 1_024,
  maxTotalBytes: 25 * 1_024 * 1_024,
  maxWidthPixels: 6_000,
  maxHeightPixels: 6_000,
  maxPixelsPerImage: 36_000_000,
  supportsImageOnly: true,
});

export function codexRunInputCapability(): AgentOperationInputCapability {
  return Object.freeze({
    text: true as const,
    images: CODEX_IMAGE_CAPABILITY,
    contentReferences: Object.freeze({ kind: 'supported', maxReferences: 16, arguments: true, textFormats: Object.freeze({ prompt: 'unrestricted', arguments: 'unrestricted' }) }),
  });
}

/** `turn/steer` takes the same `UserInput` items as `turn/start`. */
export function codexSteerInputCapability(): AgentOperationInputCapability {
  return codexRunInputCapability();
}

// ------------------------------------------------------------------------------------------------
//                Capabilities
// ------------------------------------------------------------------------------------------------

export interface CreateCodexCapabilitiesInput {
  /** An API-key instance never starts a ChatGPT login; the default route is the user's logged-in Codex. */
  readonly credentials?: 'harness-login' | 'api-key';
  /** Entries in the application's managed content catalog; absent, managed content is unsupported. */
  readonly managedContentEntries?: number;
}

/**
 * The installed Codex runs as OpenAI ships it, so capabilities never depend on its exact version.
 * Codex spawns and controls its own subagents, so applications can only inspect them.
 */
export function createCodexCapabilities(input: CreateCodexCapabilitiesInput = {}): AgentCapabilities {
  return parseAgentCapabilities({
    environment: {
      instance: { kind: CODEX_HARNESS_ENVIRONMENT.instanceObservation, domains: CODEX_HARNESS_ENVIRONMENT.domains },
      session: { kind: CODEX_HARNESS_ENVIRONMENT.observation, domains: CODEX_HARNESS_ENVIRONMENT.domains },
    },
    protocolVersion: AGENT_PROTOCOL_VERSION,
    providerKey: parseAgentProviderKey('codex'),
    sessions: { create: true, resume: true, branch: { kind: 'through_turn' } },
    turns: {
      structuredOutput: {
        kind: 'supported', mechanism: 'native', schemaProfile: AGENT_OUTPUT_SCHEMA_PROFILE, scope: 'turn',
        maxSchemaBytes: AGENT_OUTPUT_SCHEMA_BYTES_LIMIT, maxOutputBytes: AGENT_OUTPUT_VALUE_BYTES_LIMIT,
        resume: false, branch: false,
      },
      interactionModes: ['default', 'plan'],
      interrupt: true,
      steer: { kind: 'supported', input: codexSteerInputCapability() },
    },
    requests: {
      // Codex remembers `acceptForSession` and policy amendments itself; other answers apply once.
      approval: {
        kind: 'supported',
        providerManagedRemembrance: true,
        modes: [{ persistence: 'once', scopeKinds: ['exact_action'] }],
      },
      elicitation: {
        kind: 'supported',
        fieldKinds: ['text', 'single_select', 'multi_select', 'boolean', 'confirmation'],
        maxFields: 16,
        sensitiveFields: true,
      },
    },
    context: {
      usage: { kind: 'supported', measurementScopes: [CODEX_CONTEXT_MEASUREMENT_SCOPE] },
      compaction: { kind: 'supported', triggers: ['manual'], sameSessionContinuation: true },
    },
    tokenUsage: CODEX_TOKEN_USAGE_CAPABILITY,
    input: codexRunInputCapability(),
    output: { streaming: true, plans: true, fileChanges: 'structured', artifactKinds: ['diff', 'other'] },
    configuration: { kind: 'selectable', fieldKinds: ['single_select'], maxFields: 3 + CODEX_NATIVE_PERMISSION_FIELDS.length },
    operations: {
      kind: 'supported',
      operationKinds: ['session_control'],
      fieldKinds: ['text'],
      executionModes: ['immediate'],
      maxOperations: 1,
      maxFieldsPerOperation: 1,
    },
    managedContent: input.managedContentEntries === undefined
      ? { kind: 'unsupported' }
      : { kind: 'supported', contentKinds: ['prompt'], maxEntries: input.managedContentEntries },
    integrations: { kind: 'unsupported' },
    collaboration: {
      kind: 'supported',
      roles: ['delegate'],
      controlActions: ['inspect'],
      maxDepth: AGENT_COLLABORATION_GRAPH_LIMITS.maxDepth,
      maxChildrenPerNode: AGENT_COLLABORATION_GRAPH_LIMITS.maxChildrenPerNode,
      maxActiveNodes: AGENT_COLLABORATION_GRAPH_LIMITS.maxActiveNodes,
    },
    generatedResources: {
      kind: 'supported',
      resourceKinds: ['image'],
      maxResourcesPerTurn: CODEX_GENERATED_IMAGE_MAX_RESOURCES_PER_TURN,
      maxBytesPerResource: AGENT_ARTIFACT_CANDIDATE_MAX_BYTES,
    },
    authentication: input.credentials === 'api-key'
      ? { kind: 'unsupported' }
      : { kind: 'supported', flows: ['device_code', 'browser'] },
    versionReporting: true,
  });
}
