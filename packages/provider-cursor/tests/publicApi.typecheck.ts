// ------------------------------------------------------------------------------------------------
//                publicApi.typecheck.ts - Published Cursor provider declarations
// ------------------------------------------------------------------------------------------------

import {
  CURSOR_PROVIDER_DESCRIPTION, CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection,
} from '@agen-ai/provider-cursor';
import type { CursorRun } from '@agen-ai/provider-cursor/node';
import type { ProviderDescription } from '@agen-ai/provider-kit';
import type { Run } from '@cursor/sdk';

export const description: ProviderDescription = CURSOR_PROVIDER_DESCRIPTION;
export const platforms: readonly ['darwin', 'linux'] = CURSOR_PROVIDER_DESCRIPTION.platforms;
export const selectionSource: 'cursor.run_selection.v1' = CURSOR_RUN_SELECTION_SOURCE;
export const parseSelection: (evidence: unknown) => CursorRunSelection = parseCursorRunSelection;

export function readSelection(evidence: unknown) {
  const selection = parseSelection(evidence);
  switch (selection.kind) {
    case 'reported': {
      const ids: readonly string[] = [selection.agentId, selection.runId, selection.requestId, selection.model.id];
      const source: 'handle' | 'result' | 'handle_and_result' = selection.source;
      const maxMode: boolean | undefined = selection.model.maxMode;
      const params: readonly { readonly id: string; readonly value: string }[] | undefined = selection.model.params;
      // @ts-expect-error The report is read-only.
      selection.runId = 'other';
      // @ts-expect-error The model is read-only.
      selection.model.maxMode = true;
      // @ts-expect-error The list is read-only.
      selection.model.params?.pop();
      if (selection.model.params?.[0]) {
        // @ts-expect-error Each pair is read-only.
        selection.model.params[0].value = 'other';
      }
      return { ids, source, maxMode, params };
    }
    case 'conflict': {
      const reason: 'agent_id' | 'run_id' | 'request_id' | 'model' = selection.reason;
      return reason;
    }
    case 'unavailable': {
      const reason: 'no_run' | 'no_result' | 'missing_identity' | 'missing_model' | 'invalid' | 'protected' | 'limit' = selection.reason;
      return reason;
    }
    default: return selection satisfies never;
  }
}

// A legacy peer can still provide just the original methods. A native handle also fits unchanged.
declare const legacy: Pick<Run, 'stream' | 'wait' | 'cancel' | 'steer'>;
declare const native: Run;
export const legacyRun: CursorRun = legacy;
export const nativeRun: CursorRun = native;
export const runSelectionFields: Partial<Pick<Run, 'agentId' | 'id' | 'requestId' | 'model'>> = {
  agentId: nativeRun.agentId, id: nativeRun.id, requestId: nativeRun.requestId, model: nativeRun.model,
};
