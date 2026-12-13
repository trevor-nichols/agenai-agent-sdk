// ------------------------------------------------------------------------------------------------
//                loginEnding.ts - Whether an ended Codex login stored anything: cancel answer, completion, account
// ------------------------------------------------------------------------------------------------

import type { CodexCallWaiters } from '../client/joinedCall.js';
import { CodexAppServerRequestError, type CodexAppServerClient } from '../client.js';
import { withCodexDeadline } from '../deadline.js';
import { codexRecord } from '../protocol.js';
import { codexSameAccount, type CodexAccountSummary } from './account.js';
import { codexLoginCompletion, type CodexLoginCompletion } from './attempts.js';

/** The native cancel receipt. A closed connection or an unanswered cancel at the close deadline leaves it lost. */
export type CodexCancelAnswer = 'canceled' | 'notFound' | 'refused' | 'unrecognized' | 'lost';

export type CodexLoginEnding =
  | Readonly<{ kind: 'canceled' }>
  | Readonly<{ kind: 'completed'; account: CodexAccountSummary }>
  | Readonly<{ kind: 'unsettled' }>;

export interface CodexLoginEndEvidence {
  readonly answer: CodexCancelAnswer;
  /** The login's `account/login/completed`, if Codex sent it before its process closed. */
  readonly completion: CodexLoginCompletion | null;
  readonly before: CodexAccountSummary;
  /** A fresh `account/read` once the login process has closed. */
  readonly after: CodexAccountSummary;
}

const CANCELED: CodexLoginEnding = Object.freeze({ kind: 'canceled' });
const UNSETTLED: CodexLoginEnding = Object.freeze({ kind: 'unsettled' });

function isChatGpt(account: CodexAccountSummary): boolean {
  return account.kind === 'signed_in' && account.accountType === 'chatgpt';
}

/** Whether the account read after Codex reported a login succeeded confirms it; without `account/read` Codex's word stands. */
export function codexConfirmsLogin(account: CodexAccountSummary): boolean {
  return isChatGpt(account) || account.kind === 'unsupported';
}

/**
 * `completed` when Codex reported success or a ChatGPT account replaced a signed-out home. `canceled` only when Codex
 * answered `canceled` and the account shows the login stored nothing. Everything else is unsettled.
 */
export function reconcileCodexLoginEnd(evidence: CodexLoginEndEvidence): CodexLoginEnding {
  const { answer, completion, before, after } = evidence;
  if (completion?.outcome === 'succeeded') return codexConfirmsLogin(after) ? Object.freeze({ kind: 'completed', account: after }) : UNSETTLED;
  if (after.kind === 'unknown') return UNSETTLED;
  if (before.kind === 'signed_out' && isChatGpt(after)) return Object.freeze({ kind: 'completed', account: after });
  const storedNothing = after.kind === 'signed_out' || (completion?.outcome === 'failed' && codexSameAccount(before, after));
  return answer === 'canceled' && storedNothing ? CANCELED : UNSETTLED;
}

export async function cancelCodexLogin(client: CodexAppServerClient, loginId: string, signal: AbortSignal, waiters: CodexCallWaiters<'login'>,
  onSettledAfterWait: () => void, onSettledDuringWait: (report: () => void) => void): Promise<CodexCancelAnswer> {
  try {
    const status = codexRecord(await client.cancelAccountLogin({ loginId, signal, waiters, keepOnceSent: true, onSettledAfterWait, onSettledDuringWait })).status;
    return status === 'canceled' || status === 'notFound' ? status : 'unrecognized';
  } catch (error) {
    return error instanceof CodexAppServerRequestError ? 'refused' : 'lost';
  }
}

/** The login's completion within `graceMs`, or null once Codex stops answering or its process ends. */
export async function codexLoginCompletionWithin(
  client: CodexAppServerClient,
  loginId: string,
  graceMs: number,
): Promise<CodexLoginCompletion | null> {
  try {
    return await withCodexDeadline(graceMs, async (signal) => {
      while (true) {
        const completion = codexLoginCompletion(await client.readMessage(signal), loginId);
        if (completion) return completion;
      }
    });
  } catch {
    return null;
  }
}

/** Resolves `unanswered` once `signal` has aborted and `graceMs` has passed since. */
export function afterEndGrace(signal: AbortSignal, graceMs: number): Readonly<{ promise: Promise<'unanswered'>; dispose: () => void }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: () => void = () => undefined;
  const promise = new Promise<'unanswered'>((resolve) => {
    onAbort = () => { timer = setTimeout(() => resolve('unanswered'), graceMs); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Object.freeze({
    promise,
    dispose() {
      signal.removeEventListener('abort', onAbort);
      if (timer !== undefined) clearTimeout(timer);
    },
  });
}
