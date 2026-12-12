// ------------------------------------------------------------------------------------------------
//                sessionClose.ts - What a Codex session's close does within its one deadline, and what it reports - Dependencies: provider-kit, nativeSettings, sessionOwner, turns
// ------------------------------------------------------------------------------------------------

import { ProviderTurnNotStartedError, type SessionMaterializationLifecycle } from '@agen-ai/provider-kit';
import { createCodexCallWaiters } from '../client/joinedCall.js';
import { CodexAppServerProcessTransportError } from '../processTransport/contracts.js';
import { CODEX_INTERRUPT_RETRY_MS, codexPause, codexUntilAborted } from '../turn/teardown.js';
import type { CodexSessionMaterialization } from '../turn/contracts.js';
import type { CodexSessionNativeSettings } from './nativeSettings.js';
import type { CodexSessionOwner } from './sessionOwner.js';
import type { CodexRestoreReceipt } from './settingsRestore.js';

/** A new process opening the thread, after a sandbox selection or a discarded process, for a turn or an operation. */
export interface CodexReplacement {
  /** Settles once the replacement reached the thread, or could not, within its opening's own limits. */
  readonly reached: Promise<CodexSessionMaterialization>;
  readonly cancel: () => void;
  /** The close takes the opening over: from here only the close ends it, never the caller that asked for it. */
  readonly adopt: () => void;
}

/**
 * Opens the thread in a new process, after stopping `idle`, once an earlier replacement a stop ended has settled. The
 * opening has a signal of its own, which the caller and a stop end until a close with settings to restore takes it over.
 */
export function startCodexReplacement(lifecycle: SessionMaterializationLifecycle<CodexSessionMaterialization>, conversationId: string,
  idle: CodexSessionMaterialization | null, callerSignal: AbortSignal | undefined, earlier: CodexReplacement | null): CodexReplacement {
  const opening = new AbortController();
  let adopted = false;
  const follow = () => { if (!adopted) opening.abort(callerSignal!.reason); };
  if (callerSignal?.aborted) follow();
  else callerSignal?.addEventListener('abort', follow, { once: true });
  const reached = (async () => {
    await earlier?.reached.catch(() => undefined);
    if (idle) await lifecycle.stopIfCurrent(idle);
    return lifecycle.ensureStarted(conversationId, opening.signal);
  })();
  void reached.finally(() => callerSignal?.removeEventListener('abort', follow)).catch(() => undefined);
  return { reached, cancel: () => opening.abort(new ProviderTurnNotStartedError('canceled')), adopt: () => { adopted = true; } };
}

/** Codex's process ended under a read or write, which another process can repeat; a refusal is Codex's own answer. */
function processEnded(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if (current instanceof CodexAppServerProcessTransportError) return true;
  }
  return false;
}

/** What Codex's answer to the work's request says of a native turn for it. */
export type CodexWorkReceipt = 'accepted' | 'refused' | 'unknown' | 'unsent';

/**
 * An operation running a native turn on the session's process, a compaction: the session's from its admission until
 * Codex ends that turn. Codex's own `turn/started` names the turn as it arrives, so nothing here waits for the
 * application to take the operation's output, and an operation that failed in the application still holds the session.
 */
export function createCodexSessionWork() {
  let admitted = false;
  let client: CodexSessionMaterialization['client'] | null = null;
  let watch: { readonly cancel: () => void } | null = null;
  /** The native turn once known: its id, or null when none runs for the work. */
  let known: string | null | undefined;
  const named = Promise.withResolvers<string | null>();
  const name = (turnId: string | null) => {
    known ??= turnId;
    named.resolve(turnId);
  };
  return Object.freeze({
    /** The request passed the gate to `on`'s process: Codex's next `turn/started` on `threadId` is the work's. */
    admit(on: CodexSessionMaterialization['client'], threadId: string) {
      admitted = true;
      client = on;
      const started = on.watchTurnStart(threadId);
      watch = started;
      void started.turn.then(name);
    },
    /** Refused or never sent, the request started no native turn. */
    receipt(outcome: CodexWorkReceipt) {
      if (outcome !== 'refused' && outcome !== 'unsent') return;
      watch?.cancel();
      name(null);
    },
    admitted: () => admitted,
    /** Whether no native turn of the work runs now, as far as Codex's notifications so far say. */
    idle: () => !admitted || known === null || (known !== undefined && client!.nativeTurnEnded(known)),
    /** The native turn Codex started for it, or null once none can: refused, never sent, or its process ended. */
    named: () => named.promise,
    /** Settles once no native turn of the work runs: never admitted, none started, or Codex ended it or its process. */
    async ended(): Promise<void> {
      if (!admitted) return;
      const turnId = await named.promise;
      if (turnId !== null) await client!.nativeTurnEnd(turnId);
    },
  });
}

export type CodexSessionWork = ReturnType<typeof createCodexSessionWork>;

