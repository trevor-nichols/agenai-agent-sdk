// ------------------------------------------------------------------------------------------------
//                interactionCatalog.ts - OpenCode's session operations and catalog revisions
// ------------------------------------------------------------------------------------------------

import { parseAgentOperationCatalog } from '@agen-ai/agent-protocol';

// ------------------------------------------------------------------------------------------------
//                Operations
// ------------------------------------------------------------------------------------------------

/**
 * Revision 3 dropped the diagnostic-MCP operations with the forced diagnostic server; revision 4 added OpenCode's revert;
 * revision 5 says that the next prompt commits a staged revert.
 */
export const OPENCODE_OPERATION_CATALOG_REVISION = 5;
export const OPENCODE_CONFIGURATION_CATALOG_REVISION = 1;
export const OPENCODE_COMPACT_SESSION_OPERATION_ID = 'compact-session';
export const OPENCODE_REVERT_OPERATION_IDS = Object.freeze({ revert: 'revert-last-turn', keep: 'keep-revert', undo: 'undo-revert' });

const sessionControl = (operationId: string, title: string, description: string) => ({
  operationId, revision: 1, kind: 'session_control', title, description,
  context: 'session', timing: 'idle_session', executionMode: 'immediate',
  fields: [], confirmation: 'required', idempotency: 'required', resultKind: 'canonical_output',
} as const);

export const OPENCODE_OPERATION_CATALOG = parseAgentOperationCatalog({
  revision: OPENCODE_OPERATION_CATALOG_REVISION,
  operations: [
    sessionControl(OPENCODE_COMPACT_SESSION_OPERATION_ID, 'Compact conversation', 'Summarize the conversation and continue in the same session.'),
    sessionControl(OPENCODE_REVERT_OPERATION_IDS.keep, 'Keep revert', 'OpenCode deletes the turns of the staged revert for good, as the next prompt would.'),
    sessionControl(OPENCODE_REVERT_OPERATION_IDS.revert, 'Revert last turn',
      'OpenCode stages a revert of the last turn (one turn earlier each time) and restores the files it changed; the next prompt deletes the staged turns.'),
    sessionControl(OPENCODE_REVERT_OPERATION_IDS.undo, 'Undo revert', 'OpenCode cancels the staged revert and keeps every turn; only this, before the next prompt, keeps them.'),
  ],
});
