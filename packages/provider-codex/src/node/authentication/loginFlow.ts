// ------------------------------------------------------------------------------------------------
//                loginFlow.ts - Codex's own browser and device-code login through the authentication port
// ------------------------------------------------------------------------------------------------

import type {
  AgentProviderAuthentication,
  AgentProviderAuthenticationCancelInput,
  AgentProviderAuthenticationStartInput,
  AgentProviderOperationResult,
  AgentProviderOutput,
} from '@agen-ai/agent-runtime';

import { createCodexCallWaiters, waitForCodexCaller, type CodexCallWaiters } from '../client/joinedCall.js';
import type { CodexAppServerClient } from '../client.js';
import type { CodexProcessFailureObserver } from '../diagnostics.js';
import { codexPlanLabel } from './account.js';
import { codexAuthenticationOutput, codexLoginError } from './attempts.js';
import type { CodexAuthenticationHomes } from './homes.js';
import { runCodexLogin, type CodexLoginAttempt, type CodexLoginResult } from './loginAttempt.js';
import { createCodexLoginReports } from './loginReports.js';
import { codexHomeHeldMessage, createCodexSignOut } from './signOut.js';

export interface CreateCodexLoginFlowInput {
  readonly createLoginClient: (attemptId: string, signal: AbortSignal) => Promise<CodexAppServerClient>;
  readonly closeClient: (client: CodexAppServerClient) => Promise<void>;
  /** The instance home's authority: who may change it, its account, and who follows its changes. */
  readonly homes: CodexAuthenticationHomes;
  readonly loginTimeoutMs: number;
  readonly cancelGraceMs: number;
  /** How long Codex may take to answer a login start; then the attempt fails and its process closes. */
  readonly requestTimeoutMs: number;
  readonly logoutTimeoutMs: number;
  readonly now: () => Date;
  readonly onFailure?: CodexProcessFailureObserver;
  /** The instance's disposal callers: a write the disposal took waits for them, never for its own work. */
  readonly disposalWaiters?: Pick<CodexCallWaiters, 'state'>;
}

interface AttemptRecord {
  readonly attempt: CodexLoginAttempt;
  /** The account Codex reads later is this attempt's only while no later login or sign-out started on the home. */
  latest?: () => boolean;
  finishUnstarted?: () => void;
  settled?: Promise<CodexLoginResult>;
  result?: CodexLoginResult;
  reconciling?: { result: Promise<CodexLoginResult>; waiters: CodexCallWaiters<'login'> };
}

const ATTEMPT_LIMIT = 256;

