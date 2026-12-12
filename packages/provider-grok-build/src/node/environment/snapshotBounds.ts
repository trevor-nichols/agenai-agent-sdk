// ------------------------------------------------------------------------------------------------
//                snapshotBounds.ts - Environment snapshot capacity and cross-domain references
// ------------------------------------------------------------------------------------------------

import { ZodError } from 'zod/v4';

import {
  AGENT_ENVIRONMENT_EFFECTIVE_ENTRIES_MAX_LENGTH,
  AGENT_ENVIRONMENT_INTEGRATION_CONTRIBUTIONS_MAX_LENGTH,
  agentProtocolSerializedJsonBytes,
  parseAgentEnvironmentSnapshot,
  type AgentEnvironmentCommandsResult,
  type AgentEnvironmentContentResult,
  type AgentEnvironmentDomainResult,
  type AgentEnvironmentExtensionsResult,
  type AgentEnvironmentId,
  type AgentEnvironmentIntegrationsResult,
  type AgentEnvironmentReason,
  type AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';








type AnyDomainResult = AgentEnvironmentDomainResult<unknown>;

export function unavailable(
  reasons: readonly AgentEnvironmentReason[],
): Readonly<{ kind: 'unavailable'; reasons: readonly AgentEnvironmentReason[] }> {
  const normalized = [...new Set(reasons)];
  return {
    kind: 'unavailable',
    reasons: normalized.length > 0 ? normalized : ['native_ambiguity'],
  };
}

export function classifyMappingError(error: unknown): AgentEnvironmentReason {
  if (error instanceof RangeError) return 'capacity_exceeded';
  const issues = error instanceof ZodError
    ? error.issues
    : error && typeof error === 'object' && 'issues' in error
      && Array.isArray(error.issues)
      ? error.issues
      : [];
  if (issues.some((issue) => (
    issue && typeof issue === 'object'
    && ('code' in issue && issue.code === 'too_big'
      || 'message' in issue && typeof issue.message === 'string'
        && /(?:byte|aggregate|capacity|maximum|limit|exceed)/iu.test(issue.message))
  ))) return 'capacity_exceeded';
  if (error instanceof Error && /(?:byte|aggregate|capacity|maximum|limit|exceed)/iu.test(error.message)) {
    return 'capacity_exceeded';
  }
  return 'native_ambiguity';
}

function effectiveContentCount(result: AgentEnvironmentContentResult): number {
  return result.kind === 'available' ? result.catalog.content.length : 0;
}

function commandCount(result: AgentEnvironmentCommandsResult): number {
  return result.kind === 'available' ? result.catalog.commands.length : 0;
}

function integrationContributionCount(result: AgentEnvironmentIntegrationsResult): number {
  if (result.kind !== 'available') return 0;
  return result.catalog.integrations.reduce((total, integration) => total + (
    integration.kind === 'mcp'
      ? integration.servers.reduce((serverTotal, server) => (
        serverTotal + server.tools.length + server.resources.length
      ), 0)
      : (integration.tools?.length ?? 0)
  ), 0);
}

type SnapshotDomains = {
  readonly content: AgentEnvironmentContentResult;
  readonly commands: AgentEnvironmentCommandsResult;
  readonly extensions: AgentEnvironmentExtensionsResult;
  readonly integrations: AgentEnvironmentIntegrationsResult;
};

function removeExtensionTargets(
  result: AgentEnvironmentExtensionsResult,
  domain: 'content' | 'commands' | 'integrations',
): AgentEnvironmentExtensionsResult {
  if (result.kind !== 'available') return result;
  return {
    ...result,
    catalog: {
      ...result.catalog,
      extensions: result.catalog.extensions.map((extension) => ({
        ...extension,
        components: extension.components.map((component) => {
          if (!('target' in component) || component.target?.domain !== domain) return component;
          const { target: _target, ...withoutTarget } = component;
          return withoutTarget;
        }),
      })),
    },
  };
}

function removeContentExtensionReferences(
  result: AgentEnvironmentContentResult,
): AgentEnvironmentContentResult {
  if (result.kind !== 'available') return result;
  return {
    ...result,
    catalog: {
      ...result.catalog,
      content: result.catalog.content.map((descriptor) => {
        if (descriptor.extension === undefined) return descriptor;
        const { extension: _extension, ...withoutExtension } = descriptor;
        return withoutExtension;
      }),
    },
  };
}

function reconcileReferences(domains: SnapshotDomains): SnapshotDomains {
  let candidate = domains;
  if (candidate.content.kind !== 'available') {
    candidate = {
      ...candidate,
      extensions: removeExtensionTargets(candidate.extensions, 'content'),
    };
  }
  if (candidate.commands.kind !== 'available') {
    candidate = {
      ...candidate,
      extensions: removeExtensionTargets(candidate.extensions, 'commands'),
    };
  }
  if (candidate.integrations.kind !== 'available') {
    candidate = {
      ...candidate,
      extensions: removeExtensionTargets(candidate.extensions, 'integrations'),
    };
  }
  if (candidate.extensions.kind !== 'available') {
    candidate = {
      ...candidate,
      content: removeContentExtensionReferences(candidate.content),
    };
  }
  return candidate;
}

function largestAvailableDomain(snapshot: {
  readonly content: AgentEnvironmentContentResult;
  readonly commands: AgentEnvironmentCommandsResult;
  readonly extensions: AgentEnvironmentExtensionsResult;
  readonly integrations: AgentEnvironmentIntegrationsResult;
}): keyof typeof snapshot | null {
  const domains = (Object.entries(snapshot) as readonly [keyof typeof snapshot, AnyDomainResult][])
    .filter((entry): entry is [keyof typeof snapshot, Extract<AnyDomainResult, { kind: 'available' }>] => (
      entry[1].kind === 'available'
    ))
    .map(([key, result]) => ({ key, bytes: agentProtocolSerializedJsonBytes(result) }))
    .sort((left, right) => right.bytes - left.bytes);
  return domains[0]?.key ?? null;
}

function isCapacityError(error: unknown): boolean {
  return classifyMappingError(error) === 'capacity_exceeded';
}

export function parseSnapshotWithinBounds(input: {
  readonly schemaVersion: 1;
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly content: AgentEnvironmentContentResult;
  readonly commands: AgentEnvironmentCommandsResult;
  readonly extensions: AgentEnvironmentExtensionsResult;
  readonly integrations: AgentEnvironmentIntegrationsResult;
}): AgentEnvironmentSnapshot {
  let candidate: SnapshotDomains = reconcileReferences(input);
  const contentCount = effectiveContentCount(candidate.content);
  const commandsCount = commandCount(candidate.commands);
  if (contentCount + commandsCount > AGENT_ENVIRONMENT_EFFECTIVE_ENTRIES_MAX_LENGTH) {
    // Keep the smaller domain available and classify only the domain selected
    // for removal as capacity-limited.
    candidate = contentCount >= commandsCount
      ? { ...candidate, content: unavailable(['capacity_exceeded']) }
      : { ...candidate, commands: unavailable(['capacity_exceeded']) };
    candidate = reconcileReferences(candidate);
  }
  if (integrationContributionCount(candidate.integrations)
    > AGENT_ENVIRONMENT_INTEGRATION_CONTRIBUTIONS_MAX_LENGTH) {
    candidate = { ...candidate, integrations: unavailable(['capacity_exceeded']) };
    candidate = reconcileReferences(candidate);
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      return parseAgentEnvironmentSnapshot(candidate);
    } catch (error) {
      if (!isCapacityError(error)) throw error;
      const domain = largestAvailableDomain(candidate);
      if (!domain) throw error;
      candidate = {
        ...candidate,
        [domain]: unavailable(['capacity_exceeded']),
      } as typeof candidate;
      candidate = reconcileReferences(candidate);
    }
  }
  throw new RangeError('grok_build_environment_snapshot_bounds_unresolved');
}

