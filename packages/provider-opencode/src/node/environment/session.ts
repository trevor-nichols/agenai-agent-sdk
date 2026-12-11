// ------------------------------------------------------------------------------------------------
//                session.ts - A session's OpenCode skills, agents, commands and MCP servers, read live
// ------------------------------------------------------------------------------------------------

import { observeOpenCodeApplication } from '../applicationCallbacks.js';
import { openCodeCallerWait } from '../joinedCalls.js';
import type { AgentEnvironmentSnapshot } from '@agen-ai/agent-protocol';
import type { AgentEnvironmentObservationInput, AgentEnvironmentObservationPort } from '@agen-ai/agent-runtime';

import { OPENCODE_HARNESS_ENVIRONMENT } from '../../capabilities.js';
import type { OpenCodeDisplay } from '../displayText.js';
import type { OpenCodeMaterialization } from '../materializationRuntime.js';
import { createOpenCodeEnvironmentSnapshot } from './catalogs.js';
import { createOpenCodeEnvironmentRevisions, readOpenCodeEnvironmentLists } from './read.js';

/** Reads what the session's running OpenCode reports; revisions advance only when the inventory changes. */
export function createOpenCodeSessionEnvironment(input: {
  readonly materialization: () => Promise<OpenCodeMaterialization>;
  readonly display: OpenCodeDisplay;
  readonly now?: () => Date;
  readonly warn?: (reasonCode: string) => void;
}): AgentEnvironmentObservationPort {
  const revisions = createOpenCodeEnvironmentRevisions();
  async function readSnapshot(read: AgentEnvironmentObservationInput): Promise<AgentEnvironmentSnapshot> {
    read.signal.throwIfAborted();
    const materialization = await input.materialization();
    void observeOpenCodeApplication(read.onProviderExecutionStarted, input.warn);
    const native = await readOpenCodeEnvironmentLists(materialization.client, read.signal);
    const observedAt = (input.now ?? (() => new Date()))().toISOString();
    return revisions.snapshot(read.environmentId, (revision) =>
      createOpenCodeEnvironmentSnapshot({ environmentId: read.environmentId, revision, observedAt, native, display: input.display }));
  }
  return Object.freeze({ kind: 'read', domains: OPENCODE_HARNESS_ENVIRONMENT.session.domains,
    readEnvironment: (read: AgentEnvironmentObservationInput) => openCodeCallerWait(readSnapshot(read), read.signal) });
}
