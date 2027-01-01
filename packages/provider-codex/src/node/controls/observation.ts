// ------------------------------------------------------------------------------------------------
//                observation.ts - Native Codex settings scoped to one approved thread and turn
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { containsHostSensitiveMaterial, controlReason } from '@agen-ai/provider-kit';

import { codexControlSchema, isCodexControlIdentifier, isCodexSummary } from '../../controlReceipt.js';
import type { CodexControlField, CodexControlSelection } from '../../controlTypes.js';
import { isCodexSelectionText, type CodexTurnSelection } from '../../turnSelection.js';
import type { CodexDisplay } from '../displayText.js';
import { codexRecord, type CodexJsonObject, type CodexJsonRpcId } from '../protocol.js';
import { codexSelectionPrivacy } from '../turn/selectionPublication.js';
import {
  matchesControlAccess, matchesControlApproval, matchesControlThread, matchesControlWorkspace, reportsNonLocalExecutor,
} from './opening.js';
import type { CodexControlRuntime } from './runtime.js';

function matchesTier(expected: CodexControlSelection['serviceTier'], actual: unknown) {
  if (!expected || actual === undefined) return true;
  if (expected.kind === 'standard') return actual === 'default';
  return actual === expected.id || (expected.id === 'fast' && actual === 'priority');
}

/** Permission drift revokes pending grants. After dispatch, model and tier reports are turn evidence. */
export function matchesControlSettings(controls: CodexControlRuntime, settings: CodexJsonObject): boolean {
  if (!matchesControlApproval(controls, settings.approvalPolicy, settings.approvalsReviewer, true)
    || !matchesControlAccess(controls, settings.sandboxPolicy, settings.activePermissionProfile, true)) return false;
  if (controls.observer.receipt().send !== 'prepared') return true;
  // Codex derives the thread model from the collaboration settings. Mode, effort and summary are turn defaults.
  const nested = codexRecord(codexRecord(settings.collaborationMode).settings);
  return (settings.model === undefined || settings.model === controls.selection.model)
    && (nested.model === undefined || nested.model === controls.selection.model)
    && (settings.modelProvider === undefined || settings.modelProvider === 'openai')
    && matchesTier(controls.selection.serviceTier, settings.serviceTier);
}

// ------------------------------------------------------------------------------------------------
//                Buffer projections, never frames. A later receipt or boundary can disprove attribution.
// ------------------------------------------------------------------------------------------------

type Source = 'thread/settings/updated' | 'thread/read' | 'thread/started';
type Conflicts = Map<keyof CodexControlSelection, Source>;
type Snapshot = { completed: boolean; conflicts: Conflicts };
type Fact =
  | { kind: 'reported'; source: Source; field: keyof CodexControlSelection; value: NonNullable<CodexControlSelection[keyof CodexControlSelection]> }
  | { kind: 'conflict'; source: Source; field: keyof CodexControlSelection; turnId?: string }
  | { kind: 'child'; id: string }
  | { kind: 'reroute'; turnId: string; from: string; to: string }
  | { kind: 'retry'; turnId: string };

function bounded(value: unknown): value is string {
  return isCodexSelectionText(value) && value.length <= 128;
}

