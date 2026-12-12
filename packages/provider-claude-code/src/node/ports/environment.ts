// ------------------------------------------------------------------------------------------------
//                environment.ts - Instance discovery and session observation of Claude Code's environment
// ------------------------------------------------------------------------------------------------
// Both read Claude Code's own lists: discovery from a short-lived query in the requested working
// directory, observation from the session's live query. A list method the installed SDK lacks falls back
// to the initialization's own list; a list Claude does not answer is unavailable in the snapshot.

import type { AgentEnvironmentDiscoveryPort, AgentEnvironmentObservationPort } from '@agen-ai/agent-runtime';

import { CLAUDE_CODE_ENVIRONMENT_CAPABILITY } from '../../capabilityValues.js';
import { nativeRecord, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeNativeConnection } from '../session/native.js';
import type { ClaudeCodeRuntime } from '../session/runtime.js';
import { claudeCodeEnvironmentSnapshot, type ClaudeCodeEnvironmentSources } from './environmentMapping.js';
import type { ClaudeCodeNativeQueries } from './nativeQuery.js';

type ListMethod = 'supportedCommands' | 'supportedAgents' | 'mcpServerStatus';

async function readList(connection: ClaudeCodeNativeConnection, method: ListMethod, initialized: unknown)
  : Promise<readonly NativeRecord[] | undefined> {
  const read = (connection.query as unknown as Partial<Record<ListMethod, () => Promise<unknown>>>)[method];
  if (typeof read !== 'function') return Array.isArray(initialized) ? initialized.map(nativeRecord) : undefined;
  try {
    const value = await read.call(connection.query);
    return Array.isArray(value) ? value.map(nativeRecord) : undefined;
  } catch {
    return undefined;
  }
}

export async function readClaudeCodeEnvironmentSources(connection: ClaudeCodeNativeConnection,
  init: ClaudeCodeEnvironmentSources['init']): Promise<ClaudeCodeEnvironmentSources> {
  const raw = connection.initialization.raw;
  const [commands, agents, mcpServers] = await Promise.all([
    readList(connection, 'supportedCommands', raw.commands),
    readList(connection, 'supportedAgents', raw.agents),
    readList(connection, 'mcpServerStatus', undefined),
  ]);
  return { commands, agents, mcpServers, init };
}

export function createClaudeCodeInstanceEnvironment(input: {
  readonly queries: ClaudeCodeNativeQueries;
  readonly now: () => Date;
}): AgentEnvironmentDiscoveryPort {
  let revision = 0;
  return Object.freeze({
    ...CLAUDE_CODE_ENVIRONMENT_CAPABILITY,
    async readEnvironment(read) {
      const sources = await input.queries.read({ purpose: 'claude_code_environment_discovery', cwd: read.workingDirectory, signal: read.signal },
        (connection) => readClaudeCodeEnvironmentSources(connection, undefined));
      revision += 1;
      return claudeCodeEnvironmentSnapshot({ environmentId: read.environmentId, revision, observedAt: input.now().toISOString(),
        extent: 'workspace_discovery' }, sources);
    },
  });
}

/** The init frame's lists, once the session has received one (it always names Claude's tools). */
function initLists(runtime: ClaudeCodeRuntime): ClaudeCodeEnvironmentSources['init'] {
  const state = runtime.state;
  if (state.tools.length === 0 && state.slashCommands.length === 0) return undefined;
  return { skills: state.skills, plugins: state.plugins };
}

export function createClaudeCodeSessionEnvironment(runtime: ClaudeCodeRuntime): AgentEnvironmentObservationPort {
  let revision = 0;
  return Object.freeze({
    ...CLAUDE_CODE_ENVIRONMENT_CAPABILITY,
    async readEnvironment(read) {
      const connection = runtime.connection;
      if (!connection || runtime.status !== 'open') throw runtime.stopped();
      const sources = await readClaudeCodeEnvironmentSources(connection, initLists(runtime));
      read.signal.throwIfAborted();
      revision += 1;
      return claudeCodeEnvironmentSnapshot({ environmentId: read.environmentId, revision, observedAt: runtime.now().toISOString(),
        extent: 'session' }, sources);
    },
  });
}
