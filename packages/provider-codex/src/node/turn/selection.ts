// ------------------------------------------------------------------------------------------------
//                selection.ts - Correlate Codex settings with one native turn in wire order
// ------------------------------------------------------------------------------------------------

import { CODEX_SELECTION_REROUTE_LIMIT, isCodexSelectionText, type CodexTurnSelection } from '../../turnSelection.js';
import type { createCodexControlObservation } from '../controls/observation.js';
import { CODEX_NATIVE_EVIDENCE_IDS } from '../nativeEvidenceIds.generated.js';
import { codexMessageKindDeclared } from '../nativeTolerance.js';
import {
  codexRecord, isCodexAppServerRequest, isCodexAppServerResponse,
  type CodexAppServerInboundMessage, type CodexJsonObject, type CodexJsonRpcId, type CodexJsonValue,
} from '../protocol.js';

type Report = Extract<CodexTurnSelection, { kind: 'reported' }>;
type Reroute = Report['reroutes'][number];
type Unavailable = Extract<CodexTurnSelection, { kind: 'unavailable' }>['reason'];

/** For a declared frame, undefined means no turn claim. Null means a
 * required reference was missing or the two wire spellings disagree. */
export function codexActivityTurn(method: string, params: CodexJsonObject): CodexJsonValue | undefined {
  if (method === 'thread/readState/changed') {
    // Only an unread result names a turn. Even an empty thread can be marked unread at threadStart.
    const unread = codexRecord(codexRecord(params.readState).firstUnread);
    return unread.type === 'turn' ? unread.turnId ?? null : undefined;
  }
  if (method === 'thread/realtime/item/started' || method === 'thread/realtime/item/completed') {
    const item = codexRecord(params.item);
    if (item.type !== 'turnInputAccepted' && item.type !== 'bemItemPromoted') return;
    if (item.turn_id !== undefined && item.turnId !== undefined && item.turn_id !== item.turnId) return null;
    return item.turn_id ?? item.turnId ?? null;
  }
  const paths = CODEX_NATIVE_EVIDENCE_IDS[method];
  if (paths?.includes('sourceTurnId')) return params.sourceTurnId ?? null;
  if (paths?.includes('turnId')) return params.turnId ?? null;
  if (paths?.includes('?turnId')) return params.turnId ?? undefined;
}

/** Only live snapshots may contribute in-progress IDs. A persisted history cannot settle them. */
export function* inProgressCodexTurns(thread: CodexJsonObject) {
  if (!Array.isArray(thread.turns)) return;
  for (const turn of thread.turns) {
    if (codexRecord(turn).status === 'inProgress') yield turn;
  }
}

/** An explicit collaboration mode overrides the top-level pair, including its omitted effort. */
function requestedPair(params: CodexJsonObject): Report['requested'] | undefined {
  const mode = params.collaborationMode;
  const settings = mode == null ? params : codexRecord(codexRecord(mode).settings);
  const model = settings.model ?? null;
  const reasoningEffort = (mode == null ? settings.effort : settings.reasoning_effort) ?? null;
  if (model === null && mode != null) return undefined;
  if (model !== null && !isCodexSelectionText(model)) return undefined;
  if (reasoningEffort !== null && !isCodexSelectionText(reasoningEffort)) return undefined;
  return { model, reasoningEffort };
}

/**
 * One collector per execution. Only the writer opens the interval. The first boundary tentatively
 * names its turn, even if completion beats the receipt. A receipt must independently agree before
 * publication. Never retain native frames, their task input, or a history of settings snapshots.
 */
