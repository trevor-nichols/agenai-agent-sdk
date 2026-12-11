// ------------------------------------------------------------------------------------------------
//                interactionCatalog.ts - Grok Build operation and managed-content catalog
// ------------------------------------------------------------------------------------------------

import {
  parseAgentOperationCatalog,
  type AgentOperationCatalog,
} from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Catalog Vocabulary
// ------------------------------------------------------------------------------------------------

export const GROK_BUILD_INTERACTION_CATALOG_REVISION = 1;
export const GROK_BUILD_COMPACT_CONTEXT_OPERATION_ID = 'compact-context';

export const GROK_BUILD_OPERATION_CATALOG: AgentOperationCatalog =
  parseAgentOperationCatalog({
    revision: GROK_BUILD_INTERACTION_CATALOG_REVISION,
    operations: [
      {
        operationId: GROK_BUILD_COMPACT_CONTEXT_OPERATION_ID,
        revision: 1,
        kind: 'session_control',
        title: 'Compact context',
        description:
          'Compact the current Grok Build session context while preserving the same conversation.',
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
