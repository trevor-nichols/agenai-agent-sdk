// ------------------------------------------------------------------------------------------------
//                catalogs.ts - OpenCode's own environment inventories as a canonical environment snapshot
// ------------------------------------------------------------------------------------------------

import {
  AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT, agentProtocolSerializedJsonBytes,
  parseAgentEnvironmentContentResult, parseAgentEnvironmentCommandsResult, parseAgentEnvironmentIntegrationsResult,
  parseAgentCommandId, parseAgentEffectiveContentId, parseAgentEnvironmentSnapshot,
  parseAgentIntegrationId, parseAgentIntegrationServerId,
  type AgentEnvironmentId, type AgentEnvironmentReason, type AgentEnvironmentSnapshot,
} from '@agen-ai/agent-protocol';
import { ZodError } from 'zod/v4';

import { canonicalJsonSha256 } from '@agen-ai/provider-kit/node';

import type { OpenCodeDisplay } from '../displayText.js';
import { openCodeHoldFitted, openCodeSettleDraft } from '../fittedPositions.js';
import type { OpenCodeFittedText } from '../fittedText.js';
import type { OpenCodeNative } from '../raw.js';
import { OPENCODE_MCP_STATUS } from '../tolerance.js';
import type { OpenCodeObservedAgent, OpenCodeObservedCommand, OpenCodeObservedMcp, OpenCodeObservedSkill } from './native.js';

export type OpenCodeEnvironmentDomain<T> =
  | Readonly<{ kind: 'available'; value: readonly T[] }>
  | Readonly<{ kind: 'unavailable'; reasons: readonly AgentEnvironmentReason[] }>;

export interface OpenCodeEnvironmentRead {
  readonly skills: OpenCodeEnvironmentDomain<OpenCodeObservedSkill>;
  readonly commands: OpenCodeEnvironmentDomain<OpenCodeObservedCommand>;
  readonly agents: OpenCodeEnvironmentDomain<OpenCodeObservedAgent>;
  readonly mcp: OpenCodeEnvironmentDomain<OpenCodeObservedMcp>;
}

const SOURCE = Object.freeze({ scope: 'unknown', origin: 'unknown' } as const);
const UNKNOWN = Object.freeze({ kind: 'unknown' } as const);
const registered = Object.freeze({ kind: 'known', value: true } as const);

/** OpenCode's name or summary as the display policy leaves it, within the protocol's canonical text rules. */
function shown(policy: OpenCodeDisplay, value: OpenCodeNative | undefined, field: string, fallback?: string, maximum = 2000): OpenCodeFittedText | string | undefined {
  return policy.text(value, maximum, field) ?? fallback;
}

function domain<T>(value: unknown, parse: (value: unknown) => T): T | { kind: 'unavailable'; reasons: readonly AgentEnvironmentReason[] } {
  try {
    if (agentProtocolSerializedJsonBytes(value) > AGENT_ENVIRONMENT_DOMAIN_CATALOG_BYTES_LIMIT) throw new RangeError('catalog_capacity');
    return parse(value);
  } catch (error) {
    const capacity = error instanceof RangeError || error instanceof ZodError && error.issues.some((issue) => issue.code === 'too_big');
    return { kind: 'unavailable', reasons: [capacity ? 'capacity_exceeded' : 'native_ambiguity'] };
  }
}

export function openCodeSkillContentId(environmentId: AgentEnvironmentId, skill: Pick<OpenCodeObservedSkill, 'id' | 'path'>) {
  return parseAgentEffectiveContentId(canonicalJsonSha256([environmentId, 'skill', skill.id, skill.path]));
}

export function openCodeAgentContentId(environmentId: AgentEnvironmentId, agent: Pick<OpenCodeObservedAgent, 'id'>) {
  return parseAgentEffectiveContentId(canonicalJsonSha256([environmentId, 'agent', agent.id]));
}

