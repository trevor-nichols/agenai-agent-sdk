// ------------------------------------------------------------------------------------------------
//                interactionCatalog.ts - Codex operation catalog - Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  parseAgentOperationCatalog,
  type AgentOperationCatalog,
} from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Catalog Vocabulary
// ------------------------------------------------------------------------------------------------

export const CODEX_INTERACTION_CATALOG_REVISION = 1;
export const CODEX_COMPACT_CONTEXT_OPERATION_ID = 'compact-context';

export const CODEX_OPERATION_CATALOG: AgentOperationCatalog =
  parseAgentOperationCatalog({
    revision: CODEX_INTERACTION_CATALOG_REVISION,
    operations: [
      {
        operationId: CODEX_COMPACT_CONTEXT_OPERATION_ID,
        revision: 1,
        kind: 'session_control',
        title: 'Compact context',
        description:
          'Codex asks the model to summarize the conversation and replaces the thread\'s history with that summary and the '
          + 'earlier user messages, recorded as a compaction checkpoint; later turns in the same thread see the summary instead '
          + 'of the earlier turns in full.',
        context: 'session',
        timing: 'idle_session',
        executionMode: 'immediate',
        fields: [],
        confirmation: 'required',
        idempotency: 'required',
        resultKind: 'none',
      },
    ],
  });