export function createCodexControlObservation(
  controls: CodexControlRuntime, display: CodexDisplay, protects: (value: unknown) => boolean,
  isSubagent: (threadId: string) => boolean, revoke: () => void,
) {
  const { observer, selection } = controls;
  const facts: Fact[] = [];
  // Keep one value-free contradiction per field even if the provisional detail is withheld.
  const conflicts: Conflicts = new Map();
  // Turn boundaries may precede the start reply. Keep only a completion bit and
  // value-free conflicts per candidate, independently of the detail budget.
  const candidates = new Map<string, Snapshot>();
  let candidatesFull = false;
  let overflow = false;
  let executorMismatch = false;
  let finished = false;
  let acknowledged: string | undefined;

  function candidate(id: string): Snapshot | undefined {
    const current = candidates.get(id);
    if (current) return current;
    // Never reopen an untracked ID. Its completion may have been among the
    // omitted frames, even if the reply subsequently frees the other slots.
    if (candidatesFull) return;
    if (candidates.size >= AGENT_PROTOCOL_COLLECTION_MAX_LENGTH) {
      candidatesFull = true;
      revoke();
      return;
    }
    const entry: Snapshot = { completed: false, conflicts: new Map() };
    candidates.set(id, entry);
    return entry;
  }

  function append(fact: Fact) {
    if ('field' in fact && !conflicts.has(fact.field)) {
      const expected = selection[fact.field];
      const matches = codexControlSchema.fields[fact.field].matches ?? isDeepStrictEqual;
      if (fact.kind === 'conflict' || (expected !== undefined && !matches(expected, fact.value))) {
        conflicts.set(fact.field, fact.source);
      }
    }
    // No provisional window may retain more observations than a complete receipt.
    if (facts.length >= AGENT_PROTOCOL_COLLECTION_MAX_LENGTH) overflow = true;
    else facts.push(fact);
  }

  function settings(data: CodexJsonObject, source: Source, scope: 'thread' | 'history' | { turnId: string; provisionalOnly?: boolean } = 'thread') {
    const notification = source === 'thread/started';
    if (notification && !matchesControlThread(controls, data)) return;
    function conflict(field: keyof CodexControlSelection) {
      if (typeof scope === 'object') {
        const entry = candidate(scope.turnId);
        if (!entry || entry.completed) return;
        if (!entry.conflicts.has(field)) entry.conflicts.set(field, source);
        if (acknowledged === scope.turnId) revoke();
        if (scope.provisionalOnly) return;
        append({ kind: 'conflict', field, source, turnId: scope.turnId });
      } else {
        append({ kind: 'conflict', field, source });
      }
    }
    function report<F extends keyof CodexControlSelection>(field: F, value: NonNullable<CodexControlSelection[F]>) {
      append({ kind: 'reported', source, field, value });
    }
    const effort = source === 'thread/settings/updated' ? data.effort : data.reasoningEffort;
    // Neither notifications of thread creation nor history-bearing reads can confirm the pair.
    if (scope === 'thread' && !notification && data.modelProvider === 'openai') {
      if (isCodexControlIdentifier(data.model)) report('model', data.model);
      else if (data.model !== undefined) conflict('model');
      if (isCodexControlIdentifier(effort)) report('reasoningEffort', effort);
      else if (effort !== undefined) conflict('reasoningEffort');
    } else {
      // The Thread on a notification can use null for unavailable model and effort.
      const present = (value: unknown) => notification ? value != null : value !== undefined;
      if ((data.modelProvider !== undefined && data.modelProvider !== 'openai')
        || (present(data.model) && data.model !== selection.model)) conflict('model');
      if (present(effort) && effort !== selection.reasoningEffort) conflict('reasoningEffort');
    }
    // A snapshot can disprove the session's workspace, never confirm the turn's permissions.
    const sameWorkspace = matchesControlWorkspace(controls, data);
    if (!sameWorkspace) conflict('access');
    if (source !== 'thread/settings/updated') return;

    // Only this turn's collector sees attributed settings updates. Earlier sticky defaults and
    // thread snapshots cannot establish the effect of turn/start.summary.
    const { summary, approvalPolicy, approvalsReviewer, sandboxPolicy, activePermissionProfile, serviceTier } = data;
    if (selection.summary !== undefined && summary !== undefined) {
      if (summary !== selection.summary) revoke();
      if (isCodexSummary(summary)) report('summary', summary);
      else conflict('summary');
    }
    if (approvalPolicy === 'on-request' || approvalPolicy === 'never') report('approvalPolicy', approvalPolicy);
    if (approvalsReviewer === 'user' || approvalsReviewer === 'auto_review') report('approvalsReviewer', approvalsReviewer);
    if (!matchesControlApproval(controls, approvalPolicy, undefined, true)) conflict('approvalPolicy');
    if (!matchesControlApproval(controls, undefined, approvalsReviewer, true)) conflict('approvalsReviewer');
    if (sameWorkspace && (sandboxPolicy !== undefined || activePermissionProfile !== undefined)) {
      const expected = selection.access ?? controls.inheritedAccess;
      if (!matchesControlAccess(controls, sandboxPolicy, activePermissionProfile, true)) conflict('access');
      else if (expected && matchesControlAccess(controls, sandboxPolicy, activePermissionProfile)) report('access', expected);
    }
    if (serviceTier === 'default') report('serviceTier', { kind: 'standard' });
    else if (isCodexControlIdentifier(serviceTier)) report('serviceTier', { kind: 'listed', id: serviceTier });
    else if (serviceTier !== undefined && (selection.serviceTier || serviceTier !== null)) conflict('serviceTier');

    if (data.collaborationMode !== undefined) {
      const { mode, settings: pair } = codexRecord(data.collaborationMode);
      const nested = codexRecord(pair);
      if (nested.model !== selection.model || nested.reasoning_effort !== selection.reasoningEffort) {
        if (isCodexControlIdentifier(nested.model) && nested.model !== selection.model) report('model', nested.model);
        else if (nested.model !== undefined && nested.model !== selection.model) conflict('model');
        if (isCodexControlIdentifier(nested.reasoning_effort) && nested.reasoning_effort !== selection.reasoningEffort) {
          report('reasoningEffort', nested.reasoning_effort);
        } else if (nested.reasoning_effort !== undefined && nested.reasoning_effort !== selection.reasoningEffort) conflict('reasoningEffort');
        return conflict('collaboration');
      }
      if (mode !== 'default' && mode !== 'plan') return conflict('collaboration');
      report('collaboration', mode);
    }
  }

  function publish(
    report: CodexTurnSelection, request: CodexJsonRpcId | undefined, confirmed?: { threadId: string; turnId: string },
  ) {
    if (finished) return;
    finished = true;
    const invalidate = (code: 'ambiguous' | 'mismatch' | 'incomplete' | 'stale', field?: CodexControlField) =>
      observer.invalidate(controlReason(code, 'observe', field));
    try {
      const incomplete = candidatesFull || (report.kind === 'unavailable' && (report.reason === 'limit' || report.reason === 'protected'));
      if (request === undefined || !confirmed || confirmed.threadId !== observer.receipt().ids.sessionId) {
        return invalidate(incomplete ? 'incomplete' : 'ambiguous');
      }
      const { turnId } = confirmed;
      const requestId = String(request);
      const identity: [string, string][] = [['requestId', requestId], ['turnId', turnId]];
      // Once attribution fails, drop all provisional values. Only value-free conflicts
      // naming the independently acknowledged and completed turn can survive.
      if (!report.turnId || candidatesFull) {
        const named = candidates.get(turnId)?.conflicts;
        const ids = codexSelectionPrivacy(identity, display, protects);
        if (named?.size && !identity.some(([, value]) => containsHostSensitiveMaterial(value)) && ids.displayed() && ids.safe()) {
          observer.bind({ requestId, turnId });
          for (const [field, source] of named) observer.conflict(field, source);
        }
        return invalidate(incomplete || overflow ? 'incomplete' : 'ambiguous');
      }
      const fields = [...identity];
      const owned = facts.filter((fact) => {
        if (fact.kind === 'child') return isSubagent(fact.id);
        return !('turnId' in fact) || fact.turnId === turnId;
      });
      for (const fact of owned) {
        if (fact.kind === 'reported') {
          if (typeof fact.value === 'string') fields.push([fact.field === 'reasoningEffort' ? 'effort' : fact.field, fact.value]);
          else if (typeof fact.value === 'object' && 'id' in fact.value) fields.push([fact.field, fact.value.id]);
        } else if (fact.kind === 'reroute') fields.push(['fromModel', fact.from], ['toModel', fact.to]);
        else if (fact.kind === 'child') fields.push(['threadId', fact.id]);
      }
      const privacy = codexSelectionPrivacy(fields, display, protects);
      if (overflow || fields.some(([, value]) => containsHostSensitiveMaterial(value)) || !privacy.displayed() || !privacy.safe()) {
        const ids = codexSelectionPrivacy(identity, display, protects);
        if (ids.displayed() && ids.safe()) {
          observer.bind({ requestId, turnId });
          for (const [field, source] of conflicts) observer.conflict(field, source);
        }
        return invalidate('incomplete');
      }
      observer.bind({ requestId, turnId });
      for (const fact of owned) {
        switch (fact.kind) {
          case 'reported':
            observer.reported(fact.field, fact.source, fact.value);
            if (fact.field === 'summary' && fact.value !== selection.summary) invalidate('mismatch', 'summary');
            break;
          case 'conflict':
            observer.conflict(fact.field, fact.source);
            invalidate('mismatch', fact.field);
            break;
          case 'reroute': observer.reroute(fact.from, fact.to); break;
          case 'retry': observer.retry(); break;
          case 'child': observer.child(fact.id); break;
        }
      }
      if (executorMismatch) invalidate('mismatch', 'access');
      if (report.kind === 'conflict') invalidate('mismatch');
      if (report.admission === 'invalidated') invalidate('stale');
    } catch {
      // An unsafe native value or unavailable display policy cannot replace the original terminal.
      invalidate('incomplete');
    }
  }

  return {
    settings, publish, revoke,
    approvalExecutor(id: unknown) {
      // An approval can disprove local scope without proving that anything ran.
      if (!reportsNonLocalExecutor(id)) return;
      executorMismatch = true;
      revoke();
    },
    completedBeforeReply(id: string) {
      const entry = candidate(id);
      if (entry) entry.completed = true;
    },
    // The reply selects one candidate. A different turn ending early cannot
    // close the window for contradictions on the acknowledged turn.
    acknowledge(id: string) {
      acknowledged = id;
      const entry = candidates.get(id);
      candidates.clear();
      if (entry) candidates.set(id, entry);
      if (entry?.conflicts.size) revoke();
      return entry?.completed === true;
    },
    cancel() {
      const { send } = observer.receipt();
      if (send === 'dispatched' || send === 'uncertain') observer.cancel();
    },
    child(id: unknown) { if (bounded(id)) append({ kind: 'child', id }); },
    retry(id: unknown) { if (bounded(id)) append({ kind: 'retry', turnId: id }); },
    reroute(turnId: string, from: string, to: string) {
      if (bounded(turnId) && bounded(from) && bounded(to)) append({ kind: 'reroute', turnId, from, to });
      else overflow = true;
    },
  };
}
