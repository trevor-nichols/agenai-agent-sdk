// ------------------------------------------------------------------------------------------------
//                settingsRestore.ts - Codex's own settings back on its thread through thread/settings/update - Dependencies: client, deadline, nativeSettings
// ------------------------------------------------------------------------------------------------

import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';

import { CodexAppServerRequestError } from '../client.js';
import { CODEX_CALL_REFUSED_AFTER_WAIT, CODEX_CALL_UNANSWERED_AT_EXIT } from '../client/contracts.js';
import { type CodexCallWaiters } from '../client/joinedCall.js';
import { codexMethodUnoffered } from '../client/unoffered.js';
import { createCodexRuntimeEvent } from '../mapperEvent.js';
import type { CodexRuntimeMappingContext } from '../mapperTypes.js';
import type { CodexNativeSessionResources } from '../turn/contracts.js';
import { codexUntilAborted } from '../turn/teardown.js';
import type { CodexSettingsOutcome, CodexSettingsProposal } from './nativeSettings.js';

const UPDATE_METHOD = 'thread/settings/update';

export type CodexRestoreOutcome = CodexSettingsOutcome | 'unoffered';
/** `closing`: the close began before the plan's closing update was written, so the close's own restore returns the mode. */
export type CodexPlanReturnOutcome = CodexRestoreOutcome | 'closing';

/** A refusal is Codex's answer; a request the transport never took was never written, and one it took may be on the thread. */
const failure = (error: unknown, admitted: boolean): CodexRestoreOutcome => codexMethodUnoffered(error, UPDATE_METHOD) ? 'unoffered'
  : error instanceof CodexAppServerRequestError ? 'refused' : admitted ? 'lost' : 'unsent';

/** Codex answers once it queued the change, so every value to restore travels in this one request. */
async function updateThreadSettings(resources: CodexNativeSessionResources, proposal: CodexSettingsProposal, signal: AbortSignal, waiters: CodexCallWaiters<'turn'>): Promise<CodexRestoreOutcome> {
  if (Object.keys(proposal.params).length === 0) {
    proposal.settle('accepted');
    return 'accepted';
  }
  let admitted = false;
  let outcome: CodexRestoreOutcome;
  try {
    await resources.client.updateThreadSettings({ threadId: resources.threadId, ...proposal.params }, { signal, waiters, onAdmitted: () => { admitted = true; } });
    outcome = 'accepted';
  } catch (error) {
    outcome = failure(error, admitted);
  }
  proposal.settle(outcome === 'unoffered' ? 'refused' : outcome);
  return outcome;
}

/**
 * The plan return's wait: its own timeout while the session is open. Once a close began, the close's deadline instead,
 * so Codex's answer within it still settles what the update wrote, and the close's restore reads it.
 */
