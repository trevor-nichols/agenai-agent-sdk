// ------------------------------------------------------------------------------------------------
//                loginAttempt.ts - One Codex login from its account snapshot to its closed process
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createProviderLifecycleOutput } from '@agen-ai/provider-kit';

import { type CodexCallWaiters } from '../client/joinedCall.js';
import type { CodexAppServerClient } from '../client.js';
import { CodexUnsupportedError } from '../client/unoffered.js';
import { withCodexDeadline } from '../deadline.js';
import { CODEX_ACCOUNT_UNKNOWN, type CodexAccountSummary } from './account.js';
import {
  codexAuthenticationOutput,
  codexLoginCompletion,
  codexLoginError,
  codexLoginStartDetails,
  startCodexLogin,
  waitForCodexLoginCompletion,
  type CodexLoginCompletion,
  type CodexLoginFlow,
  type CodexLoginStart,
} from './attempts.js';
import {
  afterEndGrace,
  cancelCodexLogin,
  codexConfirmsLogin,
  codexLoginCompletionWithin,
  reconcileCodexLoginEnd,
  type CodexCancelAnswer,
  type CodexLoginEnding,
} from './loginEnding.js';

export interface CodexLoginDependencies {
  readonly createLoginClient: (attemptId: string, signal: AbortSignal) => Promise<CodexAppServerClient>;
  readonly closeClient: (client: CodexAppServerClient) => Promise<void>;
  /** A fresh `account/read` of the login's home, from a process of its own and bounded by its own deadline. */
  readonly readAccount: (signal: AbortSignal) => Promise<CodexAccountSummary>;
  /** How long Codex may take to answer a login start, a cancel or a completion once the attempt is ending. */
  readonly cancelGraceMs: number;
  /** How long Codex may take to answer the login start at all. */
  readonly requestTimeoutMs: number;
  readonly now: () => Date;
}

export interface CodexLoginAttempt {
  readonly attemptId: string;
  readonly flow: CodexLoginFlow;
  readonly expiresAt: string;
  /** Aborted once the attempt is asked to end. */
  readonly lifetime: AbortController;
  ending?: 'canceled' | 'expired';
  /** Once entered, start can reach Codex and cancel must await its native outcome. */
  startEntered?: true;
  /** The start's caller, the reader, whose receipt is the attempt's end. */
  readonly waiters: CodexCallWaiters<'login'>;
  /** The cancel's callers: a separate public write, also waiting on the attempt's end. */
  readonly cancelWaiters: CodexCallWaiters<'login'>;
  /** Codex settled the cancel after every cancel caller had left on its own, and the connection reported it. */
  readonly cancelReported: () => void;
  /** Codex settled the cancel with no report owed yet; `report` makes it for whoever the attempt's end finds owed it. */
  readonly cancelSettledDuringWait: (report: () => void) => void;
  /** Codex sent the login's end as its own event, `account/login/completed`, not only through the cancel's answer. */
  endEvent?: true;
  login?: CodexLoginStart;
}

export type CodexLoginResult =
  | Readonly<{ kind: 'completed'; account: CodexAccountSummary }>
  | Readonly<{ kind: 'failed'; error: AgentError }>
  | Readonly<{ kind: 'canceled' }>
  | Readonly<{ kind: 'unsettled'; reconcile: () => Promise<CodexLoginEnding> }>;

export interface CodexLoginRun {
  readonly result: CodexLoginResult;
  /** Set when the login process could not be closed; until a retry closes it, it may still hold the login. */
  readonly retryClose?: () => Promise<void>;
}

type StartAnswer =
  | Readonly<{ kind: 'started'; login: CodexLoginStart }>
  | Readonly<{ kind: 'refused' }>
  | Readonly<{ kind: 'unoffered'; error: AgentError }>
  | Readonly<{ kind: 'unanswered' }>;

const CANCELED: CodexLoginResult = Object.freeze({ kind: 'canceled' });
const failure = (code: string, message: string): CodexLoginResult => Object.freeze({ kind: 'failed', error: codexLoginError(code, message) });
const START_FAILED = failure('codex_login_start_failed', 'Codex could not start its login.');

async function accountOrUnknown(
  read: (signal: AbortSignal) => Promise<CodexAccountSummary>,
  signal: AbortSignal,
): Promise<CodexAccountSummary> {
  try {
    return await read(signal);
  } catch {
    return CODEX_ACCOUNT_UNKNOWN;
  }
}

/**
 * The start request itself is never aborted: Codex's answer carries the login id its own cancel needs. Its wait ends
 * at the request timeout, and closing the process then ends whatever login Codex began.
 */
async function startWithinGrace(client: CodexAppServerClient, attempt: CodexLoginAttempt, graceMs: number, requestTimeoutMs: number): Promise<StartAnswer> {
  const grace = afterEndGrace(attempt.lifetime.signal, graceMs);
  let timer: NodeJS.Timeout | undefined;
  const unanswered = new Promise<StartAnswer>((resolve) => {
    timer = setTimeout(() => {
      client.requestTimedOut();
      resolve({ kind: 'unanswered' });
    }, requestTimeoutMs);
  });
  const answer = startCodexLogin(client, attempt.flow, attempt.waiters).then(
    (result): StartAnswer => {
      try {
        return { kind: 'started', login: codexLoginStartDetails(attempt.flow, result) };
      } catch {
        return { kind: 'refused' };
      }
    },
    (error): StartAnswer => error instanceof CodexUnsupportedError ? { kind: 'unoffered', error: error.agentError } : { kind: 'refused' },
  );
  try {
    return await Promise.race([answer, unanswered, grace.promise.then((): StartAnswer => ({ kind: 'unanswered' }))]);
  } finally {
    clearTimeout(timer);
    grace.dispose();
  }
}

