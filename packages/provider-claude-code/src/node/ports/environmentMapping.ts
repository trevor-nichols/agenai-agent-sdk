// ------------------------------------------------------------------------------------------------
//                environmentMapping.ts - What Claude Code lists as an Agent Protocol environment snapshot
// ------------------------------------------------------------------------------------------------
// Commands are `supportedCommands()` rows; agent definitions are `supportedAgents()`; skills and plugins
// are what the session's init frame lists (Claude reports neither before a turn); MCP integrations are
// `mcpServerStatus()`. Native names and descriptions pass through displayText; ids are digests of the
// native identity scoped to the environment, so no native path or configuration is published. A source
// Claude did not answer is unavailable, never an empty catalog, and what the protocol cannot carry
// (aliases, argument hints, origins Claude leaves unmarked, MCP resources) makes the domain partial.

import { createHash } from 'node:crypto';

import {
  AGENT_COMMAND_CATALOG_MAX_LENGTH, AGENT_EFFECTIVE_CONTENT_CATALOG_MAX_LENGTH, AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT,
  AGENT_EXTENSION_CATALOG_MAX_LENGTH, AGENT_INTEGRATION_CATALOG_MAX_LENGTH, AGENT_INTEGRATION_TOOLS_MAX_LENGTH,
  agentProtocolSerializedJsonBytes, compareStringsByUnicodeCodePoint,
  parseAgentEnvironmentCommandsResult, parseAgentEnvironmentContentResult, parseAgentEnvironmentExtensionsResult,
  parseAgentEnvironmentIntegrationsResult, parseAgentEnvironmentSnapshot,
  type AgentEnvironmentEvidenceExtent, type AgentEnvironmentId, type AgentEnvironmentReason, type AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';

import { claudeCodePublication, claudeCodePublished } from '../credentials.js';
import { displayText } from '../displayText.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { nativeArray, nativeRecord, nativeString, nativeStrings, type NativeRecord } from '../sdk/contracts.js';

export interface ClaudeCodeEnvironmentSources {
  /** `supportedCommands()` rows; undefined when Claude Code did not answer. */
  readonly commands: readonly NativeRecord[] | undefined;
  readonly agents: readonly NativeRecord[] | undefined;
  readonly mcpServers: readonly NativeRecord[] | undefined;
  /** What the session's latest init frame listed; undefined before Claude Code sent one. */
  readonly init: Readonly<{ skills: readonly string[]; plugins: readonly string[] }> | undefined;
}

interface Base {
  readonly environmentId: AgentEnvironmentId;
  readonly revision: number;
  readonly observedAt: string;
  readonly extent: AgentEnvironmentEvidenceExtent;
}

type Reasons = Set<AgentEnvironmentReason>;
type Entry = Record<string, unknown>;

const UNKNOWN = Object.freeze({ kind: 'unknown' } as const);
const KNOWN = Object.freeze({ kind: 'known', value: true } as const);
const UNKNOWN_SOURCE = Object.freeze({ scope: 'unknown', origin: 'unknown' } as const);
const BUNDLED_SOURCE = Object.freeze({ scope: 'system', origin: 'bundled' } as const);

function identity(base: Base, kind: string, ...native: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify([base.environmentId, kind, ...native]), 'utf8').digest('hex');
}

/** Rows that share a native name keep distinct ids by their order of appearance. */
function occurrences() {
  const seen = new Map<string, number>();
  return (key: string) => { const count = seen.get(key) ?? 0; seen.set(key, count + 1); return count; };
}

function ordered(entries: Entry[], key: string, maximum: number, reasons: Reasons): Entry[] {
  const sorted = entries.sort((left, right) => compareStringsByUnicodeCodePoint(String(left[key]), String(right[key])));
  if (sorted.length <= maximum) return sorted;
  reasons.add('capacity_exceeded');
  return sorted.slice(0, maximum);
}