async function withPlanReturnWait<T>(resources: CodexNativeSessionResources, timeoutMs: number, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const wait = new AbortController();
  const timer = setTimeout(() => {
    const deadline = resources.observations.owner.deadline();
    if (deadline === undefined) wait.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    else if (deadline.aborted) wait.abort(deadline.reason);
    else deadline.addEventListener('abort', () => wait.abort(deadline.reason), { once: true });
  }, timeoutMs);
  try {
    return await operation(wait.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * At the end of a plan turn Codex acknowledged, Codex's thread returns to the mode found before the plan.
 * When it cannot, the plan stays on the thread until the next default turn's `turn/start` sends that mode.
 */
export async function returnCodexThreadFromPlan(resources: CodexNativeSessionResources, timeoutMs: number, waiters: CodexCallWaiters<'turn'>): Promise<CodexPlanReturnOutcome> {
  const settings = resources.observations.settings;
  const outcome = await withPlanReturnWait(resources, timeoutMs, async (signal) => {
    const proposal = await settings.planReturn(signal);
    return waiters.observe(updateThreadSettings(resources, proposal, signal, waiters), signal, 'lost');
  });
  const returned = outcome === 'accepted' && !settings.collaboration.keepsPlan();
  // Once a close began, a mode this update did not return is the close's to return, and to report if it cannot.
  if (!returned && (resources.client.closeBegun() || resources.observations.owner.state() !== 'open')) return 'closing';
  return outcome === 'accepted' && !returned ? 'refused' : outcome;
}

/** What a plan turn's end says, right before its terminal event, when the thread stays in plan mode. */
export function codexPlanReturnWarnings(context: CodexRuntimeMappingContext, outcome: CodexPlanReturnOutcome): readonly AgentProviderEventOutput[] {
  if (outcome === 'accepted' || outcome === 'closing') return [];
  return [createCodexRuntimeEvent(context, UPDATE_METHOD, {}, {
    type: 'runtime.warning',
    payload: {
      code: outcome === 'lost' ? 'codex_plan_mode_restore_unconfirmed' : 'codex_plan_mode_not_restored',
      message: outcome === 'unoffered'
        ? 'The running Codex does not offer thread/settings/update, so the thread stays in plan mode until the next default turn returns it to the mode found before the plan.'
        : 'Codex did not confirm returning the thread to the mode found before the plan, so the next default turn sends that mode again.',
      context: { operation: UPDATE_METHOD, component: 'codex_app_server' },
    },
  })];
}

/** Whether a close's restore returned the settings, asked once the client's seal has drained Codex's accepted output. */
export type CodexRestoreState = 'restored' | 'not_restored' | 'unconfirmed';

export interface CodexRestoreReceipt {
  readonly state: () => CodexRestoreState;
  readonly settled: Promise<CodexRestoreState>;
  /** The close reports Codex's later answer itself, so the call's own late report would repeat it; an exit still reports. */
  readonly reportedByClose?: () => void;
  /** Codex's later answer found no caller of any close or of the instance's disposal waiting, so the close reports it. */
  readonly unreceived?: () => boolean;
}

/**
 * The close's return of every setting that moved from the value the thread had when the session first had it, in one
 * request, within the close's deadline `signal`. A write still awaiting Codex's answer settles from that answer first.
 * The deadline ends the close's wait and never the receipt: Codex's answer, however late, settles the restore, and a
 * receipt the paused reader left in Codex's accepted output is that answer.
 */
export async function restoreCodexSessionSettings(resources: CodexNativeSessionResources, signal: AbortSignal): Promise<CodexRestoreReceipt> {
  const settings = resources.observations.settings;
  let restoration: Awaited<ReturnType<typeof settings.restoration>>;
  try {
    restoration = await settings.restoration(signal);
  } catch {
    return { state: () => 'not_restored', settled: Promise.resolve('not_restored') };
  }
  let answer: CodexSettingsOutcome | undefined;
  const landed = Promise.withResolvers<CodexRestoreState>();
  const back = () => answer === 'accepted' && restoration.unrestorable.length === 0 && !settings.collaboration.keepsPlan();
  const state = (): CodexRestoreState => answer === undefined || answer === 'lost'
    ? 'unconfirmed' : back() ? 'restored' : 'not_restored';
  const settle = (outcome: CodexSettingsOutcome) => {
    if (answer !== undefined) return;
    answer = outcome;
    restoration.settle(outcome);
    landed.resolve(state());
  };
  let reportedByClose = false;
  let unreceived = false;
  if (Object.keys(restoration.params).length === 0) settle('accepted');
  else {
    let admitted = false;
    let deferred = false;
    // The close's deadline ends its wait, never the write: Codex's answer, however late, settles what it wrote. Its
    // owners are every close's callers and the disposal's: the connection reports only when none of them waits. A
    // refusal is then the close's to report, as the setting it could not return, within its deadline or after it.
    const written = resources.client.updateThreadSettings({ threadId: resources.threadId, ...restoration.params }, {
      signal, waiters: resources.observations.owner.waiters, beforeSeal: true, keepOnceSent: true, onAdmitted: () => { admitted = true; },
      onSettledAfterWait: (outcome) => {
        if (outcome === CODEX_CALL_UNANSWERED_AT_EXIT || !reportedByClose && outcome !== CODEX_CALL_REFUSED_AFTER_WAIT) return false;
        unreceived = true;
        return true;
      },
      onReceiptDeferred: () => { deferred = true; },
      onDeferredReceipt: () => settle('accepted'),
      onDeferredRefusal: () => settle('refused'),
      onDeferredLoss: () => settle('lost'),
    }).then(() => { if (!deferred) settle('accepted'); }, (error: unknown) => {
      const outcome = failure(error, admitted);
      settle(outcome === 'unoffered' ? 'refused' : outcome);
    });
    await codexUntilAborted(written, signal).catch(() => undefined);
  }
  return {
    state,
    settled: landed.promise,
    reportedByClose: () => { reportedByClose = true; },
    unreceived: () => unreceived,
  };
}