/** Everything Codex does for one attempt; `emit` publishes progress as it happens, whether or not anyone reads it. */
export async function runCodexLogin(
  attempt: CodexLoginAttempt,
  deps: CodexLoginDependencies,
  emit: (output: AgentProviderOutput) => void,
): Promise<CodexLoginRun> {
  const occurredAt = () => deps.now().toISOString();
  const detached = new AbortController().signal;
  const before = await accountOrUnknown(deps.readAccount, attempt.lifetime.signal);
  if (attempt.ending) return { result: CANCELED };
  let client: CodexAppServerClient | undefined;
  let retryClose: (() => Promise<void>) | undefined;
  const close = async (): Promise<void> => {
    const owned = client;
    client = undefined;
    if (!owned) return;
    try {
      await deps.closeClient(owned);
    } catch {
      retryClose = () => deps.closeClient(owned);
    }
  };
  const settle = async (result: CodexLoginResult): Promise<CodexLoginRun> => {
    await close();
    return retryClose === undefined ? { result } : { result, retryClose };
  };

  try {
    client = await deps.createLoginClient(attempt.attemptId, attempt.lifetime.signal);
    emit(createProviderLifecycleOutput({ type: 'process.started', occurredAt: occurredAt(), message: 'Codex login process started.' }));
    await client.initialize(attempt.lifetime.signal);
    emit(createProviderLifecycleOutput({ type: 'process.ready', occurredAt: occurredAt(), message: 'Codex login process is ready.' }));
  } catch {
    return settle(attempt.ending ? CANCELED : START_FAILED);
  }
  if (attempt.ending) return settle(CANCELED);
  attempt.startEntered = true;
  const started = await startWithinGrace(client, attempt, deps.cancelGraceMs, deps.requestTimeoutMs);
  // No URL reached the user, and closing the process ends whatever login Codex began.
  if (started.kind === 'unoffered') return settle(attempt.ending ? CANCELED : { kind: 'failed', error: started.error });
  if (started.kind !== 'started') return settle(attempt.ending ? CANCELED : START_FAILED);
  const login = started.login;
  let awaiting: AgentProviderOutput;
  try {
    awaiting = codexAuthenticationOutput({
      attemptId: attempt.attemptId, status: 'awaiting_user', occurredAt: occurredAt(), flow: attempt.flow,
      providerLoginId: login.loginId, login, expiresAt: attempt.expiresAt,
    });
  } catch {
    return settle(attempt.ending ? CANCELED : START_FAILED);
  }
  attempt.login = login;

  if (!attempt.ending) {
    emit(awaiting);
    let completion: CodexLoginCompletion | undefined;
    try {
      completion = await waitForCodexLoginCompletion({ client, loginId: login.loginId, signal: attempt.lifetime.signal });
    } catch {
      if (!attempt.ending) return settle(failure('codex_login_interrupted', 'Codex stopped before the login finished.'));
    }
    if (completion) {
      attempt.endEvent = true;
      if (completion.outcome !== 'succeeded') {
        return settle(failure('codex_chatgpt_login_failed', 'Codex reported that the ChatGPT login failed.'));
      }
      await close();
      const account = await accountOrUnknown(deps.readAccount, detached);
      if (account.kind === 'unknown') return settle(failure('codex_login_not_stored', 'Codex did not report the new login.'));
      if (!codexConfirmsLogin(account)) return settle(failure('codex_login_not_stored', 'Codex did not store the new login.'));
      return settle({ kind: 'completed', account });
    }
  }

  // Expiry, disposal and the start signal can initiate cancel without a public cancel caller.
  const waiters = attempt.cancelWaiters;
  let latest: CodexCancelAnswer = 'lost';
  const loginClient = client;
  await withCodexDeadline(deps.cancelGraceMs, async (signal) => {
    const cancel = cancelCodexLogin(loginClient, login.loginId, signal, waiters, attempt.cancelReported, attempt.cancelSettledDuringWait);
    const observed = cancel.then((answer) => { latest = answer; });
    // The deadline advances the login to its completion wait. A sent cancel can still answer through close.
    await waiters.observe(observed, signal, undefined);
  });
  let completion = await codexLoginCompletionWithin(client, login.loginId, deps.cancelGraceMs);
  await close();
  // Closing can collect the login's completion on either side of the cancel receipt.
  while (!completion) {
    const message = loginClient.takePendingMessage();
    if (!message) break;
    completion = codexLoginCompletion(message, login.loginId);
  }
  if (completion) attempt.endEvent = true;
  const answer = latest;
  const reconcile = async (): Promise<CodexLoginEnding> =>
    reconcileCodexLoginEnd({ answer, completion, before, after: await accountOrUnknown(deps.readAccount, detached) });
  const ending = await reconcile();
  return settle(ending.kind === 'unsettled' ? { kind: 'unsettled', reconcile } : ending);
}