function createOutputRelay(onReturn: () => void) {
  const buffered: AgentProviderOutput[] = [];
  const returned = new AbortController();
  let ended = false;
  let wake = Promise.withResolvers<void>();
  const notify = () => {
    wake.resolve();
    wake = Promise.withResolvers<void>();
  };
  const done = (): IteratorReturnResult<undefined> => ({ done: true, value: undefined });
  return {
    push(output: AgentProviderOutput) {
      if (returned.signal.aborted) return;
      buffered.push(output);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    async next(): Promise<IteratorResult<AgentProviderOutput>> {
      for (;;) {
        if (returned.signal.aborted) return done();
        const value = buffered.shift();
        if (value) return { done: false, value };
        if (ended) return done();
        await waitForCodexCaller(wake.promise, returned.signal, () => undefined);
      }
    },
    return(): Promise<IteratorResult<AgentProviderOutput>> {
      if (!returned.signal.aborted) {
        returned.abort();
        buffered.length = 0;
        onReturn();
      }
      return Promise.resolve(done());
    },
  };
}

function cancelReceipt(result: CodexLoginResult): AgentProviderOperationResult {
  if (result.kind === 'canceled') return { status: 'canceled' };
  return { status: result.kind === 'unsettled' ? 'accepted' : 'completed' };
}

export function createCodexLoginFlow(input: CreateCodexLoginFlowInput) {
  const attempts = new Map<string, AttemptRecord>();
  let held: Readonly<{ close: () => Promise<void>; release: () => void }> | undefined;
  let disposed = false;
  const occurredAt = () => input.now().toISOString();
  const failed = (attemptId: string, code: string, message: string) => codexAuthenticationOutput({
    attemptId, status: 'failed', occurredAt: occurredAt(), error: codexLoginError(code, message),
  });
  const deps = { ...input, readAccount: input.homes.readAccount };
  const signOut = createCodexSignOut({
    homes: input.homes,
    async openClient(signal) {
      const client = await input.createLoginClient('codex-sign-out', signal);
      try {
        await client.initialize(signal);
      } catch (error) {
        await input.closeClient(client).catch(() => undefined);
        throw error;
      }
      return client;
    },
    closeClient: input.closeClient,
    logoutTimeoutMs: input.logoutTimeoutMs,
    ...(input.disposalWaiters === undefined ? {} : { disposalWaiters: input.disposalWaiters }),
  });

  function remember(attemptId: string, record: AttemptRecord): void {
    attempts.set(attemptId, record);
    for (const [id, entry] of attempts) {
      if (attempts.size <= ATTEMPT_LIMIT) break;
      if (entry.result !== undefined) attempts.delete(id);
    }
  }

  function end(record: AttemptRecord, reason: 'canceled' | 'expired'): void {
    const attempt = record.attempt;
    if (!attempt || attempt.ending || record.result !== undefined) return;
    attempt.ending = reason;
    attempt.lifetime.abort(new DOMException(`Codex login ${reason}.`, 'AbortError'));
    if (!record.settled) record.finishUnstarted?.();
  }

  /** A login process whose close failed keeps the slot and its home until a retry closes it. */
  async function closeHeld(): Promise<boolean> {
    const pending = held;
    if (!pending) return true;
    try {
      await pending.close();
    } catch {
      return false;
    }
    if (held === pending) held = undefined;
    pending.release();
    return true;
  }

  function terminal(attempt: CodexLoginAttempt, result: CodexLoginResult): AgentProviderOutput | null {
    const providerLoginId = attempt.login ? { providerLoginId: attempt.login.loginId } : {};
    switch (result.kind) {
      case 'completed':
        return codexAuthenticationOutput({
          attemptId: attempt.attemptId, status: 'completed', occurredAt: occurredAt(), ...providerLoginId,
          accountLabel: codexPlanLabel(result.account.kind === 'signed_in' ? result.account.planType : undefined) ?? 'ChatGPT account',
        });
      case 'failed':
        return codexAuthenticationOutput({ attemptId: attempt.attemptId, status: 'failed', occurredAt: occurredAt(), error: result.error });
      case 'canceled':
        return codexAuthenticationOutput({
          attemptId: attempt.attemptId, status: attempt.ending ?? 'canceled', occurredAt: occurredAt(), ...providerLoginId,
        });
      case 'unsettled':
        return null;
    }
  }

  function start(request: AgentProviderAuthenticationStartInput): AsyncIterable<AgentProviderOutput> {
    const deadline = request.deadlineAt === undefined
      ? input.now().getTime() + input.loginTimeoutMs : Date.parse(request.deadlineAt);
    const refuse = (code: string, message: string) => (async function* () { yield failed(request.attemptId, code, message); })();
    if (disposed) return refuse('codex_login_unavailable', 'The Codex instance is disposed.');
    if (attempts.has(request.attemptId)) {
      return refuse('codex_login_attempt_invalid', 'This login attempt was already started.');
    }
    if (attempts.size >= ATTEMPT_LIMIT && [...attempts.values()].every((entry) => !entry.result)) {
      return refuse('codex_login_unavailable', 'The Codex instance has too many pending login attempts.');
    }
    if (request.flow !== 'browser' && request.flow !== 'device_code') {
      return refuse('codex_login_flow_unsupported', 'Codex logs in through a browser or a device code.');
    }
    if (!Number.isFinite(deadline)) return refuse('codex_login_deadline_invalid', 'The login deadline is invalid.');

    /** `taken`: the reader left while the instance's disposal had joined the attempt as its own, which then receives its end. */
    let reader: 'present' | 'departed' | 'taken' | 'delivered' = 'present';
    const attempt: CodexLoginAttempt = {
      attemptId: request.attemptId, flow: request.flow, expiresAt: new Date(deadline).toISOString(),
      lifetime: new AbortController(),
      waiters: createCodexCallWaiters('login'),
      cancelWaiters: createCodexCallWaiters('login'),
      cancelReported: () => reports.cancelReported(),
      cancelSettledDuringWait: (report) => reports.cancelSettled(report),
    };
    const reports = createCodexLoginReports(() => attempt, input.onFailure);
    const record: AttemptRecord = { attempt };
    remember(request.attemptId, record);
    const leave = attempt.waiters.join();
    const onAbort = () => end(record, 'canceled');
    const timer = setTimeout(() => end(record, 'expired'), Math.max(0, deadline - input.now().getTime()));
    timer.unref();
    // The attempt's end is its reader's own receipt: a cancel caller's result is the cancel's, and a disposal takes it only
    // from a reader that left after the disposal joined the attempt, and only while one of the disposal's callers waits.
    const reportTerminal = (result: CodexLoginResult) => {
      const unreceived = reader === 'departed' || reader === 'taken' && attempt.waiters.state() !== 'waiting';
      if (unreceived && attempt.startEntered) reports.end(result);
    };
    const finish = (result: CodexLoginResult): CodexLoginResult => {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      record.result = result;
      delete record.finishUnstarted;
      if (result.kind === 'completed' || result.kind === 'unsettled') input.homes.changed();
      reports.cancelReceipt();
      reportTerminal(result);
      const output = terminal(attempt, result);
      if (output) relay.push(output);
      relay.end();
      return result;
    };
    const run = async (): Promise<CodexLoginResult> => {
      const canceled = { kind: 'canceled' as const };
      const failure = (code: string, message: string) => ({ kind: 'failed' as const, error: codexLoginError(code, message) });
      if (attempt.ending) return canceled;
      const freed = await closeHeld();
      if (attempt.ending) return canceled;
      if (!freed) return failure('codex_login_cleanup_failed', 'Codex could not close its previous login process.');
      const claim = input.homes.claimLogin();
      if (claim.kind === 'held') return failure('codex_login_in_progress', codexHomeHeldMessage(claim.by, 'login'));
      record.latest = claim.latest;
      try {
        const { result, retryClose } = await runCodexLogin(attempt, deps, relay.push);
        if (retryClose) held = { close: retryClose, release: claim.release };
        else claim.release();
        return result;
      } catch {
        claim.release();
        return failure('codex_login_start_failed', 'Codex could not start its login.');
      }
    };
    const relay = createOutputRelay(() => {
      if (reader === 'present') reader = attempt.waiters.cleanupJoined() ? 'taken' : 'departed';
      leave();
      if (record.result) reportTerminal(record.result);
      onAbort();
    });
    record.finishUnstarted = () => { finish({ kind: 'canceled' }); };
    if (request.signal?.aborted) onAbort();
    else request.signal?.addEventListener('abort', onAbort, { once: true });
    return {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            if (!record.result) record.settled ??= run().then(finish);
            const signal = record.result || reader !== 'present' ? undefined : request.signal;
            const result = await waitForCodexCaller(relay.next(), signal, () => {
              void relay.return();
              throw signal?.reason;
            });
            if (result.done || result.value.kind === 'authentication' && result.value.progress.status !== 'awaiting_user') {
              if (reader === 'present') reader = 'delivered';
              leave();
            }
            return result;
          },
          return: relay.return,
        };
      },
    };
  }

  /** A cancel of an attempt left unsettled reads Codex's account again before answering. */
  function reconcileAgain(record: AttemptRecord, signal?: AbortSignal): Promise<AgentProviderOperationResult> {
    if (!record.reconciling) {
      const reconcile = async () => {
        const result = record.result!;
        if (result.kind !== 'unsettled') return result;
        const ending = await result.reconcile();
        if (ending.kind === 'unsettled' || !record.latest?.()) return result;
        record.result = ending;
        if (ending.kind === 'completed') input.homes.changed();
        return ending;
      };
      const result = Promise.resolve().then(reconcile).finally(() => { record.reconciling = undefined; });
      record.reconciling = { result, waiters: createCodexCallWaiters('login') };
    }
    const { result, waiters } = record.reconciling;
    return waiters.wait(result.then(cancelReceipt), signal, { status: 'accepted' });
  }

  /** Each caller waits on the attempt's own end with its own signal: once the cancel has been or will be sent, an abort is `accepted`. */
  async function cancel(request: AgentProviderAuthenticationCancelInput): Promise<AgentProviderOperationResult> {
    request.signal?.throwIfAborted();
    const record = attempts.get(request.attemptId);
    if (!record) return { status: 'completed' };
    if (record.result?.kind === 'unsettled') return reconcileAgain(record, request.signal);
    if (record.result) return cancelReceipt(record.result);
    end(record, request.reason === 'timeout' ? 'expired' : 'canceled');
    if (!record.settled || !record.attempt.startEntered) return { status: 'canceled' };
    return record.attempt.cancelWaiters.wait(record.settled.then(cancelReceipt), request.signal, { status: 'accepted' });
  }

  const authentication: AgentProviderAuthentication = Object.freeze({
    kind: 'supported', start, cancel, signOut: signOut.signOut,
  });
  return Object.freeze({
    authentication,
    /** Ends the active login natively and waits for its process to close; the instance's client cleanup closes the rest. */
    async dispose(): Promise<void> {
      disposed = true;
      // The disposal joins each attempt it ends, its start and its cancel, as its own cleanup: a reader or cancel caller
      // that leaves after it is its.
      const waits = [...attempts.values()].flatMap((entry) => {
        if (entry.result) return [];
        const leaves = [entry.attempt.waiters.joinCleanup(input.disposalWaiters), entry.attempt.cancelWaiters.joinCleanup(input.disposalWaiters)];
        const leave = () => { for (const each of leaves) each(); };
        end(entry, 'canceled');
        if (entry.settled) return [entry.settled.finally(leave)];
        leave();
        return [];
      });
      await Promise.all(waits);
      await signOut.dispose();
      if (!(await closeHeld())) {
        held?.release();
        held = undefined;
      }
    },
  });
}
