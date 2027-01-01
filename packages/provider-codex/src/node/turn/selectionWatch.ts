// ------------------------------------------------------------------------------------------------
//                selectionWatch.ts - One native selection observer per opted-in session connection
// ------------------------------------------------------------------------------------------------

import { isCodexSelectionText } from '../../turnSelection.js';
import { reportsNonLocalExecutor } from '../controls/opening.js';
import type { CodexOpeningApproval } from '../controls/runtime.js';
import { codexMessageKindDeclared } from '../nativeTolerance.js';
import {
  codexRecord, isCodexAppServerNotification, isCodexAppServerResponse, type CodexAppServerInboundMessage,
  type CodexAppServerOutboundMessage, type CodexJsonObject, type CodexJsonRpcId, type CodexJsonValue,
} from '../protocol.js';
import { codexActivityTurn, inProgressCodexTurns, type createCodexTurnSelection } from './selection.js';

type Selection = ReturnType<typeof createCodexTurnSelection>;
export type CodexSelectionWatch = ReturnType<typeof createCodexSelectionWatch>;

const MAX_TRACKED = 64;

// Keep only the fact of prior activity. A native turn reference can be
// unpublishable, and hooks and goals can carry evidence without a turn ID.
function reportsPriorTurn(method: string, params: CodexJsonObject): boolean {
  if (params.turnId != null || codexActivityTurn(method, params) !== undefined) return true;
  switch (method) {
    case 'hook/started':
    case 'hook/completed': return codexRecord(params.run).scope === 'turn';
    case 'thread/goal/updated': {
      // An idle goal can have both a budget and elapsed time before its first turn.
      const { tokensUsed } = codexRecord(params.goal);
      return typeof tokensUsed === 'number' && tokensUsed > 0;
    }
    case 'thread/reverted': return true;
    default: return false;
  }
}

interface ThreadState {
  readonly id: string;
  readonly open: Map<string, 'active' | 'awaiting-terminal'>;
  unnamed: boolean;
  hadActivity: boolean;
  scopeChanged: boolean;
  earlyApproval?: Partial<CodexOpeningApproval>;
}

interface PendingObservation {
  readonly id: CodexJsonRpcId;
  readonly source: 'opening' | 'turn' | { readonly signal: AbortSignal; readonly collector: Selection | undefined };
  readonly newer: Set<ThreadState>;
  readonly completed: { thread: ThreadState; turnId: string }[];
}

interface ThreadGuard {
  readonly matchesScope: (settings: CodexJsonObject) => boolean;
  /** Check resolved settings even when their notification beats the thread/start reply. */
  readonly matchesSettings?: (settings: CodexJsonObject) => boolean;
  readonly observeOpeningApproval?: (
    early: Partial<CodexOpeningApproval>, data: CodexJsonObject, source: 'settings' | 'reply',
  ) => boolean;
  readonly matchesThread?: (thread: CodexJsonObject) => boolean;
  readonly invalidate: () => void;
  readonly observe: (settings: CodexJsonObject) => void;
  readonly busy: () => void;
}

interface Restore {
  readonly id: CodexJsonRpcId;
  readonly thread: string;
  readonly mode: CodexJsonValue | undefined;
  readonly model: CodexJsonValue | undefined;
  readonly effort: CodexJsonValue | undefined;
}

/** An acknowledged settings write is only queued. Require the whole restored selection before clearing it. */
function confirmed(restore: Restore, update: CodexJsonObject) {
  const mode = codexRecord(update.collaborationMode);
  const nested = codexRecord(mode.settings);
  return typeof restore.mode === 'string' && mode.mode === restore.mode
    && typeof restore.model === 'string' && update.model === restore.model && nested.model === restore.model
    && update.effort === restore.effort && nested.reasoning_effort === restore.effort;
}

