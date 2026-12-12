// ------------------------------------------------------------------------------------------------
//                snapshot.ts - A Codex environment snapshot as the display policy shows it - Dependencies: mapping, display text
// ------------------------------------------------------------------------------------------------

import {
  parseAgentEnvironmentSnapshot,
  parseAgentIsoDateTime,
  safeParseAgentEnvironmentContentResult,
  safeParseAgentEnvironmentExtensionsResult,
  safeParseAgentEnvironmentIntegrationsResult,
  AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT,
  AGENT_ENVIRONMENT_INTEGRATION_CONTRIBUTIONS_MAX_LENGTH,
  type AgentEnvironmentDomainResult,
  type AgentEnvironmentContentResult,
  type AgentProtocolParseResult,
  type AgentEffectiveContentDescriptor,
  type AgentEnvironmentId,
  type AgentEnvironmentReason,
  type AgentEnvironmentSnapshot,
  type AgentEnvironmentIntegrationsResult,
  type AgentEnvironmentExtensionsResult,
  type AgentIntegrationDescriptor,
} from '@agen-ai/agent-protocol';
import { markCodexProjectedTextTree } from '../credentialBoundary.js';
import { CODEX_RAW_DISPLAY, withCodexDisplay, type CodexDisplay } from '../displayText.js';
import type { CodexNativeSkill } from './native.js';
import type { CodexNativeEnvironment } from './read.js';
import { mapCodexInstalledApp, mapCodexMcpServer, mapCodexPlugin, mapCodexSkill } from './mapping.js';

type CodexEnvironmentSnapshotInput = Readonly<{
  environmentId: AgentEnvironmentId;
  revision: number;
  observedAt: string;
  extent: 'workspace_discovery' | 'session';
  native: CodexNativeEnvironment;
  invocationQualified: (skill: CodexNativeSkill) => boolean;
  display?: CodexDisplay;
}>

function boundedDomain<Catalog>(result: AgentEnvironmentDomainResult<Catalog>,
  parse: (input: unknown) => AgentProtocolParseResult<AgentEnvironmentDomainResult<Catalog>>,
): AgentEnvironmentDomainResult<Catalog> {
  if (result.kind !== 'available') return result;
  if (Buffer.byteLength(JSON.stringify(result.catalog)) > AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT) {
    return { kind: 'unavailable', reasons: ['capacity_exceeded'] };
  }
  const parsed = parse(result);
  return parsed.success ? parsed.data : { kind: 'unavailable', reasons: ['native_ambiguity'] };
}

/** Catalog names and descriptions are Codex text, so they take the display step like turn text. */
export function createCodexEnvironmentSnapshot(input: CodexEnvironmentSnapshotInput): AgentEnvironmentSnapshot {
  const display = input.display ?? CODEX_RAW_DISPLAY;
  const snapshot = withCodexDisplay(display, () => environmentSnapshot(input));
  if (display.credentials) markCodexProjectedTextTree(snapshot, display.credentials.values());
  return snapshot;
}

