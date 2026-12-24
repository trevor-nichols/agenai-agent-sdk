// ------------------------------------------------------------------------------------------------
//                authStore.ts - One login and sign-out owner per OpenCode auth store, process-wide (D32, D46, D47)
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import type { AgentProviderOperationResult } from '@agen-ai/agent-runtime';

import { OpenCodeWriteCallers, type OpenCodeWriteOwner } from '../joinedCalls.js';
import type { OpenCodeAccountIdentity } from './connections.js';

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

/** The exact account to remove, chosen by the first run and kept until a run settles it. */
export interface OpenCodeSignOutTarget {
  account?: OpenCodeAccountIdentity;
}

export type OpenCodeLoginAdmission = 'claimed' | 'opencode_login_in_progress' | 'opencode_sign_out_in_progress';
interface SignOutOperation {
  /** Per instance. The shared store may already be free by the time this instance confirms an accepted removal. */
  pending?: { holder: SignOutHolder; binding: OpenCodeAccountIdentity | undefined };
  readonly selected: () => OpenCodeAccountIdentity | undefined;
  readonly run: (target: OpenCodeSignOutTarget, callers: OpenCodeWriteCallers) => Promise<AgentProviderOperationResult>;
}

interface SignOutWait {
  readonly work: Promise<AgentProviderOperationResult>;
  readonly receipt: Promise<AgentProviderOperationResult>;
}

export interface SignOutDispatch extends SignOutWait {
  readonly onAbort: () => AgentProviderOperationResult;
  readonly received: (result: AgentProviderOperationResult) => void;
}

interface SignOutHolder {
  readonly kind: 'sign-out';
  readonly target: OpenCodeSignOutTarget;
  settled?: AgentProviderOperationResult;
  running?: { operation: SignOutOperation; work: Promise<AgentProviderOperationResult>; callers: OpenCodeWriteCallers };
}
type Holder = Readonly<{ kind: 'login'; claim: OpenCodeLoginClaim }> | SignOutHolder;

interface Store {
  holder?: Holder;
  revision: number;
  /** Admissions run one at a time, so two can never both find the store free. */
  admissions: Promise<unknown>;
}

export interface OpenCodeAuthStore {
  /** Invalidate account observations in every instance sharing this native store. */
  readonly revision: () => number;
  readonly accountsChanged: () => void;
  readonly claimLogin: (claim: OpenCodeLoginClaim) => Promise<OpenCodeLoginAdmission>;
  readonly releaseLogin: (claim: OpenCodeLoginClaim) => void;
  readonly cancelLogin: (owner: symbol, attemptId: string, signal?: AbortSignal) => Promise<AgentProviderOperationResult>;
  readonly signOut: (operation: SignOutOperation, signal?: AbortSignal, cleanup?: OpenCodeWriteOwner) => SignOutDispatch;
}

const stores = new Map<string, Store>();
const CANCELED = Object.freeze({ status: 'canceled' as const });
const ACCEPTED = Object.freeze({ status: 'accepted' as const });
const settled = (result: AgentProviderOperationResult) => result.status === 'canceled' || result.status === 'completed';

function beforeRemoval(): AgentProviderOperationResult {
  const error: AgentError = { category: 'authentication', recovery: { kind: 'unknown' },
    code: 'opencode_sign_out_unavailable', message: 'Sign-out stopped before OpenCode could start removing an account.' };
  return Object.freeze({ status: 'failed', error: Object.freeze(error) });
}

function busy(kind: Holder['kind']) {
  const error: AgentError = { category: 'authentication', recovery: { kind: 'unknown' },
    ...(kind === 'login'
      ? { code: 'opencode_login_in_progress', message: 'Finish or cancel the OpenCode login first.' }
      : { code: 'opencode_sign_out_in_progress', message: 'Finish the other OpenCode sign-out before signing out this account.' }) };
  const work = Promise.resolve(Object.freeze({ status: 'failed' as const, error: Object.freeze(error) }));
  return { work, receipt: work };
}