export function createCodexSelectionWatch() {
  let current: Selection | undefined;
  const restores: Restore[] = [];
  let restoreOverflow = false;
  let ambiguousBoundary = false;
  let guard: ThreadGuard | undefined;
  let requested: PendingObservation | undefined;
  let compactionFrames: WeakSet<CodexAppServerInboundMessage> | undefined;
  let bound: ThreadState | undefined;
  const pending = new Map<string, ThreadState>();
  let openCount = 0;

  // Opening, turn admission and the optional active read are sequential. Track the
  // response independently of whether the turn still qualifies for a selection report.
  function begin(id: CodexJsonRpcId, source: PendingObservation['source']) {
    const request: PendingObservation = { id, source, newer: new Set(), completed: [] };
    requested = request;
    return request;
  }

  // Resume names the thread on the request. Start and fork can report several threads before
  // replying. Keep only bounded IDs and facts until the response identifies the one we own.
  function state(id: CodexJsonValue | undefined): ThreadState | undefined {
    if (bound) return id === bound.id ? bound : undefined;
    if (!isCodexSelectionText(id)) return undefined;
    const prior = pending.get(id);
    if (prior) return prior;
    if (pending.size >= MAX_TRACKED) {
      ambiguousBoundary = true;
      return undefined;
    }
    const next: ThreadState = { id, open: new Map(), unnamed: false, hadActivity: false, scopeChanged: false };
    pending.set(id, next);
    return next;
  }

  function markPriorActivity(id: CodexJsonValue | undefined) {
    const owner = state(id);
    if (owner) owner.hadActivity = true;
  }

  function bind(id: CodexJsonValue | undefined, opening?: CodexJsonObject) {
    if (bound) return;
    bound = state(id);
    pending.clear();
    openCount = bound?.open.size ?? 0;
    if (!bound) return;
    // Install the reply's defaults before any subsequent frame, including the next line in this chunk.
    if (opening && guard?.observeOpeningApproval?.(bound.earlyApproval ?? {}, opening, 'reply') === false) {
      bound.scopeChanged = true;
    }
    delete bound.earlyApproval;
    if (bound.scopeChanged) guard?.invalidate();
  }

  function invalidateScope(thread: ThreadState) {
    thread.scopeChanged = true;
    if (thread === bound) guard?.invalidate();
  }

  function observe(thread: ThreadState, settings: CodexJsonObject, source: 'thread' | 'settings' = 'thread') {
    if (!guard) return true;
    const sameThread = source !== 'thread' || guard.matchesThread?.(settings) !== false;
    if (!sameThread || !guard.matchesScope(settings) || (source === 'settings' && guard.matchesSettings?.(settings) === false)
      || (source === 'settings' && !bound && guard.observeOpeningApproval?.(thread.earlyApproval ??= {}, settings, 'settings') === false)) {
      invalidateScope(thread);
    }
    if (thread === bound) guard.observe(settings);
    return sameThread;
  }

  function busy(thread: ThreadState) {
    requested?.newer.add(thread);
    if (thread === bound) guard?.busy();
  }

  function boundary(
    thread: ThreadState, method: string, turnId: CodexJsonValue | undefined, awaitingTerminal = false,
  ) {
    if (!isCodexSelectionText(turnId)) {
      ambiguousBoundary = true;
      return;
    }
    if (method === 'turn/completed') {
      if (thread.open.delete(turnId)) openCount--;
      if (requested) {
        if (requested.completed.length >= MAX_TRACKED) ambiguousBoundary = true;
        else requested.completed.push({ thread, turnId });
      }
    } else if (!thread.open.has(turnId)) {
      busy(thread);
      if (openCount >= MAX_TRACKED) ambiguousBoundary = true;
      else {
        // A superseded snapshot or receipt can disclose an outstanding ID but cannot
        // assign it to a newer interval. An existing live start keeps its state.
        thread.open.set(turnId, awaitingTerminal ? 'awaiting-terminal' : 'active');
        openCount++;
      }
    }
  }

  // A status cannot settle a named turn, and a terminal cannot settle unnamed activity.
  function status(thread: ThreadState, value: CodexJsonValue | undefined, superseded = false) {
    const { type } = codexRecord(value);
    // A newer idle notification can end activity without restoring freshness.
    if (type === 'active') thread.hadActivity = true;
    if (superseded) return;
    if (type !== 'idle') busy(thread);
    if (type === 'active') {
      // IDs from an earlier interval still need their terminals. They cannot identify
      // activity that began after an intervening idle or unavailable status.
      if (![...thread.open.values()].includes('active')) thread.unnamed = true;
    } else {
      for (const id of thread.open.keys()) thread.open.set(id, 'awaiting-terminal');
      if (type === 'idle') {
        requested?.newer.add(thread);
        thread.unnamed = false;
      }
    }
  }

  function observeStart(thread: ThreadState, id: CodexJsonValue | undefined, request?: PendingObservation) {
    if (request?.completed.some((entry) => entry.thread === thread && entry.turnId === id)) return false;
    boundary(thread, 'turn/started', id, request?.newer.has(thread));
    return true;
  }

  // A live reply describes a snapshot taken sometime after the request was issued.
  // Merge it without undoing newer status notifications or reopening a completed ID.
  function snapshot(metadata: CodexJsonObject, request?: PendingObservation) {
    const thread = state(metadata.id);
    if (!thread) return;
    const sameThread = observe(thread, metadata);
    const superseded = request?.newer.has(thread) === true;
    let alreadyEnded = false;
    for (const turn of inProgressCodexTurns(metadata)) {
      thread.hadActivity = true;
      if (!observeStart(thread, codexRecord(turn).id, request)) alreadyEnded = true;
    }
    status(thread, metadata.status, superseded || (alreadyEnded && codexRecord(metadata.status).type === 'active'));
    return sameThread;
  }

  function observeThread(frame: CodexAppServerInboundMessage) {
    if (isCodexAppServerResponse(frame)) {
      const request = requested?.id === frame.id ? requested : undefined;
      if (request) requested = undefined;
      if (!('result' in frame)) return;
      const result = codexRecord(frame.result);
      if (request?.source === 'turn') {
        const id = codexRecord(result.turn).id;
        if (!bound || (result.threadId !== undefined && result.threadId !== bound.id)
          || (result.turnId !== undefined && result.turnId !== id)) ambiguousBoundary = true;
        else observeStart(bound, id, request);
      }
      const thread = codexRecord(result.thread);
      if (request && request.source !== 'turn' && (request.source === 'opening' || !request.source.signal.aborted)) {
        if (request.source === 'opening') bind(thread.id, result);
        // A snapshot contradicting the bound root cannot confirm this turn's settings.
        const sameThread = snapshot(thread, request);
        if (sameThread && request.source !== 'opening' && request.source.collector === current) current?.observeRead(thread);
      } else if (bound && thread.id === bound.id) {
        // Never infer settlement from history or from a late, canceled selection probe.
        observe(bound, thread);
      }
      return;
    }
    if (!frame.params) return;
    const { method, params } = frame;
    // Only a controlled opening requires a fresh thread. Activity alone is
    // enough to refuse it, without inferring an active turn or a terminal.
    if (guard?.matchesThread && !current && codexMessageKindDeclared(frame)) {
      // Legacy v1 approvals identify their thread without a turn ID. Aborting
      // the native request cannot undo the work that triggered it.
      const legacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
      if (legacy || reportsPriorTurn(method, params)) {
        markPriorActivity(legacy ? params.conversationId : params.threadId);
        // A goal names its owner independently. Neither claim can clear the other on a partial or conflicting frame.
        if (method === 'thread/goal/updated') markPriorActivity(codexRecord(params.goal).threadId);
      }
    }
    if (!isCodexAppServerNotification(frame)) return;
    if (method === 'thread/started') return snapshot(codexRecord(params.thread));
    // A connection event identifies an executor attached to the thread. A
    // later idle status cannot reestablish the approved local session.
    if (guard?.matchesThread && (method === 'thread/closed' || method === 'thread/deleted'
      || ((method === 'thread/environment/connected' || method === 'thread/environment/disconnected')
        && reportsNonLocalExecutor(params.environmentId))
      || (method === 'thread/status/changed' && codexRecord(params.status).type === 'notLoaded'))) {
      const owner = state(params.threadId);
      if (owner) invalidateScope(owner);
    }
    if (method !== 'thread/settings/updated' && method !== 'thread/status/changed'
      && method !== 'turn/started' && method !== 'turn/completed') return;
    const thread = state(params.threadId);
    if (!thread) return;
    if (method === 'thread/settings/updated') return observe(thread, codexRecord(params.threadSettings), 'settings');
    if (method === 'thread/status/changed') return status(thread, params.status);
    // Even a terminal observed without its start disproves freshness. Keep the fact, not the ID.
    thread.hadActivity = true;
    const turnId = codexRecord(params.turn).id;
    if (method === 'turn/completed' && params.turnId !== undefined && params.turnId !== turnId) return;
    boundary(thread, method, turnId);
  }

  function unresolved() {
    return ambiguousBoundary || openCount > 0 || bound?.unnamed === true;
  }

  function allowsStart(threadId: unknown) {
    return !!bound && bound.id === threadId && !unresolved();
  }

  function stop() {
    current?.stop();
    current = undefined;
  }

  return {
    beginRead(id: CodexJsonRpcId, signal: AbortSignal) {
      const request = begin(id, { signal, collector: current });
      return () => { if (requested === request) requested = undefined; };
    },
    // Client and transport queues can both contain earlier frames at the write. Mark only
    // those accepted from this point without retaining messages or opening another reader.
    trackCompaction(frames: WeakSet<CodexAppServerInboundMessage> | undefined) { compactionFrames = frames; },
    guardThread(check: ThreadGuard) { guard = check; },
    verifiedThreadId: () => guard ? bound?.id : undefined,
    allowsStart,
    allowsFirstStart: (threadId: unknown) => allowsStart(threadId) && !bound?.hadActivity,
    retire() {
      if (unresolved()) guard?.invalidate();
    },
    start(collector: Selection, id: CodexJsonRpcId, params: CodexJsonObject) {
      stop();
      current = collector;
      bind(params.threadId);
      begin(id, 'turn');
      const restoring = restoreOverflow || restores.some(({ thread }) => thread === params.threadId);
      collector.start(id, params, restoring || unresolved());
    },
    allowsSteer: (turnId: unknown) => !ambiguousBoundary && current?.allowsSteer(turnId) === true,
    end(collector: Selection) {
      if (collector === current) stop();
    },
    stop,
    sent(message: CodexAppServerOutboundMessage) {
      if (!('method' in message)) return;
      if ('id' in message && (message.method === 'thread/start' || message.method === 'thread/resume'
        || message.method === 'thread/fork')) {
        begin(message.id, 'opening');
        if (message.method === 'thread/resume') bind(message.params?.threadId);
      }
      if (message.method === 'turn/interrupt') return current?.cancelRead(message.params);
      if (message.method === 'thread/settings/update' && 'id' in message && typeof message.params?.threadId === 'string') {
        if (restores.length >= MAX_TRACKED) {
          restoreOverflow = true;
          return;
        }
        const { mode, settings } = codexRecord(message.params.collaborationMode);
        const { model, reasoning_effort: effort } = codexRecord(settings);
        restores.push({ thread: message.params.threadId, mode, model, effort, id: message.id });
      }
    },
    received(frame: CodexAppServerInboundMessage) {
      compactionFrames?.add(frame);
      observeThread(frame);
      // A refusal names its own write. A settings update can confirm at most one
      // outstanding write, even when consecutive plan turns requested the same pair.
      if (restores.length) {
        let settled = -1;
        if (isCodexAppServerNotification(frame) && frame.method === 'thread/settings/updated' && frame.params) {
          const { threadId, threadSettings } = frame.params;
          const settings = codexRecord(threadSettings);
          settled = restores.findIndex((restore) => restore.thread === threadId && confirmed(restore, settings));
        } else if (isCodexAppServerResponse(frame) && 'error' in frame) {
          settled = restores.findIndex((restore) => restore.id === frame.id);
        }
        if (settled >= 0) restores.splice(settled, 1);
      }
      current?.receive(frame);
    },
  };
}
