// ------------------------------------------------------------------------------------------------
//                mapping.ts - Native Codex environment rows as portable descriptors - Dependencies: display text
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import {
  parseAgentEffectiveContentId,
  parseAgentExtensionId,
  parseAgentIntegrationId,
  parseAgentIntegrationServerId,
  parseAgentIntegrationToolId,
  parseAgentIntegrationResourceId,
  type AgentAvailabilityFact,
  type AgentEffectiveContentDescriptor,
  type AgentEnvironmentId,
  type AgentEnvironmentSource,
  type AgentExtensionDescriptor,
  type AgentExtensionComponent,
  type AgentMcpIntegrationDescriptor,
  type AgentConnectorIntegrationDescriptor,
  type AgentIntegrationStatus,
} from '@agen-ai/agent-protocol';
import { codexGuardedText, codexIsWholeCredential, codexReportCredentialOmission } from '../displayText.js';
import { safeCodexText } from '../mapperPayloads.js';
import type { CodexNativeMcpServer, CodexNativePlugin, CodexNativeSkill } from './native.js';

export function codexEnvironmentIdentity(environmentId: AgentEnvironmentId, kind: string, identity: string): string {
  return createHash('sha256').update(JSON.stringify([environmentId, kind, identity])).digest('hex');
}

/** Catalog names and descriptions are canonical protocol text: shown as the policy allows, then trimmed and bounded. */
export function codexEnvironmentText(value: string | null | undefined, maximum: number, role = 'environment'): string | undefined {
  return safeCodexText(value, maximum, role);
}

function structuralName(value: unknown): string | undefined {
  return codexGuardedText(value, { role: 'environment', maxLength: 200, canonical: true })?.text;
}

/** A media type is categorical and must match the protocol's grammar. */
function mediaType(value: string | null | undefined): string | undefined {
  if (value == null || value.length > 200 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(value)) return undefined;
  if (!codexIsWholeCredential(value)) return value;
  codexReportCredentialOmission('codex_credential_media_type_omitted');
  return undefined;
}

const known = (value: boolean): AgentAvailabilityFact => ({ kind: 'known', value });
const unknown: AgentAvailabilityFact = Object.freeze({ kind: 'unknown' });

const SKILL_SOURCES: Readonly<Record<string, AgentEnvironmentSource>> = Object.freeze({
  repo: { scope: 'project', origin: 'workspace' },
  user: { scope: 'user', origin: 'user' },
  system: { scope: 'system', origin: 'bundled' },
  admin: { scope: 'system', origin: 'managed' },
});

function skillSource(skill: CodexNativeSkill): AgentEnvironmentSource {
  const source = Object.hasOwn(SKILL_SOURCES, skill.scope) ? SKILL_SOURCES[skill.scope]! : { scope: 'unknown', origin: 'unknown' } as const;
  return skill.pluginId ? { ...source, origin: 'plugin' } : source;
}

export function mapCodexSkill(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly skill: CodexNativeSkill;
  readonly invocationQualified: boolean;
  readonly extension?: AgentExtensionDescriptor;
}): AgentEffectiveContentDescriptor {
  const { skill, revision, extension } = input;
  const summary = codexEnvironmentText(skill.shortDescription ?? skill.description, 2_000);
  return {
    contentId: parseAgentEffectiveContentId(codexEnvironmentIdentity(input.environmentId, 'skill', JSON.stringify([skill.name, skill.path, skill.pluginId]))),
    revision,
    kind: 'skill',
    name: codexEnvironmentText(skill.name, 200) ?? 'Skill',
    ...(summary ? { summary } : {}),
    source: skillSource(skill),
    registration: known(true),
    enablement: known(skill.enabled),
    invocation: !skill.enabled ? 'unavailable' : input.invocationQualified ? 'user_only' : 'unknown',
    modelCallability: !skill.enabled || input.invocationQualified ? known(false) : unknown,
    ...(extension ? { extension: { extensionId: extension.extensionId, revision: extension.revision, catalogRevision: revision } } : {}),
  };
}

