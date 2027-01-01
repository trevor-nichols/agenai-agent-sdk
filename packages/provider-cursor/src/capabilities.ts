// ------------------------------------------------------------------------------------------------
//                capabilities.ts - Cursor capabilities and token-usage authority
// ------------------------------------------------------------------------------------------------

import {
  AGENT_OUTPUT_SCHEMA_BYTES_LIMIT, AGENT_OUTPUT_SCHEMA_PROFILE, AGENT_OUTPUT_VALUE_BYTES_LIMIT,
  AGENT_PROTOCOL_VERSION, parseAgentCapabilities,
  type AgentOperationInputCapability,
} from '@agen-ai/agent-protocol';
import { CURSOR_PROVIDER_KEY } from './harness.js';

export const cursorTextInput = { text: true, images: { kind: 'unsupported' }, contentReferences: { kind: 'unsupported' } } as const;
export const cursorTurnInput = {
  ...cursorTextInput,
  images: {
    kind: 'supported', sourceKinds: ['base64', 'local_file'],
    mediaTypes: ['image/png', 'image/jpeg', 'image/webp'],
    maxImages: 4, maxBytesPerImage: 768_000, maxTotalBytes: 768_000,
    maxWidthPixels: 6_000, maxHeightPixels: 6_000, maxPixelsPerImage: 36_000_000, supportsImageOnly: true,
  },
} as const satisfies AgentOperationInputCapability;

export const cursorUsageView = {
  viewId: 'cursor-run', authority: 'authoritative', accounting: 'delta',
  countBasis: { modelCalls: 'unsupported', turns: 'unsupported' },
  population: { descendants: 'unknown', auxiliary: 'unknown' },
} as const;

export const cursorDetailUsageView = { ...cursorUsageView, viewId: 'cursor-native-turn', authority: 'detail' } as const;
export const cursorCompactionUsageView = { ...cursorUsageView, viewId: 'cursor-compaction', authority: 'detail' } as const;
const usageCounters = ['inputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'outputTokens', 'reasoningOutputTokens'];

export function createCursorCapabilities(input?: { credentials?: 'harness-login' | 'api-key' }) {
  return buildCursorCapabilities({ authentication: input?.credentials !== 'api-key', resume: true, loaded: true });
}

export function buildCursorCapabilities(input: { authentication: boolean; resume: boolean; loaded: boolean; structuredTurn?: boolean }) {
  const unsupported = { kind: 'unsupported' } as const;
  return parseAgentCapabilities({
    protocolVersion: AGENT_PROTOCOL_VERSION, providerKey: CURSOR_PROVIDER_KEY,
    sessions: { create: true, resume: input.resume, branch: unsupported },
    turns: {
      interactionModes: ['default', 'plan'], interrupt: true,
      steer: { kind: 'supported', input: cursorTextInput }, structuredOutput: input.structuredTurn ? {
        kind: 'supported', mechanism: 'native', schemaProfile: AGENT_OUTPUT_SCHEMA_PROFILE, scope: 'turn',
        maxSchemaBytes: AGENT_OUTPUT_SCHEMA_BYTES_LIMIT, maxOutputBytes: AGENT_OUTPUT_VALUE_BYTES_LIMIT,
        resume: false, branch: false,
      } : unsupported,
    },
    requests: { approval: unsupported, elicitation: unsupported },
    context: { usage: unsupported, compaction: { kind: 'supported', triggers: ['automatic', 'manual'], sameSessionContinuation: true } },
    tokenUsage: { kind: 'supported', views: ([[cursorUsageView, 'turn'], [cursorDetailUsageView, 'turn'], [cursorCompactionUsageView, 'model_call']] as const)
      .map(([view, scopeKind]) => ({ view, scopeKind, reportedCounters: usageCounters, attribution: ['unknown'] })) },
    input: cursorTurnInput,
    output: { streaming: true, plans: true, fileChanges: 'structured', artifactKinds: ['plan', 'file', 'image'] },
    configuration: { kind: 'selectable', fieldKinds: ['single_select'], maxFields: 100 },
    operations: input.loaded ? {
      kind: 'supported', operationKinds: ['session_control'], fieldKinds: ['text'],
      executionModes: ['immediate'], maxOperations: 5, maxFieldsPerOperation: 1,
    } : unsupported,
    managedContent: unsupported, integrations: unsupported, generatedResources: unsupported, environment: { instance: unsupported, session: unsupported },
    collaboration: { kind: 'supported', roles: ['delegate'], controlActions: ['inspect'], maxDepth: 16, maxChildrenPerNode: 100, maxActiveNodes: 100 },
    authentication: input.authentication ? { kind: 'supported', flows: ['browser'] } : unsupported,
    versionReporting: true,
  });
}
