// ------------------------------------------------------------------------------------------------
//                selectionPublication.ts - Preserve exact Codex turn facts through the final credential boundary
// ------------------------------------------------------------------------------------------------

import { createAgentProviderEvidence, type AgentProviderEventOutput, type AgentProviderObservationEvidence } from '@agen-ai/agent-runtime';

import { CODEX_TURN_SELECTION_SOURCE, type CodexTurnSelection } from '../../turnSelection.js';
import type { CodexDisplay } from '../displayText.js';
import type { CodexSessionVerification } from '../verification/admission.js';

function evidence(data: CodexTurnSelection) {
  return createAgentProviderEvidence({ category: 'provider_event', source: CODEX_TURN_SELECTION_SOURCE, data });
}

const protectedReport = evidence({ kind: 'unavailable', reason: 'protected' });
const limitReport = evidence({ kind: 'unavailable', reason: 'limit' });
const pending = new WeakMap<object, () => AgentProviderObservationEvidence>();

/** Only native values are display text. Schema vocabulary and the source are fixed protocol identifiers. */
function nativeFields(report: CodexTurnSelection) {
  const fields: [string, string][] = [];
  function add(name: string, value: string | null | undefined) {
    if (value != null) fields.push([name, value]);
  }
  add('threadId', report.threadId);
  add('turnId', report.turnId);
  add('model', report.requested?.model);
  add('effort', report.requested?.reasoningEffort);
  if (report.kind === 'reported') {
    add('model', report.observed.model);
    add('effort', report.observed.reasoningEffort);
    add('modelProvider', report.observed.modelProvider);
  }
  for (const change of report.reroutes ?? []) {
    add('fromModel', change.fromModel);
    add('toModel', change.toModel);
    add('reason', change.reason);
  }
  return fields;
}

/** Keep the normalized event, ordering, and any structured result intact. Never publish edited selection facts. */
export function attachCodexTurnSelection(
  output: AgentProviderEventOutput, report: CodexTurnSelection, display: CodexDisplay,
  verification?: Pick<CodexSessionVerification, 'protects' | 'admissionAtCompletion'>,
): AgentProviderEventOutput {
  const refs = output.event.providerRefs;
  const withEvidence = (attachment: AgentProviderObservationEvidence) => Object.freeze({ ...output, evidence: attachment });
  if (report.threadId !== undefined && refs?.conversationId !== report.threadId
    || report.turnId !== undefined && refs?.turnId !== report.turnId) return withEvidence(protectedReport);

  const attachment = evidence(report);
  if (attachment.truncated) return withEvidence(limitReport);
  const fields = nativeFields(report);
  const joined = fields.map(([, value]) => value).join('');
  const unsafe = (value: string) => verification?.protects(value) || (display.credentials?.replace(value) ?? value) !== value;
  const publish = (final: boolean) => {
    try {
      if (unsafe(joined) || fields.some(([, value]) => unsafe(value))) return protectedReport;
      for (const [field, value] of fields) {
        if (display.text(value, field) !== value) return protectedReport;
      }
      // Close can buffer a terminal, and display callbacks can withdraw approval during the final pull.
      // Recheck after display, then apply privacy again because the authority callbacks also run host code.
      const invalidated = final && report.admission === 'checked_before_send'
        && verification?.admissionAtCompletion() === 'invalidated';
      if (unsafe(joined) || fields.some(([, value]) => unsafe(value))) return protectedReport;
      return invalidated ? evidence({ ...report, admission: 'invalidated' }) : attachment;
    } catch {
      return protectedReport;
    }
  };
  if (publish(false) !== attachment) return withEvidence(protectedReport);
  pending.set(attachment, () => publish(true));
  return withEvidence(attachment);
}

/** Recognize only this adapter's own attachments, including outputs drained into the close queue. */
export function publishCodexTurnSelection(attachment: object): AgentProviderObservationEvidence | undefined {
  if (attachment === protectedReport) return protectedReport;
  if (attachment === limitReport) return limitReport;
  const publish = pending.get(attachment);
  return publish && Object.freeze({ ...publish() });
}