function sameAccount(account: OpenCodeAccountIdentity, target: OpenCodeAccountIdentity | undefined) {
  return account.integrationId === target?.integrationId && account.credentialId === target.credentialId && account.method === target.method;
}

/**
 * The owner of one OpenCode auth store (`OpenCodeServerConnection.authStore`), shared by every instance in this process
 * that acts on it; every login start, login cancel and sign-out goes through it. One login or one sign-out holds the
 * store at a time. A login holds it until OpenCode settles its attempt; a sign-out until a run reports `completed` or
 * `failed`, and every retry, from any instance on the store, targets only the same account.
 */
export function openCodeAuthStore(key: string): OpenCodeAuthStore {
  const store: Store = stores.get(key) ?? { admissions: Promise.resolve(), revision: 0 };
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
    revision: () => store.revision,
    accountsChanged() { store.revision += 1; },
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
    signOut(operation: SignOutOperation, signal?: AbortSignal, cleanup?: OpenCodeWriteOwner) {
      // An explicit new login on this instance installs a new binding, even when OpenCode reuses an id.
      const pending = operation.pending;
      const previous = pending?.holder.target.account && pending.binding === operation.selected() ? pending.holder : undefined;
      let participant: SignOutHolder | undefined;

      const onAbort = () => (participant ?? previous)?.target.account ? ACCEPTED : beforeRemoval();

      // Only a definitive receipt delivered to this instance consumes its confirmation. Another instance
      // may settle the removal, or the native answer may arrive after every caller stopped waiting.
      function delivery(wait: SignOutWait): SignOutDispatch {
        return {
          ...wait,
          onAbort,
          received(result) {
            if (participant?.settled === result && operation.pending?.holder === participant) operation.pending = undefined;
          },
        };
      }

      function join(holder: SignOutHolder, { operation: active, work, callers }: NonNullable<SignOutHolder['running']>) {
        const selected = operation.selected();
        if (active !== operation && previous !== holder && (!selected || !sameAccount(selected, holder.target.account ?? active.selected()))) {
          return busy('sign-out');
        }
        participant = holder;
        operation.pending = { holder, binding: selected };
        if (cleanup) callers.include(cleanup);
        return { work, receipt: callers.join(work, onAbort, signal, (result) => result.status !== 'accepted') };
      }

      function confirmation(holder: SignOutHolder, result: AgentProviderOperationResult) {
        participant = holder;
        const work = Promise.resolve(result);
        return { work, receipt: work };
      }

      if (previous?.settled) return delivery(confirmation(previous, previous.settled));
      if (store.holder?.kind === 'sign-out' && store.holder.running) return delivery(join(store.holder, store.holder.running));
      if (store.holder?.kind === 'login' && store.holder.claim.following()) return delivery(busy('login'));
      const admitted = admit<SignOutWait>(async () => {
        signal?.throwIfAborted();
        const holder = await vacate();
        signal?.throwIfAborted();
        if (previous?.settled) return confirmation(previous, previous.settled);
        if (holder?.kind === 'login') return busy('login');
        if (holder?.running) return join(holder, holder.running);
        // An unbound instance can still recover a pending removal after the original instance was disposed.
        const selected = operation.selected();
        if (holder && selected && !sameAccount(selected, holder.target.account)) return busy('sign-out');
        const signOut: SignOutHolder = holder ?? { kind: 'sign-out', target: {} };
        store.holder = signOut;
        const callers = new OpenCodeWriteCallers();
        const work = operation.run(signOut.target, callers).catch(() => signOut.target.account ? ACCEPTED : beforeRemoval()).then((result) => {
          signOut.running = undefined;
          if (result.status !== 'accepted') {
            signOut.settled = result;
            if (store.holder === signOut) store.holder = undefined;
          }
          return result;
        });
        signOut.running = { operation, work, callers };
        return join(signOut, signOut.running);
      });
      return delivery({ work: admitted.then((entry) => entry.work), receipt: admitted.then((entry) => entry.receipt) });
    },
  });
}
