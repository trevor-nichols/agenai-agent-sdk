// ------------------------------------------------------------------------------------------------
//                snapshot.ts - Grok Build environment snapshot composition
// ------------------------------------------------------------------------------------------------


import {
  AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT,
  agentProtocolSerializedJsonBytes,
  parseAgentEnvironmentCommandsResult,
  parseAgentEnvironmentContentResult,
  parseAgentEnvironmentExtensionsResult,
  parseAgentEnvironmentIntegrationsResult,
  parseAgentIsoDateTime,
  type AgentEnvironmentCommandsResult,
  type AgentEnvironmentDomainResult,
  type AgentEnvironmentId,
  type AgentEnvironmentSnapshot,
  type AgentEffectiveContentCatalog,
  type AgentEffectiveContentDescriptor,
  type AgentExtensionCatalog,
  type AgentIntegrationCatalog,
} from '@agen-ai/agent-protocol';

import { environmentObservationDigest } from '@agen-ai/provider-kit/node';
import {
  mapGrokBuildCommandsCatalog,
  mapGrokBuildContentCatalog,
  mapGrokBuildExtensionsCatalog,
  mapGrokBuildIntegrationsCatalog,
} from './catalogs.js';
import type {
  GrokBuildNativeCommand,
  GrokBuildNativeMcpServer,
  GrokBuildNativePlugin,
  GrokBuildNativeSkill,
} from './native.js';
import type {
  GrokBuildNativeEnvironmentRead,
  GrokBuildNativeObservationResult,
} from './read.js';

import { classifyMappingError, parseSnapshotWithinBounds, unavailable } from './snapshotBounds.js';

function mapObservedDomain<Value, Catalog>(input: {
  readonly observation: GrokBuildNativeObservationResult<Value>;
  readonly map: () => Catalog;
  readonly makeResult: (catalog: Catalog) => AgentEnvironmentDomainResult<Catalog>;
}): AgentEnvironmentDomainResult<Catalog> {
  if (input.observation.kind !== 'available') {
    return unavailable(input.observation.reasons);
  }
  try {
    const catalog = input.map();
    const result = input.makeResult(catalog);
    if (result.kind === 'available'
      && agentProtocolSerializedJsonBytes(result) > AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT) {
      return unavailable(['capacity_exceeded']);
    }
    return result;
  } catch (error) {
    return unavailable([classifyMappingError(error)]);
  }
}

function mapCommandsDomain(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly observedAt: string;
  readonly extent: 'workspace_discovery' | 'session';
  readonly commands: readonly GrokBuildNativeCommand[] | null;
}): AgentEnvironmentCommandsResult {
  if (input.commands === null) return unavailable(['missing_metadata']);
  try {
    const catalog = mapGrokBuildCommandsCatalog({ ...input, commands: input.commands });
    const result = parseAgentEnvironmentCommandsResult({
      kind: 'available',
      extent: input.extent,
      completeness: 'partial',
      reasons: ['missing_metadata'],
      catalog,
    });
    return agentProtocolSerializedJsonBytes(result) > AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT
      ? unavailable(['capacity_exceeded'])
      : result;
  } catch (error) {
    return unavailable([classifyMappingError(error)]);
  }
}

export interface GrokBuildEnvironmentSnapshotInput {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly observedAt: string;
  readonly extent: 'workspace_discovery' | 'session';
  readonly native: GrokBuildNativeEnvironmentRead;
  /** The latest native `available_commands_update`, or null when not observed. */
  readonly commands: readonly GrokBuildNativeCommand[] | null;
  /** True only after exact native skill selection/invocation qualification. */
  readonly invocationQualified?: (
    skill: GrokBuildNativeSkill,
    command: GrokBuildNativeCommand,
  ) => boolean;
}

/**
 * Compose CWD skills, session plugin metadata, session MCP status/tools, and
 * the separately received command update into independent bounded domains.
 * Native failures never become a successful empty catalog for another domain.
 */