export function createCodexTurnSelection(
  threadId: string, readActive: (signal: AbortSignal) => Promise<CodexJsonValue>,
  controls?: ReturnType<typeof createCodexControlObservation>,
) {
  let requestId: CodexJsonRpcId | undefined;
  let requested: Report['requested'] | undefined;
  let nativeTurn: string | undefined;
  let activityTurn: string | undefined;
  let receiptTurn: string | null | undefined; // undefined while pending, null after an unusable or duplicate reply
  let terminalTurn: string | undefined;
  let stopped = false;
  let unavailable: Unavailable | undefined;
  let conflict = false;
  let inactive = false;
  let seenModel: string | undefined;
  let seenProvider: string | undefined;
  let seenEffort: string | null | undefined;
  let observation: Pick<Report, 'observed' | 'source'> | undefined;
  const read = new AbortController();
  let changes: { turnId: string; reroute?: Reroute }[] = [];

  function fail(reason: Unavailable) {
    if (!unavailable) controls?.revoke();
    unavailable ??= reason;
    read.abort();
  }

  function observe(settings: CodexJsonObject, source: Report['source'] | 'thread_snapshot', history = false) {
    // Once Codex leaves active status, later thread-wide updates cannot be attributed to
    // this turn. Keep the evidence that arrived before the break in continuity.
    if (inactive) return;
    if (source === 'settings_update') controls?.settings(settings, 'thread/settings/updated');
    const snapshot = history || source === 'thread_snapshot';
    const { model, modelProvider } = settings;
    const effort = source === 'settings_update' ? settings.effort : settings.reasoningEffort;
    if ((model != null && !isCodexSelectionText(model)) || (modelProvider != null && !isCodexSelectionText(modelProvider))
      || (effort != null && !isCodexSelectionText(effort))) return fail('protected');
    // Even a partial update can contradict a usable one. Never combine partials into a report.
    const reasoningEffort = !snapshot && model != null && modelProvider != null ? effort ?? null : effort;
    const nested = codexRecord(codexRecord(settings.collaborationMode).settings);
    if ((nested.model !== undefined && nested.model !== model)
      || (nested.reasoning_effort !== undefined && nested.reasoning_effort !== reasoningEffort)
      || (seenModel !== undefined && model != null && model !== seenModel)
      || (seenProvider !== undefined && modelProvider != null && modelProvider !== seenProvider)
      || (seenEffort !== undefined && reasoningEffort !== undefined && reasoningEffort !== seenEffort)) {
      conflict = true;
      read.abort();
      return;
    }
    if (model != null) seenModel = model;
    if (modelProvider != null) seenProvider = modelProvider;
    if (reasoningEffort !== undefined) seenEffort = reasoningEffort;
    // A thread-wide snapshot can contradict evidence, but cannot establish a turn's selection.
    if (snapshot || model == null || modelProvider == null) return;
    // A matching notification is direct evidence even when the fallback arrived first.
    if (!observation || source === 'settings_update') {
      observation = { observed: { model, modelProvider, reasoningEffort: reasoningEffort ?? null }, source };
    }
  }

  async function requestMetadata() {
    if (read.signal.aborted || observation) return;
    try {
      // Only ingress consumes the result. The Promise can settle after the terminal in the same batch.
      await readActive(read.signal);
    } catch {
      // A refused, timed-out or canceled observation never changes execution or triggers a retry.
    }
  }

  function boundary(params: CodexJsonObject, kind: 'receipt' | 'turn/started' | 'turn/completed') {
    const turn = codexRecord(params.turn);
    // A valid receipt and terminal can still identify negative evidence when a competing
    // boundary has made the thread-wide selection unavailable. Never accept a second reply.
    // Controlled turn/start never supplies a parent. Codex therefore starts
    // its own chain. Older peers may omit the root or return null.
    const consistent = (params.threadId === undefined || params.threadId === threadId)
      && (params.turnId === undefined || params.turnId === turn.id)
      && (!controls || turn.rootTurnId == null || turn.rootTurnId === turn.id);
    const id = isCodexSelectionText(turn.id) ? turn.id : null;
    if (kind === 'receipt') receiptTurn = consistent && receiptTurn === undefined ? id : null;
    if (!id) return fail(turn.id == null ? 'ambiguous_turn' : 'protected');
    if (!consistent || (kind === 'receipt' && !receiptTurn)) return fail('ambiguous_turn');
    if (kind === 'receipt' && controls) {
      terminalTurn = controls.acknowledge(id) ? id : undefined;
    }
    if (kind === 'turn/completed' && (receiptTurn === undefined || id === receiptTurn)) {
      if (receiptTurn === undefined) controls?.completedBeforeReply(id);
      if (terminalTurn) return;
      terminalTurn = id;
      read.abort();
    }
    if (nativeTurn === undefined) {
      nativeTurn = id;
      changes = changes.filter((change) => change.turnId === nativeTurn);
    }
    if (id !== nativeTurn || (activityTurn !== undefined && activityTurn !== id)) return fail('ambiguous_turn');
    if (kind === 'receipt' && !unavailable) {
      // Leave the transport callback before another write. A synchronous terminal closes this window.
      if (!terminalTurn && !observation) queueMicrotask(() => { void requestMetadata(); });
    }
  }

  // Inactive status ends steering eligibility, even if matching settings arrived first.
  // It cannot erase that evidence or settle the turn in place of its native terminal.
  function activeStatus(status: CodexJsonValue | undefined) {
    const active = codexRecord(status).type === 'active';
    if (!active) inactive = true;
    return active;
  }

  function metadata(thread: CodexJsonObject, source: 'thread_snapshot' | 'active_thread_read') {
    if (thread.id !== threadId || !activeStatus(thread.status)) return;
    let named: string | null | undefined;
    for (const turn of inProgressCodexTurns(thread)) {
      if (!terminalTurn) boundary({ turn }, 'turn/started');
      const id = codexRecord(turn).id;
      named = isCodexSelectionText(id) && (named === undefined || named === id) ? id : null;
    }
    const history = thread.turns !== undefined && (!Array.isArray(thread.turns) || thread.turns.length !== 0);
    // Idle ends continuity for thread-wide evidence and steering. An explicit live turn
    // can still disprove its own controls without reopening that window.
    if (named && (receiptTurn === undefined || named === receiptTurn)) {
      controls?.settings(thread, source === 'thread_snapshot' ? 'thread/started' : 'thread/read',
        { turnId: named, provisionalOnly: !!terminalTurn });
    } else if (source === 'active_thread_read' && !inactive && !unavailable) {
      controls?.settings(thread, 'thread/read', history ? 'history' : 'thread');
    }
    if (!unavailable && !terminalTurn) observe(thread, source, history);
  }

  function rerouted(params: CodexJsonObject) {
    const { turnId, fromModel, toModel, reason } = params;
    if (!isCodexSelectionText(turnId)) return fail(turnId == null ? 'ambiguous_turn' : 'protected');
    if (nativeTurn !== undefined && nativeTurn !== turnId) return;
    if (changes.length >= CODEX_SELECTION_REROUTE_LIMIT) return fail('limit');
    if (isCodexSelectionText(fromModel) && isCodexSelectionText(toModel) && isCodexSelectionText(reason)) {
      controls?.reroute(turnId, fromModel, toModel);
      changes.push({ turnId, reroute: { fromModel, toModel, reason } });
    } else {
      // A malformed pre-receipt reroute may still belong to a different turn.
      changes.push({ turnId });
    }
  }

  // A request or progress frame can disprove ownership but cannot replace
  // the start receipt, establish a turn boundary or publish its own ID.
  function checkActivity(id: CodexJsonValue) {
    if (!isCodexSelectionText(id)) return fail(id == null ? 'ambiguous_turn' : 'protected');
    activityTurn ??= id;
    if (activityTurn !== id || (nativeTurn !== undefined && nativeTurn !== id)) fail('ambiguous_turn');
  }

  function receive(frame: CodexAppServerInboundMessage) {
    if (requestId === undefined || stopped || (unavailable && !controls)) return;
    if (isCodexAppServerResponse(frame)) {
      if (frame.id !== requestId || (terminalTurn && receiptTurn)) return;
      if ('error' in frame) {
        receiptTurn = null;
        return fail('ambiguous_turn');
      }
      return boundary(codexRecord(frame.result), 'receipt');
    }
    if (terminalTurn && (!controls || receiptTurn !== undefined)) return;
    if (isCodexAppServerRequest(frame)) {
      // Even callbacks answered by the provider can disprove turn ownership.
      if (!controls || unavailable || !codexMessageKindDeclared(frame)) return;
      const params = codexRecord(frame.params);
      const id = codexActivityTurn(frame.method, params);
      if (id === undefined) return;
      if (!isCodexSelectionText(params.threadId)) return fail('ambiguous_turn');
      if (params.threadId !== threadId) return;
      checkActivity(id);
      // MCP's environmentId names a registration, not the executor for an approval.
      if (frame.method === 'item/commandExecution/requestApproval' || frame.method === 'item/permissions/requestApproval') {
        controls.approvalExecutor(params.environmentId);
      }
      return;
    }
    // A provisional terminal seals the ordinary stream. Only turn-specific
    // conflicts and completions may still matter if the reply names another ID.
    const provisionalOnly = !!terminalTurn || !!unavailable;
    if (provisionalOnly && frame.method !== 'thread/started' && frame.method !== 'turn/completed') return;
    if (frame.method === 'thread/started') {
      const thread = codexRecord(frame.params?.thread);
      if (!provisionalOnly && thread.id !== threadId) controls?.child(thread.id);
      return metadata(thread, 'thread_snapshot');
    }
    if (controls && !provisionalOnly && frame.params && codexMessageKindDeclared(frame)) {
      const goalOwner = frame.method === 'thread/goal/updated' && codexRecord(frame.params.goal).threadId === threadId;
      if (frame.params.threadId === threadId || goalOwner) {
        const id = codexActivityTurn(frame.method, frame.params);
        if (id !== undefined) checkActivity(id);
        if (unavailable) return;
      }
    }
    if (frame.params?.threadId !== threadId) return;
    switch (frame.method) {
      case 'turn/started':
      case 'turn/completed': return boundary(frame.params, frame.method);
      case 'thread/status/changed': activeStatus(frame.params.status); return;
      case 'thread/settings/updated': return observe(codexRecord(frame.params.threadSettings), 'settings_update');
      case 'model/rerouted': return rerouted(frame.params);
      case 'error': if (frame.params.willRetry === true) controls?.retry(frame.params.turnId); return;
    }
  }

  function stop() {
    stopped = true;
    read.abort();
  }

  function report(turnId: string, admission: Report['admission']): CodexTurnSelection {
    stop();
    if (unavailable) return { kind: 'unavailable', reason: unavailable };
    if (terminalTurn !== turnId || receiptTurn !== turnId || turnId !== nativeTurn || !requested) {
      return { kind: 'unavailable', reason: 'ambiguous_turn', admission };
    }
    const reroutes: Reroute[] = [];
    for (const change of changes) {
      if (!change.reroute) return { kind: 'unavailable', reason: 'protected' };
      reroutes.push(change.reroute);
    }
    const context = { threadId, turnId, requested, admission, reroutes };
    if (conflict) return { kind: 'conflict', reason: 'settings_disagree', ...context };
    if (!observation) return { kind: 'unavailable', reason: 'missing_settings', ...context };
    return { kind: 'reported', ...context, ...observation };
  }

  return {
    start(id: CodexJsonRpcId, params: CodexJsonObject, ambiguous = false) {
      if (stopped || requestId !== undefined || params.threadId !== threadId || ambiguous) return fail('ambiguous_turn');
      requestId = id;
      requested = requestedPair(params);
      if (!requested || !isCodexSelectionText(threadId)) fail('protected');
    },
    observeRead(thread: CodexJsonObject) {
      if (!read.signal.aborted && receiptTurn) metadata(thread, 'active_thread_read');
    },
    // Steering cannot supply a new model or effort. Use only this turn's correlated observations.
    allowsSteer(turnId: unknown) {
      return !!receiptTurn && !stopped && !inactive && !terminalTurn && !unavailable && !conflict && changes.length === 0
        && nativeTurn === turnId && !!requested && !!observation && observation.observed.modelProvider === 'openai'
        && observation.observed.model === requested.model && observation.observed.reasoningEffort === requested.reasoningEffort;
    },
    cancelRead(interrupt?: CodexJsonObject) {
      read.abort();
      if (!terminalTurn && receiptTurn && interrupt?.threadId === threadId && interrupt.turnId === receiptTurn) {
        controls?.cancel();
      }
    },
    receive,
    report(turnId: string, admission: Report['admission']) {
      const result = report(turnId, admission);
      controls?.publish(result, requestId, receiptTurn === turnId && terminalTurn === turnId ? { turnId, threadId } : undefined);
      return result;
    },
    stop,
  };
}