export function mapCodexPlugin(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly plugin: CodexNativePlugin;
  readonly content: readonly AgentEffectiveContentDescriptor[];
}): AgentExtensionDescriptor {
  const { plugin, revision } = input;
  const extensionId = parseAgentExtensionId(codexEnvironmentIdentity(input.environmentId, 'plugin', plugin.summary.id));
  const components: AgentExtensionComponent[] = [];
  for (const skill of plugin.skills) {
    const shownName = codexEnvironmentText(skill.name, 200);
    const name = shownName ?? 'Skill';
    // plugin/read reports package-source paths; skills/list reports installed
    // cache paths. Only the effective namespaced registration establishes a link.
    const matches = input.content.filter((entry) => entry.extension?.extensionId === extensionId && entry.name === shownName);
    const content = matches.length === 1 ? matches[0] : undefined;
    components.push({ kind: 'skill', name, ...(content ? {
      target: { domain: 'content', id: content.contentId, revision: content.revision, catalogRevision: revision },
    } : {}) });
  }
  for (const hook of plugin.hooks) components.push({ kind: 'hook', name: structuralName(hook.eventName) ?? 'Hook' });
  for (const app of plugin.apps) components.push({ kind: 'connector', name: codexEnvironmentText(app.name, 200) ?? 'App' });
  for (const app of plugin.appTemplates) components.push({ kind: 'other', name: codexEnvironmentText(app.name, 200) ?? 'App template' });
  for (const server of plugin.mcpServers) components.push({ kind: 'mcp_server', name: structuralName(server) ?? 'MCP server' });
  for (const task of plugin.scheduledTasks ?? []) components.push({ kind: 'scheduled_task', name: codexEnvironmentText(task.name, 200) ?? 'Scheduled task' });
  const summary = codexEnvironmentText(plugin.description, 2_000);
  const version = codexEnvironmentText(plugin.summary.localVersion ?? plugin.summary.version, 200);
  return {
    extensionId,
    revision,
    name: codexEnvironmentText(plugin.summary.name, 200) ?? 'Plugin',
    ...(summary ? { summary } : {}),
    ...(version ? { version } : {}),
    installation: known(plugin.summary.installed),
    enablement: known(plugin.summary.enabled),
    source: { scope: 'unknown', origin: 'plugin' },
    components,
  };
}

export function mapCodexMcpServer(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly server: CodexNativeMcpServer;
}): AgentMcpIntegrationDescriptor {
  const { server } = input;
  const identity = (kind: string, name: string) => codexEnvironmentIdentity(input.environmentId, kind, JSON.stringify([server.name, name]));
  const status: AgentIntegrationStatus = server.runtimeStatus === 'connected' ? 'ready'
    : server.runtimeStatus === 'starting' ? 'starting'
      : server.runtimeStatus === 'failed' ? 'degraded' : 'unavailable';
  const name = structuralName(server.name) ?? 'MCP server';
  return {
    integrationId: parseAgentIntegrationId(identity('mcp', server.name)), revision: input.revision,
    kind: 'mcp', name, status,
    servers: [{
      serverId: parseAgentIntegrationServerId(identity('server', server.name)), name, status,
      tools: Object.entries(server.tools).map(([nativeId, tool]) => {
        const description = codexEnvironmentText(tool.description, 2_000);
        return { toolId: parseAgentIntegrationToolId(identity('tool', nativeId)), name: (tool.name === nativeId ? structuralName(nativeId) : codexEnvironmentText(tool.name, 200)) ?? 'Tool', ...(description ? { description } : {}) };
      }),
      resources: server.resources.map((resource) => {
        const description = codexEnvironmentText(resource.description, 2_000);
        const type = mediaType(resource.mimeType);
        return { resourceId: parseAgentIntegrationResourceId(identity('resource', resource.uri)), name: codexEnvironmentText(resource.name, 200) ?? 'Resource', ...(description ? { description } : {}), ...(type ? { mediaType: type } : {}) };
      }),
    }],
  };
}

export function mapCodexInstalledApp(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly app: Readonly<{ id: string; enabled: boolean; callable: boolean; runtimeName?: string | null }>;
  readonly details?: Readonly<{ name: string; description?: string | null }>;
}): AgentConnectorIntegrationDescriptor {
  const { app, details } = input;
  const callable = app.enabled && app.callable;
  const description = codexEnvironmentText(details?.description, 2_000);
  return {
    integrationId: parseAgentIntegrationId(codexEnvironmentIdentity(input.environmentId, 'app', app.id)),
    revision: input.revision, kind: 'connector',
    name: (details ? codexEnvironmentText(details.name, 200) : structuralName(app.runtimeName)) ?? 'App',
    ...(description ? { description } : {}),
    source: { scope: 'remote', origin: 'remote' },
    installation: known(true), enablement: known(app.enabled), authentication: unknown,
    health: callable ? 'ready' : 'unavailable', callability: known(callable),
  };
}
