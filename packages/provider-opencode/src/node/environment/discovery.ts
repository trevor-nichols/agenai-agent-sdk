// ------------------------------------------------------------------------------------------------
//                discovery.ts - A working directory's OpenCode skills, agents, commands and MCP servers, before any session
// ------------------------------------------------------------------------------------------------

import { observeOpenCodeApplication } from '../applicationCallbacks.js';
import { openCodeCallerWait } from '../joinedCalls.js';
import type { AgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import type { AgentEnvironmentDiscoveryInput, AgentEnvironmentDiscoveryPort } from '@agen-ai/agent-runtime';

import { OPENCODE_HARNESS_ENVIRONMENT } from '../../capabilities.js';
import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeServerConnection } from '../serverConnection.js';
import { resolveSessionWorkingDirectory } from '../workingDirectory.js';
import { createOpenCodeEnvironmentSnapshot } from './catalogs.js';
import { createOpenCodeEnvironmentRevisions, readOpenCodeEnvironmentLists } from './read.js';

/**
 * OpenCode lists skills, agents, commands and MCP servers per directory without a session: each read asks the
 * instance's OpenCode (a server started for the read, or the attached one) for the working directory it names.
 */
export function createOpenCodeEnvironmentDiscovery(input: {
  readonly connection: OpenCodeServerConnection;
  readonly display: OpenCodeDisplay;
  readonly now?: () => Date;
  readonly warn?: (reasonCode: string) => void;
}): AgentEnvironmentDiscoveryPort {
  const revisions = createOpenCodeEnvironmentRevisions();
  let reads = 0;
  async function readSnapshot(read: AgentEnvironmentDiscoveryInput): Promise<AgentEnvironmentSnapshot> {
    read.signal.throwIfAborted();
    const directory = await resolveSessionWorkingDirectory(read.workingDirectory);
    reads += 1;
    void observeOpenCodeApplication(read.onProviderExecutionStarted, input.warn);
    const server = await input.connection.launcher(directory, `environment:${reads}`)({ onEvent: () => undefined, signal: read.signal });
    try {
      const native = await readOpenCodeEnvironmentLists(server.client, read.signal);
      const observedAt = (input.now ?? (() => new Date()))().toISOString();
      return revisions.snapshot(read.environmentId, (revision) => createOpenCodeEnvironmentSnapshot({
        environmentId: read.environmentId, extent: 'workspace_discovery', revision, observedAt, native, display: input.display }));
    } finally {
      await server.stop().catch(() => undefined);
    }
  }
  return Object.freeze({ kind: 'read', domains: OPENCODE_HARNESS_ENVIRONMENT.instance.domains,
    readEnvironment: (read: AgentEnvironmentDiscoveryInput) => openCodeCallerWait(readSnapshot(read), read.signal) });
}