/** OpenCode's own skills, agents, commands and MCP servers as the session's environment snapshot. */
export function createOpenCodeEnvironmentSnapshot(input: {
  readonly environmentId: AgentEnvironmentId;
  readonly extent?: 'session' | 'workspace_discovery';
  readonly revision: number;
  readonly observedAt: string;
  readonly native: OpenCodeEnvironmentRead;
  readonly display: OpenCodeDisplay;
}): AgentEnvironmentSnapshot {
  const { environmentId, revision, observedAt, native } = input;
  const display = (value: OpenCodeNative | undefined, fallback?: string, maximum?: number) => shown(input.display, value, 'environment', fallback, maximum);
  const unavailable = (reasons: readonly AgentEnvironmentReason[]) => ({ kind: 'unavailable', reasons });
  const contentReasons = [...new Set([
    ...(native.skills.kind === 'unavailable' ? native.skills.reasons : []),
    ...(native.agents.kind === 'unavailable' ? native.agents.reasons : []),
  ])];
  const content = native.skills.kind === 'available' || native.agents.kind === 'available' ? {
    kind: 'available', extent: input.extent ?? 'session', completeness: contentReasons.length ? 'partial' : 'complete', reasons: contentReasons,
    catalog: { revision, observedAt, content: [
      ...(native.skills.kind === 'available' ? native.skills.value : []).map((skill) => {
        const summary = display(skill.description);
        return { contentId: openCodeSkillContentId(environmentId, skill), revision, kind: 'skill',
          name: display(skill.name, 'Skill', 200), ...(summary ? { summary } : {}), source: SOURCE,
          registration: registered, enablement: UNKNOWN, invocation: 'unknown', modelCallability: UNKNOWN };
      }),
      ...(native.agents.kind === 'available' ? native.agents.value : []).map((agent) => {
        const summary = display(agent.description);
        return { contentId: openCodeAgentContentId(environmentId, agent),
          revision, kind: 'agent_definition', name: display(agent.name, 'Agent', 200), ...(summary ? { summary } : {}), source: SOURCE,
          registration: registered, enablement: UNKNOWN, invocation: 'unknown', modelCallability: UNKNOWN,
          agentDefinition: { mode: agent.mode, hidden: agent.hidden === undefined ? UNKNOWN : { kind: 'known', value: agent.hidden } } };
      }),
    ].sort((a, b) => a.contentId.localeCompare(b.contentId)) },
  } : unavailable(contentReasons);
  const commands = native.commands.kind === 'available' ? {
    kind: 'available', extent: input.extent ?? 'session', completeness: 'complete', reasons: [],
    catalog: { revision, observedAt, commands: native.commands.value.map((command) => {
      const summary = display(command.description);
      return { commandId: parseAgentCommandId(canonicalJsonSha256([environmentId, 'command', command.name])), revision,
        name: display(command.name, 'Command', 200), ...(summary ? { summary } : {}), source: SOURCE, availability: registered };
    }).sort((a, b) => a.commandId.localeCompare(b.commandId)) },
  } : unavailable(native.commands.reasons);
  const integrations = native.mcp.kind === 'available' ? {
    kind: 'available', extent: input.extent ?? 'session', completeness: native.mcp.value.length ? 'partial' : 'complete',
    reasons: native.mcp.value.length ? ['missing_metadata'] : [],
    catalog: { revision, observedAt, integrations: native.mcp.value.map((server) => {
      const status = OPENCODE_MCP_STATUS.read(server.status.status);
      const name = display(server.name, 'MCP server', 200);
      return { integrationId: parseAgentIntegrationId(canonicalJsonSha256([environmentId, 'mcp', server.name])), revision,
        kind: 'mcp', name, status, servers: [{ serverId: parseAgentIntegrationServerId(canonicalJsonSha256([environmentId, 'mcp-server', server.name])),
          name, status, tools: [], resources: [] }] };
    }).sort((a, b) => a.integrationId.localeCompare(b.integrationId)) },
  } : unavailable(native.mcp.reasons);
  // Fitted names and summaries settle into the snapshot, which holds them by position for the boundary's guard.
  const settled = openCodeSettleDraft<Readonly<Record<'content' | 'commands' | 'integrations', unknown>>>({ content, commands, integrations });
  return openCodeHoldFitted(parseAgentEnvironmentSnapshot({ schemaVersion: 1, environmentId, revision,
    content: domain(settled.value.content, parseAgentEnvironmentContentResult), commands: domain(settled.value.commands, parseAgentEnvironmentCommandsResult),
    extensions: { kind: 'unsupported', reasons: [] }, integrations: domain(settled.value.integrations, parseAgentEnvironmentIntegrationsResult) }), settled.fitted);
}