function environmentSnapshot(input: CodexEnvironmentSnapshotInput): AgentEnvironmentSnapshot {
  const { environmentId, revision, extent, native } = input;
  const observedAt = parseAgentIsoDateTime(input.observedAt);
  const base = { environmentId, revision };
  const pluginDescriptors = native.plugins.kind === 'available'
    ? native.plugins.value.details.map((plugin) => ({ nativeId: plugin.summary.id, descriptor: mapCodexPlugin({ ...base, plugin, content: [] }) })) : [];
  let content: AgentEffectiveContentDescriptor[] = native.skills.kind === 'available'
    ? native.skills.value.skills.map((skill) => mapCodexSkill({
      ...base, skill, invocationQualified: input.invocationQualified(skill),
      extension: pluginDescriptors.find((plugin) => plugin.nativeId === skill.pluginId)?.descriptor,
    })).sort((a, b) => a.contentId < b.contentId ? -1 : a.contentId > b.contentId ? 1 : 0) : [];

  let extensions: AgentEnvironmentExtensionsResult = boundedDomain(native.plugins.kind === 'available' ? {
    kind: 'available', extent,
    completeness: native.plugins.value.incomplete ? 'partial' : 'complete',
    reasons: native.plugins.value.incomplete ? ['missing_metadata'] : [],
    catalog: { revision, observedAt,
      extensions: native.plugins.value.details.map((plugin) => mapCodexPlugin({ ...base, plugin, content }))
        .sort((a, b) => a.extensionId < b.extensionId ? -1 : a.extensionId > b.extensionId ? 1 : 0),
    },
  } : native.plugins, safeParseAgentEnvironmentExtensionsResult);
  if (extensions.kind !== 'available') {
    content = content.map(({ extension: _extension, ...descriptor }) => descriptor);
  }
  const contentResult: AgentEnvironmentContentResult = boundedDomain(native.skills.kind === 'available' ? {
    kind: 'available', extent, completeness: 'partial',
    // No native API establishes the complete effective rules/prompts/agent-definition library.
    reasons: native.skills.value.errors.length ? ['missing_metadata', 'native_ambiguity'] : ['missing_metadata'],
    catalog: { revision, observedAt, content },
  } : native.skills, safeParseAgentEnvironmentContentResult);
  if (contentResult.kind !== 'available' && extensions.kind === 'available') {
    extensions = { ...extensions, catalog: { ...extensions.catalog,
      extensions: extensions.catalog.extensions.map((extension) => ({ ...extension,
        components: extension.components.map((component) => {
          if ('target' in component && component.target?.domain === 'content') {
            const { target: _target, ...descriptor } = component;
            return descriptor;
          }
          return component;
        }),
      })),
    } };
  }

  const integrations: AgentIntegrationDescriptor[] = [];
  const integrationReasons = new Set<AgentEnvironmentReason>();
  if (native.mcp.kind === 'available') {
    integrations.push(...native.mcp.value.map((server) => mapCodexMcpServer({ ...base, server })));
    if (native.mcp.value.some((server) => server.runtimeStatus == null || server.resourceTemplates.length > 0)) integrationReasons.add('missing_metadata');
  } else integrationReasons.add(native.mcp.kind === 'unsupported' ? 'missing_metadata' : 'transient_failure');
  if (native.apps.kind === 'available') {
    integrations.push(...native.apps.value.installed.map((app) => mapCodexInstalledApp({
      ...base, app, details: native.apps.kind === 'available' ? native.apps.value.details.find((details) => details.id === app.id) : undefined,
    })));
    if (native.apps.value.incomplete) integrationReasons.add('missing_metadata');
  } else integrationReasons.add(native.apps.kind === 'unsupported' ? 'missing_metadata' : 'transient_failure');
  const contributions = integrations.reduce((count, integration) => count + (integration.kind === 'mcp'
    ? integration.servers.reduce((sum, server) => sum + server.tools.length + server.resources.length, 0) : 0), 0);
  const integrationResult: AgentEnvironmentIntegrationsResult = boundedDomain(integrations.length > 128
    || contributions > AGENT_ENVIRONMENT_INTEGRATION_CONTRIBUTIONS_MAX_LENGTH ? {
    kind: 'unavailable', reasons: ['capacity_exceeded'],
  } : native.mcp.kind !== 'available' && native.apps.kind !== 'available' ? {
    kind: native.mcp.kind === 'unsupported' && native.apps.kind === 'unsupported' ? 'unsupported' : 'unavailable',
    reasons: [...integrationReasons],
  } : {
    kind: 'available', extent, completeness: integrationReasons.size ? 'partial' : 'complete', reasons: [...integrationReasons].sort(),
    catalog: { revision, observedAt, integrations: integrations.sort((a, b) => a.integrationId < b.integrationId ? -1 : a.integrationId > b.integrationId ? 1 : 0) },
  }, safeParseAgentEnvironmentIntegrationsResult);
  return parseAgentEnvironmentSnapshot({
    schemaVersion: 1, environmentId, revision,
    content: contentResult,
    commands: { kind: 'unsupported', reasons: [] },
    extensions, integrations: integrationResult,
  });
}