function available(base: Base, reasons: Reasons, catalog: Entry, parse: (value: unknown) => unknown): unknown {
  const result = { kind: 'available', extent: base.extent, completeness: reasons.size > 0 ? 'partial' : 'complete',
    reasons: [...reasons].sort(), catalog: { revision: base.revision, observedAt: base.observedAt, ...catalog } };
  // Measured and validated as it will be published; the domain itself stays a draft until the snapshot is built.
  const published = claudeCodePublication<unknown>(result);
  if (agentProtocolSerializedJsonBytes(published) > AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT) return unavailable('capacity_exceeded');
  try {
    parse(published);
    return result;
  } catch {
    return unavailable('native_ambiguity');
  }
}

const unavailable = (reason: AgentEnvironmentReason) => ({ kind: 'unavailable', reasons: [reason] });

function text(value: unknown, field: 'environment.name' | 'environment.summary'): ClaudeCodeFitted | undefined {
  return displayText(nativeString(value), field);
}

function described(entry: Entry, description: unknown): Entry {
  const summary = text(description, 'environment.summary');
  return summary ? { ...entry, summary } : entry;
}

function commandsDomain(base: Base, rows: readonly NativeRecord[] | undefined): unknown {
  if (!rows) return unavailable('transient_failure');
  const reasons: Reasons = new Set();
  const next = occurrences();
  const commands = rows.flatMap((row) => {
    const name = nativeString(row.name);
    if (!name) { reasons.add('missing_metadata'); return []; }
    const builtin = row.builtin === true;
    if (!builtin || nativeStrings(row.aliases).length > 0 || nativeString(row.argumentHint)) reasons.add('missing_metadata');
    return [described({
      commandId: identity(base, 'command', name, builtin, next(JSON.stringify([name, builtin]))), revision: base.revision,
      name: text(name, 'environment.name') ?? claudeCodeProviderFitted('Claude Code command'), source: builtin ? BUNDLED_SOURCE : UNKNOWN_SOURCE,
      availability: KNOWN,
    }, row.description)];
  });
  return available(base, reasons, { commands: ordered(commands, 'commandId', AGENT_COMMAND_CATALOG_MAX_LENGTH, reasons) },
    parseAgentEnvironmentCommandsResult);
}

function contentDomain(base: Base, sources: ClaudeCodeEnvironmentSources): unknown {
  if (!sources.agents && !sources.init) return unavailable('transient_failure');
  const reasons: Reasons = new Set(sources.agents ? [] : ['transient_failure']);
  // Claude Code names its skills only in the init frame of a session's first turn.
  if (!sources.init) reasons.add('missing_metadata');
  const next = occurrences();
  const agents = (sources.agents ?? []).flatMap((row) => {
    const name = nativeString(row.name);
    reasons.add('missing_metadata');
    if (!name) return [];
    return [described({
      contentId: identity(base, 'agent', name, next(`agent:${name}`)), revision: base.revision, kind: 'agent_definition',
      name: text(name, 'environment.name') ?? claudeCodeProviderFitted('Claude Code agent'), source: UNKNOWN_SOURCE, registration: KNOWN,
      enablement: UNKNOWN, invocation: 'unknown', modelCallability: UNKNOWN, agentDefinition: { mode: 'subagent', hidden: UNKNOWN },
    }, row.description)];
  });
  const rows = sources.commands ?? [];
  const skills = (sources.init?.skills ?? []).map((name) => {
    const row = rows.find((candidate) => candidate.name === name && candidate.builtin === true) ?? rows.find((candidate) => candidate.name === name);
    const builtin = row?.builtin === true;
    if (!builtin) reasons.add('missing_metadata');
    return described({
      contentId: identity(base, 'skill', name, next(`skill:${name}`)), revision: base.revision, kind: 'skill',
      name: text(name, 'environment.name') ?? claudeCodeProviderFitted('Claude Code skill'), source: builtin ? BUNDLED_SOURCE : UNKNOWN_SOURCE,
      registration: KNOWN, enablement: UNKNOWN, invocation: 'unknown', modelCallability: UNKNOWN,
    }, row?.description);
  });
  return available(base, reasons, { content: ordered([...agents, ...skills], 'contentId', AGENT_EFFECTIVE_CONTENT_CATALOG_MAX_LENGTH, reasons) },
    parseAgentEnvironmentContentResult);
}

