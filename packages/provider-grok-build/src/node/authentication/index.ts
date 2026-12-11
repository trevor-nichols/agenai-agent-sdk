// ------------------------------------------------------------------------------------------------
//                index.ts - Grok Build's native authentication port and independently readable state
// ------------------------------------------------------------------------------------------------

import {
  createAgentAuthenticationOutput,
  createAgentAuthenticationState,
  type AgentInstanceAuthenticationStatePort,
  type AgentProviderAuthentication,
} from '@agen-ai/agent-runtime';
import { ProviderStartupCleanupError } from '@agen-ai/provider-kit';

import {
  type GrokBuildAuthenticationOptions,
} from './command.js';
import {
  grokBuildAuthenticationError,
  startGrokBuildLogin,
  type GrokBuildLoginAttempt,
} from './loginFlow.js';
import {
  GROK_BUILD_ACCOUNT_LABEL,
  type GrokBuildAccount,
} from './state.js';
import { createGrokBuildSignOut } from './signOut.js';
import { createGrokBuildAccountOwner, type GrokBuildAccountOwnership } from './ownership.js';

export function createGrokBuildAuthentication(input: GrokBuildAuthenticationOptions) {
  const pendingCleanup = new Set<ProviderStartupCleanupError>();
  const options: GrokBuildAuthenticationOptions = {
    ...input, retainCleanup: (error) => { pendingCleanup.add(error); },
  };
  const account = createGrokBuildAccountOwner(options);
  let ownership: GrokBuildAccountOwnership | undefined;
  function releaseOwnership() {
    ownership?.release();
    ownership = undefined;
  }
  async function drainCleanup() {
    const owners = [...pendingCleanup];
    const results = await Promise.allSettled(owners.map(async (error) => {
      await error.retryCleanup();
      pendingCleanup.delete(error);
    }));
    const failed = results.findIndex((result) => result.status === 'rejected');
    const owner = owners[failed];
    if (owner) throw owner;
  }
  const owner = new AbortController();
  const attempts = new Set<string>();
  const reads = new Set<Promise<GrokBuildAccount>>();
  let active: GrokBuildLoginAttempt | undefined;
  let unsettled: GrokBuildLoginAttempt | undefined;
  let recovered: Readonly<{ id: string; status: 'completed' | 'canceled' }> | undefined;
  let logout: ReturnType<typeof createGrokBuildSignOut> | undefined;
  let reconciliation: Promise<Awaited<GrokBuildLoginAttempt['finished']>> | undefined;

  function readAccount(signal?: AbortSignal): Promise<GrokBuildAccount> {
    const read = account.read(owner.signal, signal);
    reads.add(read);
    const forget = () => { reads.delete(read); };
    void read.then(forget, forget);
    return read;
  }

  const canceledStatus = (result: Awaited<GrokBuildLoginAttempt['finished']>) =>
    result.status === 'canceled' || result.status === 'expired' ? 'canceled' : 'completed';

  function settleCancellation(attempt: GrokBuildLoginAttempt, result: Awaited<GrokBuildLoginAttempt['finished']>) {
    if (active !== attempt) return;
    if (result.status === 'accepted') unsettled = attempt;
    else {
      if (result.status === 'completed') options.onChanged?.();
      if (unsettled === attempt) recovered = { id: attempt.id, status: canceledStatus(result) };
      unsettled = undefined;
      active = undefined;
      releaseOwnership();
    }
  }

  function reconcileCancellation(attempt: GrokBuildLoginAttempt, observed?: GrokBuildAccount) {
    if (!reconciliation) {
      reconciliation = attempt.reconcileCancellation(observed).then((result) => {
        settleCancellation(attempt, result);
        return result;
      }).finally(() => { reconciliation = undefined; });
    }
    return reconciliation;
  }

  const authenticationState = Object.freeze<AgentInstanceAuthenticationStatePort>({
    async read(input) {
      const candidate = unsettled;
      const account = await readAccount(input?.signal);
      if (candidate && unsettled === candidate) await reconcileCancellation(candidate, account);
      const checkedAt = (options.now?.() ?? new Date()).toISOString();
      return createAgentAuthenticationState(account.status === 'signed_in'
        ? { status: 'authenticated', checkedAt, method: 'harness_login', accountLabel: GROK_BUILD_ACCOUNT_LABEL }
        : { status: account.status === 'signed_out' ? 'unauthenticated' : 'unknown', checkedAt });
    },
  });

  const authentication: Extract<AgentProviderAuthentication, { kind: 'supported' }> = {
    kind: 'supported',
    async *start(request) {
      owner.signal.throwIfAborted();
      request.signal?.throwIfAborted();
      const reused = attempts.has(request.attemptId);
      const claimed = reused || ownership || pendingCleanup.size !== 0 ? undefined : account.claim();
      if (!claimed) {
        const error = !reused
          ? grokBuildAuthenticationError('grok_build_login_in_progress', 'Grok Build is already changing its sign-in.')
          : grokBuildAuthenticationError('grok_build_login_attempt_reused', 'That Grok Build sign-in attempt already ran.');
        yield createAgentAuthenticationOutput({
          status: 'failed', occurredAt: (options.now?.() ?? new Date()).toISOString(), attemptId: request.attemptId, error,
        });
        return;
      }
      ownership = claimed;
      const attempt = startGrokBuildLogin({
        request, options, ownerSignal: owner.signal, account: claimed,
      });
      attempts.add(request.attemptId);
      active = attempt;
      void attempt.finished.then((result) => {
        settleCancellation(attempt, result);
      }, () => {
        // Preserve ownership when native cleanup could not be confirmed.
      });
      yield* attempt.outputs();
    },
    async cancel(request) {
      request.signal?.throwIfAborted();
      const attempt = active;
      if (attempt?.id !== request.attemptId) return { status: recovered?.id === request.attemptId ? recovered.status : 'completed' };
      if (unsettled === attempt) {
        const result = await reconcileCancellation(attempt);
        return { status: result.status === 'accepted' ? 'accepted' : canceledStatus(result) };
      }
      attempt.cancel(request.reason === 'timeout' ? new DOMException('The sign-in expired.', 'TimeoutError') : undefined);
      const result = await attempt.finished.catch(async (error: unknown) => {
        if (!(error instanceof ProviderStartupCleanupError)) throw error;
        await drainCleanup();
        return reconcileCancellation(attempt);
      });
      return { status: result.status === 'accepted' ? 'accepted' : canceledStatus(result) };
    },
    signOut(input) {
      input?.signal?.throwIfAborted();
      owner.signal.throwIfAborted();
      if (active !== undefined) {
        return {
          status: 'failed',
          error: grokBuildAuthenticationError('grok_build_login_in_progress', 'Finish Grok Build sign-in before signing out.'),
        };
      }
      if (!logout) {
        const claimed = account.claim();
        if (!claimed) return {
          status: 'failed', error: grokBuildAuthenticationError('grok_build_login_in_progress', 'Grok Build is already changing its sign-in.'),
        };
        ownership = claimed;
        logout = createGrokBuildSignOut(claimed, owner.signal, drainCleanup);
      }
      const operation = logout;
      return operation.run(input?.signal).then((result) => {
        if (logout === operation && result.status !== 'accepted') {
          logout = undefined;
          releaseOwnership();
          if (result.status === 'completed' || result.error?.code === 'grok_build_logout_account_changed') options.onChanged?.();
        }
        return result;
      });
    },
  };

  return {
    authentication: Object.freeze(authentication),
    authenticationState,
    async dispose() {
      owner.abort();
      await Promise.allSettled([active?.finished, reconciliation, logout?.joining(), ...reads]);
      await drainCleanup();
      releaseOwnership();
    },
  };
}
