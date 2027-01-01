// ------------------------------------------------------------------------------------------------
//                selectionPublication.ts - Preserve exact Codex turn facts through the final credential boundary
// ------------------------------------------------------------------------------------------------

import { createAgentProviderEvidence, type AgentProviderEventOutput, type AgentProviderObservationEvidence } from '@agen-ai/agent-runtime';
import { controlReason } from '@agen-ai/provider-kit';

import { CODEX_TURN_SELECTION_SOURCE, type CodexTurnSelection } from '../../turnSelection.js';
import type { CodexDisplay } from '../displayText.js';
import type { CodexSessionVerification } from '../verification/admission.js';

function evidence(data: CodexTurnSelection) {
  return createAgentProviderEvidence({ category: 'provider_event', source: CODEX_TURN_SELECTION_SOURCE, data });
}

const protectedReport = evidence({ kind: 'unavailable', reason: 'protected' });
const limitReport = evidence({ kind: 'unavailable', reason: 'limit' });
const pending = new WeakMap<object, () => AgentProviderObservationEvidence>();

/** Check every native value and their concatenation before exposing either evidence format. */
export function codexSelectionPrivacy(
  fields: readonly (readonly [string, string])[], display: CodexDisplay, protects?: (value: unknown) => boolean,
) {
  const joined = fields.map(([, value]) => value).join('');
  const unsafe = (value: string) => protects?.(value) || (display.credentials?.replace(value) ?? value) !== value;
  const safe = () => !unsafe(joined) && !fields.some(([, value]) => unsafe(value));
  return { safe, displayed: () => safe() && fields.every(([field, value]) => display.text(value, field) === value) };
}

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
  verification?: Pick<CodexSessionVerification, 'protects' | 'admissionAtCompletion' | 'controls'>,
): AgentProviderEventOutput {
  const refs = output.event.providerRefs;
  const withEvidence = (attachment: AgentProviderObservationEvidence) => Object.freeze({ ...output, evidence: attachment });
  function defer(attachment: AgentProviderObservationEvidence, privacy?: ReturnType<typeof codexSelectionPrivacy>) {
    // Even a withheld selection may have a controlled receipt awaiting its last consent check.
    // Keep the shared fallback immutable and give each pending delivery its own identity.
    if (!privacy && !(verification?.controls && report.admission === 'checked_before_send')) return withEvidence(attachment);
    const staged = privacy ? attachment : Object.freeze({ ...attachment });
    pending.set(staged, () => {
      try {
        const visible = privacy?.displayed();
        if (!visible && !verification?.controls) return protectedReport;
        // Close can buffer a terminal, and the display callback can withdraw approval.
        // Recheck after display and keep the first invalidation recorded by the observer.
        const invalidated = report.admission === 'checked_before_send'
          && verification?.admissionAtCompletion() === 'invalidated';
        if (invalidated) verification.controls?.observer.invalidate(controlReason('stale', 'observe'));
        if (!privacy) return attachment;
        // Authority callbacks also run host code. Never restore or publish edited selection facts.
        if (!visible || !privacy.safe()) return protectedReport;
        return invalidated ? evidence({ ...report, admission: 'invalidated' }) : attachment;
      } catch {
        return protectedReport;
      }
    });
    return withEvidence(staged);
  }

  if (report.threadId !== undefined && refs?.conversationId !== report.threadId
    || report.turnId !== undefined && refs?.turnId !== report.turnId) return defer(protectedReport);

  const attachment = evidence(report);
  if (attachment.truncated) return defer(limitReport);
  const privacy = codexSelectionPrivacy(nativeFields(report), display, verification?.protects);
  try {
    if (privacy.displayed() && privacy.safe()) return defer(attachment, privacy);
  } catch {
    // A display error cannot replace the native terminal.
  }
  return defer(protectedReport);
}

/** Recognize only this adapter's own attachments, including outputs drained into the close queue. */
export function publishCodexTurnSelection(attachment: object): AgentProviderObservationEvidence | undefined {
  if (attachment === protectedReport) return protectedReport;
  if (attachment === limitReport) return limitReport;
  const publish = pending.get(attachment);
  return publish && Object.freeze({ ...publish() });
}
