// ------------------------------------------------------------------------------------------------
//                loginReports.ts - The late reports of a Codex login's two public writes, its start and its cancel - Dependencies: diagnostics
// ------------------------------------------------------------------------------------------------

import { codexFailureWithoutExit, type CodexProcessFailureObserver } from '../diagnostics.js';
import type { CodexLoginAttempt, CodexLoginResult } from './loginAttempt.js';

/**
 * A login's start, whose caller is its reader and whose receipt is the attempt's end, and its cancel, whose callers wait
 * on that same end, are separate public writes, each decided by its own callers' departure. Each distinct native
 * settlement is reported once, for the write it settles: the login's end, and the cancel's answer. An end known solely
 * from the cancel's answer is that one settlement.
 */
export function createCodexLoginReports(attempt: () => CodexLoginAttempt, onFailure: CodexProcessFailureObserver | undefined) {
  /** The connection's report of the cancel's settlement, left to the attempt's end. */
  let cancelSettled: (() => void) | undefined;
  /** The cancel's settlement was reported, by the connection or here. */
  let cancelReported = false;
  /** The reader's report of an unsettled end is the cancel's settlement, still to come. */
  let awaitingCancel = false;
  let endReported = false;
  const reportCancel = () => {
    if (cancelReported || !cancelSettled) return;
    cancelReported = true;
    cancelSettled();
  };
  return Object.freeze({
    cancelReported: () => { cancelReported = true; },
    cancelSettled: (report: () => void) => {
      cancelSettled = report;
      if (awaitingCancel) reportCancel();
    },
    /** The attempt's end is the cancel callers' receipt: one report if every one of them had left on its own. */
    cancelReceipt: () => {
      if (attempt().cancelWaiters.departedOnItsOwn()) reportCancel();
    },
    /** The reader left on its own without the attempt's end: one report of it. */
    end: (result: CodexLoginResult) => {
      if (endReported) return;
      endReported = true;
      if (result.kind === 'unsettled') {
        // An end Codex's answer left unsettled reports that answer, once it is known.
        awaitingCancel = true;
        reportCancel();
        return;
      }
      const { ending, endEvent } = attempt();
      if (result.kind === 'canceled' && !endEvent && cancelReported) return;
      const status = result.kind === 'canceled' ? ending ?? 'canceled' : result.kind;
      onFailure?.({
        ...codexFailureWithoutExit(`codex_login_${status}_after_wait`),
        operation: ending ? 'account/login/cancel' : 'account/login/start',
      });
    },
  });
}
