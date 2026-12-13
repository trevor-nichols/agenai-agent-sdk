// ------------------------------------------------------------------------------------------------
//                catalogs.ts - Grok Build environment catalogues and extension descriptors
// ------------------------------------------------------------------------------------------------


import {
  parseAgentCommandCatalog,
  parseAgentEffectiveContentCatalog,
  parseAgentExtensionCatalog,
  parseAgentExtensionId,
  parseAgentIntegrationCatalog,
  parseAgentIntegrationId,
  parseAgentIntegrationServerId,
  parseAgentIntegrationToolId,
  parseAgentIsoDateTime,
  type AgentCommandCatalog,
  type AgentEnvironmentId,
  type AgentEnvironmentSource,
  type AgentEffectiveContentCatalog,
  type AgentEffectiveContentDescriptor,
  type AgentExtensionCatalog,
  type AgentExtensionComponent,
  type AgentExtensionDescriptor,
  type AgentIntegrationToolDescriptor,
  type AgentIntegrationCatalog,
  type AgentIntegrationStatus,
  type AgentMcpIntegrationDescriptor,
} from '@agen-ai/agent-protocol';

import type {
  GrokBuildNativeCommand,
  GrokBuildNativeMcpServer,
  GrokBuildNativePlugin,
  GrokBuildNativeSkill,
} from './native.js';

import {
  assertPositiveRevision, assertUnique, commandMatchesSkill, compareIds, known, UNKNOWN_FACT,
  grokBuildEnvironmentIdentity, grokBuildEnvironmentText, mapGrokBuildCommand, mapGrokBuildSkill,
} from './mapping.js';

function pluginScope(scope: string): AgentEnvironmentSource {
  switch (scope) {
    case 'project': return { scope: 'project', origin: 'plugin' };
    case 'user': return { scope: 'user', origin: 'plugin' };
    // `cli` and `config` describe where a plugin was registered in the native
    // client, not a portable workspace scope. Preserve known plugin
    // provenance while refusing to invent a public location scope.
    case 'cli':
    case 'config':
    default: return { scope: 'unknown', origin: 'plugin' };
  }
}

function pluginComponentName(value: string): string {
  return grokBuildEnvironmentText(value, 200) ?? 'Component';
}


export function mapGrokBuildPlugin(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly plugin: GrokBuildNativePlugin;
  readonly content?: readonly AgentEffectiveContentDescriptor[];
}): AgentExtensionDescriptor {
  assertPositiveRevision(input.revision);
  const extensionId = parseAgentExtensionId(grokBuildEnvironmentIdentity(
    input.environmentId,
    'plugin',
    input.plugin.id,
  ));
  const components: AgentExtensionComponent[] = [];
  for (const name of input.plugin.skillNames ?? []) {
    const component: AgentExtensionComponent = { kind: 'skill', name: pluginComponentName(name) };
    const target = input.content?.find((entry) => (
      entry.kind === 'skill'
      && entry.name === name
      && entry.extension?.extensionId === extensionId
    ));
    components.push(target ? {
      ...component,
      target: {
        domain: 'content',
        id: target.contentId,
        revision: target.revision,
        catalogRevision: input.revision,
      },
    } : component);
  }
  // The native plugin response supplies names for agents but no agent
  // descriptors. Preserve those names as descriptive extension components;
  // never fabricate effective agent-definition entries.
  for (const name of input.plugin.agentNames ?? []) {
    components.push({ kind: 'agent_definition', name: pluginComponentName(name) });
  }
  if (input.plugin.hookCount > 0 && input.plugin.hookStatus !== 'none') {
    components.push({ kind: 'hook', name: 'Hooks' });
  }
  if (input.plugin.mcpServerCount > 0 && input.plugin.mcpStatus !== 'none') {
    components.push({ kind: 'mcp_server', name: 'MCP servers' });
  }
  components.sort((left, right) => (
    left.kind < right.kind ? -1 : left.kind > right.kind
      ? 1
      : left.name < right.name ? -1 : left.name > right.name ? 1 : 0
  ));
  const summary = grokBuildEnvironmentText(input.plugin.description, 2_000);
  const version = grokBuildEnvironmentText(input.plugin.version, 200);
  return {
    extensionId,
    revision: input.revision,
    name: grokBuildEnvironmentText(input.plugin.name, 200) ?? 'Plugin',
    ...(summary ? { summary } : {}),
    ...(version ? { version } : {}),
    // The native list has no independent installed/loaded bit. Keep the
    // distinction explicit instead of upgrading an observed row to installed.
    installation: UNKNOWN_FACT,
    enablement: known(input.plugin.enabled),
    source: pluginScope(input.plugin.scope),
    components,
  };
}

function mcpStatus(server: GrokBuildNativeMcpServer): AgentIntegrationStatus {
  if (!server.enabled) return 'unavailable';
  switch (server.status) {
    case 'ready': return 'ready';
    case 'initializing': return 'starting';
    case 'unavailable': return 'unavailable';
    default: return 'unavailable';
  }
}