/** A compaction's native turn gets the close's interrupt and its end, as a turn does; whether none still runs. */
async function endWork(state: CodexSessionMaterialization, work: CodexSessionWork | null, signal: AbortSignal): Promise<boolean> {
  if (!work?.admitted()) return true;
  try {
    const turnId = await codexUntilAborted(work.named(), signal);
    if (turnId === null || state.client.nativeTurnEnded(turnId)) return true;
    // Codex's `turn/completed` ends the compaction whether or not its answer to the interrupt ever comes.
    const ending = state.client.nativeTurnEnd(turnId, signal);
    ending.catch(() => undefined);
    const ended = ending.then(() => true, () => false);
    // A refused interrupt is retried, never taken as settlement, until the compaction or its process ends.
    const waiters = createCodexCallWaiters('interrupt'); // Only the provider can interrupt this compaction.
    for (;;) {
      const interrupt = state.client.interruptTurn({ threadId: state.threadId, turnId, signal, waiters, beforeSeal: true, keepOnceSent: true });
      const sent = await Promise.race([ended, interrupt.then(() => 'sent' as const, () => 'refused' as const)]);
      if (sent !== 'refused') return sent === 'sent' ? await ending.then(() => true) : sent;
      if (await Promise.race([ended, codexPause(CODEX_INTERRUPT_RETRY_MS).then(() => null)]) !== null) return ended;
    }
  } catch {
    return false;
  }
}

/**
 * The close's settings work, all within `deadline`: no waiting selection rides on any later request; an opening in
 * flight is taken over when a restore may be due (its resume then carries no setting) and stopped otherwise; the
 * process's seal admits only the close's own requests; a running turn or compaction ends before the restore. A process
 * that ends under any of the close's reads or writes, the opening it took over included, is replaced by `reopen` while
 * a restore is due and the deadline remains: the close gives up only at the deadline, or on Codex's own refusal. What
 * could not be returned, and a selection no request carried, are reported once.
 */
export function settleCodexSessionClose(input: Readonly<{
  current: CodexSessionMaterialization | null;
  replacement: CodexReplacement | null;
  work: CodexSessionWork | null;
  settings: CodexSessionNativeSettings;
  owner: CodexSessionOwner;
  deadline: AbortSignal;
  /** Opens the thread again in a new process, the close's own, after stopping whichever ended. */
  reopen: (deadline: AbortSignal) => Promise<CodexSessionMaterialization>;
}>): Promise<void> {
  const { settings, owner, replacement, deadline } = input;
  settings.abandonSelections();
  const restorable = settings.restoreDue();
  if (replacement && !restorable) replacement.cancel();
  if (replacement && restorable) {
    owner.adoptOpening();
    replacement.adopt();
  }
  const initialRestore = () => settings.moved() ? 'not_restored' as const : 'restored' as const;
  let restored: CodexRestoreReceipt = { state: initialRestore, get settled() { return Promise.resolve(initialRestore()); } };
  let work = input.work;
  const restoreThrough = async (state: CodexSessionMaterialization) => {
    await state.client.sealForClose(async () => {
      if (settings.restoreDue() && !(await state.turns.endRunningTurn(deadline) && await endWork(state, work, deadline))) return;
      restored = await state.turns.restoreSettings(deadline);
    });
    // The work's native turn ran on that process alone.
    work = null;
  };
  const due = () => settings.restoreDue() && !deadline.aborted;
  /** A new process on the thread while a restore is due and time remains; null once Codex refused or the deadline passed. */
  const reach = async (): Promise<CodexSessionMaterialization | null> => {
    owner.adoptOpening();
    while (due()) {
      try {
        return await codexUntilAborted(input.reopen(deadline), deadline);
      } catch (error) {
        if (!processEnded(error)) return null;
      }
    }
    return null;
  };
  const opened = async (): Promise<CodexSessionMaterialization | null> => {
    // A process a failed turn discarded before the close leaves none: the close reaches Codex through one of its own.
    if (!replacement) return input.current ?? (restorable ? reach() : null);
    if (!restorable) return null;
    try {
      return await codexUntilAborted(replacement.reached, deadline);
    } catch (error) {
      if (deadline.aborted) replacement.cancel();
      return processEnded(error) ? reach() : null;
    }
  };
  return (async () => {
    for (let state = await opened(); state; state = await reach()) {
      await restoreThrough(state);
      // A process that failed, whoever began its stop, or one the disposal began stopping under the close, leaves a
      // restore due to another: the reopen waits for its observed exit, and only while time remains.
      if (!(state.client.processEnded() || state.client.stopBegun()) || !due()) break;
    }
    const restore = restored.state();
    if (restore === 'not_restored') owner.report('codex_settings_not_restored');
    if (restore === 'unconfirmed') {
      // Codex's answer, still owed at the deadline, settles the restore whenever it arrives, and reports again then,
      // unless a later close's caller or the disposal's still waits and receives it.
      owner.report('codex_settings_restore_unconfirmed');
      restored.reportedByClose?.();
      const discharge = owner.owe('codex session close: settings restore receipt');
      void restored.settled.then((result) => {
        if (!restored.unreceived?.()) return;
        if (result === 'restored') owner.report('codex_settings_restored');
        if (result === 'not_restored') owner.report('codex_settings_not_restored');
      }).finally(discharge);
    }
    if (settings.unapplied().length > 0) owner.report('codex_settings_not_applied');
  })();
}