function extensionsDomain(base: Base, init: ClaudeCodeEnvironmentSources['init']): unknown {
  if (!init) return { kind: 'not_initialized', reasons: [] };
  const reasons: Reasons = new Set();
  const next = occurrences();
  const extensions = init.plugins.map((name) => {
    // The session keeps each plugin's name; its components, version and marketplace are not carried.
    reasons.add('missing_metadata');
    return {
      extensionId: identity(base, 'plugin', name, next(name)), revision: base.revision,
      name: text(name, 'environment.name') ?? claudeCodeProviderFitted('Claude Code plugin'), installation: KNOWN, enablement: KNOWN,
      source: { scope: 'unknown', origin: 'plugin' }, components: [],
    };
  });
  return available(base, reasons, { extensions: ordered(extensions, 'extensionId', AGENT_EXTENSION_CATALOG_MAX_LENGTH, reasons) },
    parseAgentEnvironmentExtensionsResult);
}

const MCP_STATUS: Readonly<Record<string, string>> = Object.freeze({
  connected: 'ready', pending: 'starting', failed: 'unavailable', 'needs-auth': 'unavailable', disabled: 'unavailable',
});

function integrationsDomain(base: Base, servers: readonly NativeRecord[] | undefined): unknown {
  if (!servers) return unavailable('transient_failure');
  const reasons: Reasons = new Set();
  const next = occurrences();
  const integrations = servers.flatMap((server) => {
    const name = nativeString(server.name);
    if (!name) { reasons.add('missing_metadata'); return []; }
    // mcpServerStatus reports no resources, so every server's inventory is partial.
    reasons.add('missing_metadata');
    const native = nativeString(server.status) ?? '';
    if (native === 'needs-auth') reasons.add('authentication_required');
    if (!(native in MCP_STATUS)) reasons.add('native_ambiguity');
    const status = MCP_STATUS[native] ?? 'unavailable';
    const occurrence = next(name);
    const toolNames = occurrences();
    const tools = nativeArray(server.tools).map(nativeRecord).flatMap((tool) => {
      const toolName = nativeString(tool.name);
      if (!toolName) return [];
      return [described({ toolId: identity(base, 'mcp-tool', name, occurrence, toolName, toolNames(toolName)),
        name: text(toolName, 'environment.name') ?? claudeCodeProviderFitted('MCP tool') }, tool.description)];
    });
    const shown = text(name, 'environment.name') ?? claudeCodeProviderFitted('MCP server');
    return [{
      integrationId: identity(base, 'mcp', name, occurrence), revision: base.revision, kind: 'mcp', name: shown, status,
      servers: [{ serverId: identity(base, 'mcp-server', name, occurrence), name: shown, status,
        tools: ordered(tools, 'toolId', AGENT_INTEGRATION_TOOLS_MAX_LENGTH, reasons), resources: [] }],
    }];
  });
  return available(base, reasons, { integrations: ordered(integrations, 'integrationId', AGENT_INTEGRATION_CATALOG_MAX_LENGTH, reasons) },
    parseAgentEnvironmentIntegrationsResult);
}

export function claudeCodeEnvironmentSnapshot(base: Base, sources: ClaudeCodeEnvironmentSources): AgentEnvironmentSnapshot {
  const draft = {
    schemaVersion: 1, environmentId: base.environmentId, revision: base.revision,
    content: contentDomain(base, sources),
    commands: commandsDomain(base, sources.commands),
    extensions: extensionsDomain(base, sources.init),
    integrations: integrationsDomain(base, sources.mcpServers),
  };
  return claudeCodePublished(() => parseAgentEnvironmentSnapshot(claudeCodePublication<unknown>(draft)));
}
