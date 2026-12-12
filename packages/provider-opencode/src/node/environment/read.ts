// ------------------------------------------------------------------------------------------------
//                read.ts - One read of OpenCode's skills, agents, commands and MCP servers, and its revisions
// ------------------------------------------------------------------------------------------------

import type { AgentEnvironmentReason, AgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import { ZodError } from 'zod/v4';

import { environmentDomainSemanticDigest, environmentObservationDigest } from '@agen-ai/provider-kit/node';

import { nativeRecord } from '../events/types.js';
import type { OpenCodeNative } from '../raw.js';
import type { OpenCodeHttpClient } from '../transport/client.js';
import type { OpenCodeEnvironmentDomain, OpenCodeEnvironmentRead } from './catalogs.js';
import { parseOpenCodeAgents, parseOpenCodeCommands, parseOpenCodeMcp, parseOpenCodeSkills } from './native.js';

async function observe<T>(read: () => Promise<OpenCodeNative | undefined>, parse: (value: OpenCodeNative | undefined) => readonly T[]): Promise<OpenCodeEnvironmentDomain<T>> {
  try {
    const list = nativeRecord(await read())?.data;
    return { kind: 'available', value: parse(list) };
  } catch (error) {
    const capacity = error instanceof RangeError || (error instanceof ZodError && error.issues.some((issue) => issue.code === 'too_big'));
    const malformed = error instanceof TypeError || error instanceof ZodError;
    const reason: AgentEnvironmentReason = capacity ? 'capacity_exceeded' : malformed ? 'native_ambiguity' : 'transient_failure';
    return { kind: 'unavailable', reasons: [reason] };
  }
}

/** What the OpenCode `client` addresses reports for its directory; a list it cannot give is unavailable on its own. */
export async function readOpenCodeEnvironmentLists(client: OpenCodeHttpClient, signal: AbortSignal): Promise<OpenCodeEnvironmentRead> {
  const get = (operation: string, path: string) => () => client.request({ operation, method: 'GET', path, located: true, signal });
  const [skills, commands, agents, mcp] = await Promise.all([
    observe(get('skill.list', '/api/skill'), parseOpenCodeSkills),
    observe(get('command.list', '/api/command'), parseOpenCodeCommands),
    observe(get('agent.list', '/api/agent'), parseOpenCodeAgents),
    observe(get('mcp.list', '/api/mcp'), parseOpenCodeMcp),
  ]);
  signal.throwIfAborted();
  return { skills, commands, agents, mcp };
}

/** Per environment id, a revision that advances only when the inventory changes. */
export function createOpenCodeEnvironmentRevisions() {
  const scopes = new Map<string, Readonly<{ revision: number; fingerprint: string }>>();
  return Object.freeze({
    snapshot(environmentId: string, build: (revision: number) => AgentEnvironmentSnapshot): AgentEnvironmentSnapshot {
      const provisional = build(1);
      const fingerprint = environmentObservationDigest((['content', 'commands', 'extensions', 'integrations'] as const)
        .map((domain) => environmentDomainSemanticDigest(provisional[domain])));
      const previous = scopes.get(environmentId);
      const revision = previous ? previous.revision + (previous.fingerprint === fingerprint ? 0 : 1) : 1;
      scopes.set(environmentId, { revision, fingerprint });
      return revision === 1 ? provisional : build(revision);
    },
  });
}
