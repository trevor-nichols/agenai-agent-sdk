// ------------------------------------------------------------------------------------------------
//                selection.ts - Correlate Codex settings with one native turn in wire order
// ------------------------------------------------------------------------------------------------

import { CODEX_SELECTION_REROUTE_LIMIT, isCodexSelectionText, type CodexTurnSelection } from '../../turnSelection.js';
import {
  codexRecord, isCodexAppServerNotification, isCodexAppServerResponse,
  type CodexAppServerInboundMessage, type CodexJsonObject, type CodexJsonRpcId, type CodexJsonValue,
} from '../protocol.js';

type Report = Extract<CodexTurnSelection, { kind: 'reported' }>;
type Reroute = Report['reroutes'][number];
type Unavailable = Extract<CodexTurnSelection, { kind: 'unavailable' }>['reason'];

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
) {
  let requestId: CodexJsonRpcId | undefined;
  let requested: Report['requested'] | undefined;
  let nativeTurn: string | undefined;
  let acknowledged = false;
  let completed = false;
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
    unavailable ??= reason;
    read.abort();
  }

  function observe(settings: CodexJsonObject, source: Report['source'] | 'thread_snapshot') {
    // Once Codex leaves active status, later thread-wide updates cannot be attributed to
    // this turn. Keep the evidence that arrived before the break in continuity.
    if (inactive) return;
    const { model, modelProvider } = settings;
    const effort = source === 'settings_update' ? settings.effort : settings.reasoningEffort;
    if ((model != null && !isCodexSelectionText(model)) || (modelProvider != null && !isCodexSelectionText(modelProvider))
      || (effort != null && !isCodexSelectionText(effort))) return fail('protected');
    // Even a partial update can contradict a usable one. Never combine partials into a report.
    const reasoningEffort = source !== 'thread_snapshot' && model != null && modelProvider != null ? effort ?? null : effort;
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
    if (source === 'thread_snapshot' || model == null || modelProvider == null) return;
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
    if (!isCodexSelectionText(turn.id)) return fail(turn.id == null ? 'ambiguous_turn' : 'protected');
    if (nativeTurn === undefined) {
      nativeTurn = turn.id;
      changes = changes.filter((change) => change.turnId === nativeTurn);
    }
    if (turn.id !== nativeTurn || (params.threadId !== undefined && params.threadId !== threadId)
      || (params.turnId !== undefined && params.turnId !== nativeTurn)) return fail('ambiguous_turn');
    if (kind === 'turn/completed') {
      completed = true;
      read.abort();
    } else if (kind === 'receipt') {
      if (acknowledged) return fail('ambiguous_turn');
      acknowledged = true;
      // Leave the transport callback before another write. A synchronous terminal closes this window.
      if (!completed && !observation) queueMicrotask(() => { void requestMetadata(); });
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
    for (const turn of inProgressCodexTurns(thread)) boundary({ turn }, 'turn/started');
    // Unexpected history cannot prove the selected pair. Live contradictory settings
    // still invalidate an observation just as they would on a thread notification.
    const history = thread.turns !== undefined && (!Array.isArray(thread.turns) || thread.turns.length !== 0);
    observe(thread, history ? 'thread_snapshot' : source);
  }

  function rerouted(params: CodexJsonObject) {
    const { turnId, fromModel, toModel, reason } = params;
    if (!isCodexSelectionText(turnId)) return fail(turnId == null ? 'ambiguous_turn' : 'protected');
    if (nativeTurn !== undefined && nativeTurn !== turnId) return;
    if (changes.length >= CODEX_SELECTION_REROUTE_LIMIT) return fail('limit');
    if (isCodexSelectionText(fromModel) && isCodexSelectionText(toModel) && isCodexSelectionText(reason)) {
      changes.push({ turnId, reroute: { fromModel, toModel, reason } });
    } else {
      // A malformed pre-receipt reroute may still belong to a different turn.
      changes.push({ turnId });
    }
  }

  function receive(frame: CodexAppServerInboundMessage) {
    if (requestId === undefined || stopped || unavailable) return;
    if (isCodexAppServerResponse(frame)) {
      if (frame.id !== requestId || (completed && acknowledged)) return;
      if ('error' in frame) return fail('ambiguous_turn');
      return boundary(codexRecord(frame.result), 'receipt');
    }
    if (completed || !isCodexAppServerNotification(frame)) return;
    if (frame.method === 'thread/started') return metadata(codexRecord(frame.params?.thread), 'thread_snapshot');
    if (frame.params?.threadId !== threadId) return;
    switch (frame.method) {
      case 'turn/started':
      case 'turn/completed': return boundary(frame.params, frame.method);
      case 'thread/status/changed': activeStatus(frame.params.status); return;
      case 'thread/settings/updated': return observe(codexRecord(frame.params.threadSettings), 'settings_update');
      case 'model/rerouted': return rerouted(frame.params);
    }
  }

  function stop() {
    stopped = true;
    read.abort();
  }

  function report(turnId: string, admission: Report['admission']): CodexTurnSelection {
    stop();
    if (unavailable) return { kind: 'unavailable', reason: unavailable };
    if (!completed || !acknowledged || turnId !== nativeTurn || !requested) {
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
      if (!read.signal.aborted && acknowledged) metadata(thread, 'active_thread_read');
    },
    // Steering cannot supply a new model or effort. Use only this turn's correlated observations.
    allowsSteer(turnId: unknown) {
      return acknowledged && !stopped && !inactive && !completed && !unavailable && !conflict && changes.length === 0
        && nativeTurn === turnId && !!requested && !!observation && observation.observed.modelProvider === 'openai'
        && observation.observed.model === requested.model && observation.observed.reasoningEffort === requested.reasoningEffort;
    },
    cancelRead: () => read.abort(),
    receive,
    report,
    stop,
  };
}
