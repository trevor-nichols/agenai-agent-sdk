// ------------------------------------------------------------------------------------------------
//                authStore.ts - One login and sign-out owner per OpenCode auth store, process-wide (D32, D46, D47)
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';

import { OpenCodeWriteCallers, type OpenCodeWriteOwner } from '../joinedCalls.js';

/** A login holding the store until OpenCode settles its attempt. */
export interface OpenCodeLoginClaim {
  readonly owner: symbol;
  readonly attemptId: string;
  /** While the login's iterator follows the attempt; afterwards the next start or sign-out asks `cancel` first. */
  readonly following: () => boolean;
  /**
   * One native cancel, or one look for what releases the attempt: `canceled` or `completed` once OpenCode settled it.
   * `by`: the login asking for the store, through whose connection it reaches OpenCode (its own instance may be disposed).
   */
  readonly cancel: (by?: OpenCodeLoginClaim, caller?: { signal?: AbortSignal }) => Promise<AgentProviderOperationResult>;
  /** How this login reaches its attached OpenCode again, for another login on the same store to settle an earlier one. */
  readonly reconnect?: () => Promise<unknown>;
}

/** The integration a sign-out removes accounts of, chosen by its first run and kept until a run settles it. */
export interface OpenCodeSignOutTarget {
  integrationId?: string;
}

export type OpenCodeLoginAdmission = 'claimed' | 'opencode_login_in_progress' | 'opencode_sign_out_in_progress';
type Run = (target: OpenCodeSignOutTarget, callers: OpenCodeWriteCallers) => Promise<AgentProviderOperationResult>;

interface SignOutHolder {
  readonly kind: 'sign-out';
  readonly target: OpenCodeSignOutTarget;
  running?: { work: Promise<AgentProviderOperationResult>; callers: OpenCodeWriteCallers };
}
type Holder = Readonly<{ kind: 'login'; claim: OpenCodeLoginClaim }> | SignOutHolder;

interface Store {
  holder?: Holder;
  /** Admissions run one at a time, so two can never both find the store free. */
  admissions: Promise<unknown>;
}

export interface OpenCodeAuthStore {
  readonly claimLogin: (claim: OpenCodeLoginClaim) => Promise<OpenCodeLoginAdmission>;
  readonly releaseLogin: (claim: OpenCodeLoginClaim) => void;
  readonly cancelLogin: (owner: symbol, attemptId: string, signal?: AbortSignal) => Promise<AgentProviderOperationResult>;
  readonly signOut: (run: Run, signal?: AbortSignal, cleanup?: OpenCodeWriteOwner) =>
    { work: Promise<AgentProviderOperationResult>; receipt: Promise<AgentProviderOperationResult> };
}

const stores = new Map<string, Store>();
const CANCELED = Object.freeze({ status: 'canceled' as const });
const ACCEPTED = Object.freeze({ status: 'accepted' as const });
const settled = (result: AgentProviderOperationResult) => result.status === 'canceled' || result.status === 'completed';

function loginInProgress(): AgentProviderOperationResult {
  const error: AgentError = { category: 'authentication', code: 'opencode_login_in_progress',
    message: 'Finish or cancel the OpenCode login first.', recovery: { kind: 'unknown' } };
  return Object.freeze({ status: 'failed' as const, error: Object.freeze(error) });
}

/**
 * The owner of one OpenCode auth store (`OpenCodeServerConnection.authStore`), shared by every instance in this process
 * that acts on it; every login start, login cancel and sign-out goes through it. One login or one sign-out holds the
 * store at a time. A login holds it until OpenCode settles its attempt; a sign-out until a run reports `completed` or
 * `failed`, and every retry, from any instance on the store, removes the accounts of the integration it chose first.
 */
export function openCodeAuthStore(key: string): OpenCodeAuthStore {
  const store = stores.get(key) ?? { admissions: Promise.resolve() };
  stores.set(key, store);

  function admit<T>(decide: () => Promise<T>): Promise<T> {
    const decision = store.admissions.then(decide);
    store.admissions = decision.catch(() => undefined);
    return decision;
  }

  function releaseLogin(claim: OpenCodeLoginClaim): void {
    if (store.holder?.kind === 'login' && store.holder.claim === claim) store.holder = undefined;
  }

  /** A login nobody follows any more is asked once more; it frees the store only once OpenCode has settled it. */
  async function vacate(by?: OpenCodeLoginClaim): Promise<Holder | undefined> {
    const holder = store.holder;
    if (holder?.kind === 'login' && !holder.claim.following()) {
      if (settled(await holder.claim.cancel(by).catch(() => ACCEPTED))) releaseLogin(holder.claim);
    }
    return store.holder;
  }

  return Object.freeze({
    claimLogin: (claim: OpenCodeLoginClaim) => admit(async (): Promise<OpenCodeLoginAdmission> => {
      const holder = await vacate(claim);
      if (holder) return holder.kind === 'login' ? 'opencode_login_in_progress' : 'opencode_sign_out_in_progress';
      store.holder = { kind: 'login', claim };
      return 'claimed';
    }),
    releaseLogin,
    async cancelLogin(owner: symbol, attemptId: string, signal?: AbortSignal) {
      const holder = store.holder;
      if (holder?.kind !== 'login' || holder.claim.owner !== owner || holder.claim.attemptId !== attemptId) return CANCELED;
      const result = await holder.claim.cancel(undefined, { signal });
      if (settled(result)) releaseLogin(holder.claim);
      return result;
    },
    signOut(run: Run, signal?: AbortSignal, cleanup?: OpenCodeWriteOwner) {
      const join = ({ work, callers }: NonNullable<SignOutHolder['running']>) => {
        if (cleanup) callers.include(cleanup);
        return { work, receipt: callers.join(work, () => ACCEPTED, signal, (result) => result.status !== 'accepted') };
      };
      if (store.holder?.kind === 'sign-out' && store.holder.running) return join(store.holder.running);
      if (store.holder?.kind === 'login' && store.holder.claim.following()) {
        const work = Promise.resolve(loginInProgress());
        return { work, receipt: work };
      }
      const admitted = admit(async () => {
        signal?.throwIfAborted();
        const holder = await vacate();
        signal?.throwIfAborted();
        if (holder?.kind === 'login') {
          const work = Promise.resolve(loginInProgress());
          return { work, receipt: work };
        }
        if (holder?.running) return join(holder.running);
        const signOut: SignOutHolder = holder ?? { kind: 'sign-out', target: {} };
        store.holder = signOut;
        const callers = new OpenCodeWriteCallers();
        const work = run(signOut.target, callers).catch(() => ACCEPTED).then((result) => {
          signOut.running = undefined;
          if (result.status !== 'accepted' && store.holder === signOut) store.holder = undefined;
          return result;
        });
        signOut.running = { work, callers };
        return join(signOut.running);
      });
      return { work: admitted.then((entry) => entry.work), receipt: admitted.then((entry) => entry.receipt) };
    },
  });
}