export function mapGrokBuildMcpServer(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly server: GrokBuildNativeMcpServer;
}): AgentMcpIntegrationDescriptor {
  assertPositiveRevision(input.revision);
  const nativeTools = input.server.tools ?? [];
  if (nativeTools.length > 100 || nativeTools.length > input.server.toolCount) {
    throw new RangeError('grok_build_mcp_tools_invalid');
  }
  const status = mcpStatus(input.server);
  const safeServerName = grokBuildEnvironmentText(input.server.name, 200) ?? 'MCP server';
  const serverIdentity = grokBuildEnvironmentIdentity(
    input.environmentId,
    'mcp-server',
    input.server.name,
  );
  const tools = nativeTools.map((tool): AgentIntegrationToolDescriptor => {
    const mapped = {
      toolId: parseAgentIntegrationToolId(grokBuildEnvironmentIdentity(
        input.environmentId,
        'mcp-tool',
        JSON.stringify([input.server.name, tool.name]),
      )),
      name: grokBuildEnvironmentText(tool.name, 200) ?? 'Tool',
    };
    const description = grokBuildEnvironmentText(tool.description, 2_000);
    return description === undefined ? mapped : { ...mapped, description };
  }).sort((left, right) => compareIds(left, right, 'toolId'));
  return {
    integrationId: parseAgentIntegrationId(grokBuildEnvironmentIdentity(
      input.environmentId,
      'mcp',
      input.server.name,
    )),
    revision: input.revision,
    kind: 'mcp',
    name: safeServerName,
    status,
    servers: [{
      serverId: parseAgentIntegrationServerId(serverIdentity),
      name: safeServerName,
      status,
      tools,
      // The qualified Grok response does not expose resources.
      resources: [],
    }],
  };
}

interface CatalogInput {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly observedAt: string;
  readonly extent: 'workspace_discovery' | 'session';
}

function catalogInput(input: CatalogInput): void {
  assertPositiveRevision(input.revision);
  if (input.extent !== 'workspace_discovery' && input.extent !== 'session') {
    throw new TypeError('grok_build_environment_extent_invalid');
  }
  parseAgentIsoDateTime(input.observedAt);
}

function extensionForSkill(
  skill: GrokBuildNativeSkill,
  plugins: readonly GrokBuildNativePlugin[],
): GrokBuildNativePlugin | undefined {
  if (!skill.plugin_name) return undefined;
  const matches = plugins.filter((plugin) => (
    plugin.id === skill.plugin_name || plugin.name === skill.plugin_name
  ));
  return matches.length === 1 ? matches[0] : undefined;
}

export function mapGrokBuildContentCatalog(input: CatalogInput & {
  readonly skills: readonly GrokBuildNativeSkill[];
  readonly commands: readonly GrokBuildNativeCommand[];
  readonly plugins?: readonly GrokBuildNativePlugin[];
  readonly invocationQualified?: (
    skill: GrokBuildNativeSkill,
    command: GrokBuildNativeCommand,
  ) => boolean;
}): AgentEffectiveContentCatalog {
  catalogInput(input);
  assertUnique(input.commands.map((command) => command.name), 'commands');
  const plugins = input.plugins ?? [];
  assertUnique(plugins.map((plugin) => plugin.id), 'plugins');
  const content = input.skills.map((skill) => {
    const command = input.commands.find((candidate) => commandMatchesSkill(candidate, skill));
    const plugin = extensionForSkill(skill, plugins);
    const extension = plugin ? {
      extensionId: parseAgentExtensionId(grokBuildEnvironmentIdentity(
        input.environmentId,
        'plugin',
        plugin.id,
      )),
      revision: input.revision,
      catalogRevision: input.revision,
    } : undefined;
    return mapGrokBuildSkill({
      environmentId: input.environmentId,
      revision: input.revision,
      skill,
      ...(command ? { command } : {}),
      ...(extension ? { extension } : {}),
      invocationQualified: command !== undefined
        && input.invocationQualified?.(skill, command) === true,
    });
  }).sort((left, right) => compareIds(left, right, 'contentId'));
  return parseAgentEffectiveContentCatalog({
    revision: input.revision,
    observedAt: input.observedAt,
    content,
  });
}

export function mapGrokBuildCommandsCatalog(input: CatalogInput & {
  readonly commands: readonly GrokBuildNativeCommand[];
}): AgentCommandCatalog {
  catalogInput(input);
  assertUnique(input.commands.map((command) => command.name), 'commands');
  const commands = input.commands.map((command) => mapGrokBuildCommand({
    environmentId: input.environmentId,
    revision: input.revision,
    command,
  })).sort((left, right) => compareIds(left, right, 'commandId'));
  return parseAgentCommandCatalog({
    revision: input.revision,
    observedAt: input.observedAt,
    commands,
  });
}

export function mapGrokBuildExtensionsCatalog(input: CatalogInput & {
  readonly plugins: readonly GrokBuildNativePlugin[];
  readonly content?: readonly AgentEffectiveContentDescriptor[];
}): AgentExtensionCatalog {
  catalogInput(input);
  assertUnique(input.plugins.map((plugin) => plugin.id), 'plugins');
  const extensions = input.plugins.map((plugin) => mapGrokBuildPlugin({
    environmentId: input.environmentId,
    revision: input.revision,
    plugin,
    ...(input.content === undefined ? {} : { content: input.content }),
  })).sort((left, right) => compareIds(left, right, 'extensionId'));
  return parseAgentExtensionCatalog({
    revision: input.revision,
    observedAt: input.observedAt,
    extensions,
  });
}

export function mapGrokBuildIntegrationsCatalog(input: CatalogInput & {
  readonly mcpServers: readonly GrokBuildNativeMcpServer[];
}): AgentIntegrationCatalog {
  catalogInput(input);
  assertUnique(input.mcpServers.map((server) => server.name), 'mcp_servers');
  const integrations = input.mcpServers.map((server) => mapGrokBuildMcpServer({
    environmentId: input.environmentId,
    revision: input.revision,
    server,
  })).sort((left, right) => compareIds(left, right, 'integrationId'));
  return parseAgentIntegrationCatalog({
    revision: input.revision,
    observedAt: input.observedAt,
    integrations,
  });
}
