// ------------------------------------------------------------------------------------------------
//                runSelection.ts - Versioned Cursor primary run selection evidence
// ------------------------------------------------------------------------------------------------

import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT, validateAgentProviderEvidence } from '@agen-ai/agent-runtime';
import { selectionFields, selectionReader, type CursorSelectionModel } from './runSelectionFields.js';

export const CURSOR_RUN_SELECTION_SOURCE = 'cursor.run_selection.v1';

const sources = ['handle', 'result', 'handle_and_result'] as const;
const conflicts = ['agent_id', 'run_id', 'request_id', 'model'] as const;
const unavailable = ['no_run', 'no_result', 'missing_identity', 'missing_model', 'invalid', 'protected', 'limit'] as const;

/** The SDK's primary execution selection. It cannot attest backend routing or omitted defaults. */
export type CursorRunSelection =
  | Readonly<{ kind: 'reported'; agentId: string; runId: string; requestId: string;
      source: typeof sources[number]; model: CursorSelectionModel }>
  | Readonly<{ kind: 'conflict'; reason: typeof conflicts[number] }>
  | Readonly<{ kind: 'unavailable'; reason: typeof unavailable[number] }>;

function invalid(): never {
  throw new TypeError('Invalid Cursor run selection evidence.');
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  return allowed.find((candidate) => candidate === value) ?? invalid();
}

function readReport(input: unknown): CursorRunSelection {
  const fields = selectionFields(input, ['kind', 'reason', 'agentId', 'runId', 'requestId', 'source', 'model']);
  const { kind } = fields;
  if (kind === 'reported') {
    if (Object.hasOwn(fields, 'reason')) invalid();
    const read = selectionReader();
    return Object.freeze({ kind, agentId: read.text(fields.agentId), runId: read.text(fields.runId),
      requestId: read.text(fields.requestId), source: member(fields.source, sources), model: read.model(fields.model, 'wire') });
  }
  if (Object.keys(fields).length !== 2) invalid();
  if (kind === 'conflict') return Object.freeze({ kind, reason: member(fields.reason, conflicts) });
  if (kind === 'unavailable') return Object.freeze({ kind, reason: member(fields.reason, unavailable) });
  return invalid();
}

/**
 * Decode the complete evidence attachment from a trusted Cursor terminal event.
 * The caller verifies the provider and containing event. Invalid evidence throws TypeError.
 */
export function parseCursorRunSelection(evidence: unknown): CursorRunSelection {
  try {
    const { category, source, data, dataBytes, originalDataBytes, redacted, truncated, truncationReason } =
      selectionFields(evidence, ['category', 'source', 'data', 'dataBytes', 'originalDataBytes', 'redacted', 'truncated', 'truncationReason']);
    if (category !== 'provider_event' || source !== CURSOR_RUN_SELECTION_SOURCE || truncated !== false || redacted !== true
      || truncationReason !== null || typeof dataBytes !== 'number' || dataBytes > AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT
      || originalDataBytes !== dataBytes) invalid();
    const report = readReport(data);
    validateAgentProviderEvidence({ category, source, data: report, dataBytes, originalDataBytes, redacted, truncated, truncationReason });
    return report;
  } catch {
    // Never expose native values, accessor errors or validator details.
    return invalid();
  }
}