export function createGrokBuildEnvironmentSnapshot(
  input: GrokBuildEnvironmentSnapshotInput,
): AgentEnvironmentSnapshot {
  if (input.extent !== 'workspace_discovery' && input.extent !== 'session') {
    throw new TypeError('grok_build_environment_extent_invalid');
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
    throw new RangeError('grok_build_environment_revision_invalid');
  }
  parseAgentIsoDateTime(input.observedAt);
  const base = {
    environmentId: input.environmentId,
    revision: input.revision,
    observedAt: input.observedAt,
    extent: input.extent,
  } as const;
  const native = input.native;

  const plugins = native.plugins.kind === 'available' ? native.plugins.value : [];
  const skills: GrokBuildNativeObservationResult<readonly GrokBuildNativeSkill[]> = native.skills.kind === 'available' && native.skills.value.length === 0
    ? { kind: 'unavailable', reasons: ['native_ambiguity'] }
    : native.skills;
  const content = mapObservedDomain<readonly GrokBuildNativeSkill[], AgentEffectiveContentCatalog>({
    observation: skills,
    map: () => mapGrokBuildContentCatalog({
      ...base,
      skills: skills.kind === 'available' ? skills.value : [],
      commands: input.commands ?? [],
      plugins,
      ...(input.invocationQualified === undefined
        ? {}
        : { invocationQualified: input.invocationQualified }),
    }),
    makeResult: (catalog) => parseAgentEnvironmentContentResult({
      kind: 'available',
      extent: input.extent,
      completeness: 'partial',
      reasons: ['missing_metadata'],
      catalog,
    }),
  });

  const contentEntries: readonly AgentEffectiveContentDescriptor[] = content.kind === 'available'
    ? content.catalog.content
    : [];
  const extensions = mapObservedDomain<readonly GrokBuildNativePlugin[], AgentExtensionCatalog>({
    observation: native.plugins,
    map: () => mapGrokBuildExtensionsCatalog({
      ...base,
      plugins,
      content: contentEntries,
    }),
    makeResult: (catalog) => parseAgentEnvironmentExtensionsResult({
      kind: 'available',
      extent: input.extent,
      completeness: 'partial',
      reasons: ['missing_metadata'],
      catalog,
    }),
  });

  const commands = mapCommandsDomain({ ...base, commands: input.commands });
  const integrations = mapObservedDomain<readonly GrokBuildNativeMcpServer[], AgentIntegrationCatalog>({
    observation: native.mcpServers,
    map: () => mapGrokBuildIntegrationsCatalog({
      ...base,
      mcpServers: native.mcpServers.kind === 'available' ? native.mcpServers.value : [],
    }),
    makeResult: (catalog) => parseAgentEnvironmentIntegrationsResult({
      kind: 'available',
      extent: input.extent,
      completeness: 'partial',
      // Grok's qualified route exposes status and bounded tool rows, but not
      // resources or a complete effective MCP inventory.
      reasons: ['missing_metadata'],
      catalog,
    }),
  });

  return parseSnapshotWithinBounds({
    schemaVersion: 1,
    environmentId: input.environmentId,
    revision: input.revision,
    content,
    commands,
    extensions,
    integrations,
  });
}

/** Revision changes stamp public references without reading or projecting native text again. */
export function reviseGrokBuildEnvironmentSnapshot(snapshot: AgentEnvironmentSnapshot, revision: number): AgentEnvironmentSnapshot {
  if (snapshot.revision === revision) return snapshot;
  const state = JSON.parse(JSON.stringify(snapshot, (key, value: unknown) =>
    key === 'revision' || key === 'catalogRevision' ? revision : value)) as AgentEnvironmentSnapshot;
  return parseSnapshotWithinBounds(state);
}

/** Exclude only observation timestamps from semantic environment identity. */
export function grokBuildEnvironmentSemanticFingerprint(
  snapshot: AgentEnvironmentSnapshot,
): string {
  const semantic = Object.fromEntries(Object.entries(snapshot).map(([key, value]) => {
    if (value && typeof value === 'object' && 'catalog' in value) {
      const catalog = value.catalog;
      if (catalog && typeof catalog === 'object' && !Array.isArray(catalog)) {
        const { observedAt: _observedAt, ...withoutObservedAt } = catalog;
        return [key, { ...value, catalog: withoutObservedAt }];
      }
    }
    return [key, value];
  }));
  return environmentObservationDigest(semantic);
}
