// ------------------------------------------------------------------------------------------------
//                loginAttempt.ts - One OpenCode OAuth attempt, owned until OpenCode settles it (D46, D47, MS009-D12)
// ------------------------------------------------------------------------------------------------

import type { AgentProviderOperationResult, AgentProviderOutput } from '@agen-ai/agent-runtime';

import { reasonDiagnostic, type OpenCodeDiagnostic, type OpenCodeFailureReporter } from '../diagnostics.js';
import { nativeRecord } from '../events/types.js';
import type { OpenCodeServer } from '../nativeServer.js';
import type { OpenCodeNative } from '../raw.js';
import type { OpenCodeHttpClient } from '../transport/client.js';
import { OpenCodeWriteCallers, type OpenCodeOutcome, type OpenCodeWriteOwner } from '../joinedCalls.js';
import type { OpenCodeLoginClaim } from './authStore.js';
import { readOpenCodeIntegrationAccounts, type OpenCodeAccountIdentity, type OpenCodeLoginMethod } from './connections.js';
import { cancelOpenCodeOAuth, readOpenCodeOAuthStatus, type OpenCodeOAuthStatus } from './oauthAttempt.js';

export type OpenCodeLoginEnding = 'canceled' | 'expired' | 'aborted';

type UnboundLogin = Readonly<{ kind: 'canceled' | 'expired' | 'failed' | 'lost' | 'unconfirmed' }>;
type SavedLogin = Readonly<{ kind: 'complete'; account: OpenCodeAccountIdentity; label: OpenCodeNative | undefined }>;
type NativeOutcome = UnboundLogin | SavedLogin;

/** Only the first confirmed outcome binds an account and assigns its store revision. */
export type OpenCodeLoginSettlement = UnboundLogin | (SavedLogin & { readonly revision: number });

type Client = Pick<OpenCodeHttpClient, 'request'>;
/** What OpenCode may hold: nothing, the attempt it answered with, or one whose answer never arrived. */
type Native =
  | Readonly<{ kind: 'none' }>
  | Readonly<{ kind: 'started'; method: OpenCodeLoginMethod; id: string }>
  | Readonly<{ kind: 'unconfirmed'; process: string | undefined }>;

export interface OpenCodeLoginAttempt {
  readonly attemptId: string;
  readonly claim: OpenCodeLoginClaim;
  readonly ending: () => OpenCodeLoginEnding | undefined;
  readonly settlement: () => OpenCodeLoginSettlement | undefined;
  /** Settles once the attempt is settled by OpenCode's own evidence: what decides a write of it whose answer was lost. */
  readonly concluded: Promise<void>;
  /** `none`: OpenCode was never asked; `held`: it may hold the attempt; `settled`: it does not. */
  readonly state: () => 'none' | 'held' | 'settled';
  readonly hold: (server: OpenCodeServer) => void;
  /** Called before OpenCode is asked to start: from then on it may hold an attempt. */
  readonly asking: (method: OpenCodeLoginMethod, before: ReadonlySet<string>, process: string | undefined) => void;
  /** OpenCode refused the start with a declared error: it created no attempt. */
  readonly refused: () => void;
  /** OpenCode's response was lost or unreadable. Recovery may now inspect the receiving process. */
  readonly startUnanswered: () => void;
  readonly started: (id: string) => void;
  readonly end: (ending: OpenCodeLoginEnding) => void;
  /** Waits for the poll interval or `end`. */
  readonly nap: (milliseconds: number) => Promise<void>;
  /** One status read while following; an unanswered read leaves the attempt held. */
  readonly poll: () => Promise<OpenCodeLoginSettlement | undefined>;
  /** One round of OpenCode's cancel, or of the evidence that releases a start whose answer was lost; joins one in flight. */
  readonly settle: () => Promise<OpenCodeLoginSettlement | undefined>;
  /** Stops following: one more round if OpenCode has not settled the attempt, then the login's server stops. */
  readonly close: () => Promise<void>;
  /** Whether the attempt's outcome, which no reader received, was reported: once, by a cancel's settlement or by itself (09:46). */
  readonly reported: OpenCodeOutcome;
}

const ACCEPTED = Object.freeze({ status: 'accepted' as const });
const CANCELED = Object.freeze({ status: 'canceled' as const });
const COMPLETED = Object.freeze({ status: 'completed' as const });

export const OPENCODE_LOGIN_OUTCOME_UNREAD = 'opencode_login_outcome_unread';
const TERMINAL = new Set<string>(['completed', 'failed', 'canceled', 'expired']);

/** A terminal outcome no reader received: reported once, unless the cancel that decided it already was (09:46). */
export function reportOpenCodeLoginUnread(failures: OpenCodeFailureReporter, attempt: Pick<OpenCodeLoginAttempt, 'reported'>,
  output: AgentProviderOutput): void {
  if (output.kind !== 'authentication' || !TERMINAL.has(output.progress.status) || attempt.reported.told) return;
  attempt.reported.told = true;
  const authenticationStatus = output.progress.status as NonNullable<OpenCodeDiagnostic['authenticationStatus']>;
  failures.report({ reasonCode: OPENCODE_LOGIN_OUTCOME_UNREAD,
    diagnostics: async () => Object.freeze({ ...reasonDiagnostic(OPENCODE_LOGIN_OUTCOME_UNREAD), authenticationStatus }) });
}

/** OpenCode's process as `GET /api/info` names it; OpenCode keeps OAuth attempts in that process's memory only. */
export async function readOpenCodeProcess(client: Client): Promise<string | undefined> {
  const info = nativeRecord(await client.request({ operation: 'server.info', method: 'GET', path: '/api/info' }));
  return Number.isSafeInteger(info?.pid) ? `${String(info?.pid)}@${typeof info?.hostname === 'string' ? info.hostname : ''}` : undefined;
}

function alive(server: OpenCodeServer): boolean {
  try {
    server.assertAlive();
    return true;
  } catch {
    return false;
  }
}

/**
 * Settled only by OpenCode's own answer (a terminal status, or no attempt after its cancel), by the verified stop of the
 * server the provider spawned for the login, or, for an attached start whose answer was lost, by `GET /api/info`
 * reporting another OpenCode process. Nothing is inferred from a clock.
 */
export function createOpenCodeLoginAttempt(input: Readonly<{
  attemptId: string;
  owner: symbol;
  mode: 'spawn' | 'attach';
  reader: OpenCodeWriteOwner;
  settleAccounts: (account?: OpenCodeAccountIdentity) => number;
  /** A connection for a round on an attached server after the login stopped following. */
  reconnect: () => Promise<OpenCodeServer>;
}>): OpenCodeLoginAttempt {
  let native: Native = { kind: 'none' };
  let method: OpenCodeLoginMethod | undefined;
  let before: ReadonlySet<string> = new Set();
  let server: OpenCodeServer | undefined;
  let settlement: OpenCodeLoginSettlement | undefined;
  let ending: OpenCodeLoginEnding | undefined;
  let following = true;
  let wake = Promise.withResolvers<void>();
  const reported: OpenCodeOutcome = { told: false };
  // A round's cancel callers receive the cancel's own result; its reader the attempt's outcome, or one report (09:46).
  const cancellationCallers = () => new OpenCodeWriteCallers({ reader: input.reader, outcome: reported });
  let callers = cancellationCallers();
  let starting: PromiseWithResolvers<void> | undefined;
  const startEnded = () => {
    starting?.resolve();
    starting = undefined;
  };
  let round: Promise<OpenCodeLoginSettlement | undefined> | undefined;
  const concluded = Promise.withResolvers<void>();
  const conclude = (value: NativeOutcome) => {
    if (settlement) return settlement;
    // Cancellation can discover a native save while the reader remains paused. Even an unbound
    // outcome (including a forgotten attempt) can leave account and catalog observations stale.
    if (value.kind === 'complete') settlement = { ...value, revision: input.settleAccounts(value.account) };
    else {
      settlement = value;
      if (native.kind !== 'none') input.settleAccounts();
    }
    concluded.resolve();
    return settlement;
  };

  /**
   * `complete` counts only with an account OpenCode did not list before the attempt; an unread list stays unknown. A
   * status the provider does not know completes on such an account too, and otherwise settles nothing.
   */
  async function outcome(client: Client, status: Exclude<OpenCodeOAuthStatus, 'pending'>): Promise<NativeOutcome | undefined> {
    if (status !== 'complete' && status !== 'unknown') return { kind: status };
    const accounts = (await readOpenCodeIntegrationAccounts(client, method!.integrationId).catch(() => undefined))?.accounts;
    if (!accounts) return undefined;
    const added = accounts.filter((account) => !before.has(account.id));
    const [saved] = added;
    if (added.length === 1 && saved?.method === 'oauth' && !saved.needsAuth) {
      return { kind: 'complete', account: { integrationId: method!.integrationId, credentialId: saved.id, method: saved.method }, label: saved.label };
    }
    return status === 'unknown' ? undefined : { kind: 'unconfirmed' };
  }

  /** `pending` after the cancel: OpenCode is saving the account. Undefined: no answer. */
  async function cancelOnce(client: Client, started: Extract<Native, { kind: 'started' }>):
    Promise<NativeOutcome | 'pending' | undefined> {
    try {
      await cancelOpenCodeOAuth(client, started.method, started.id, concluded.promise, callers);
    } catch {
      return undefined;
    }
    const status = await readOpenCodeOAuthStatus(client, started.method, started.id).catch(() => undefined);
    if (status === undefined || status === 'pending') return status;
    if (status === 'unknown') return await outcome(client, status) ?? 'pending';
    if (status !== 'lost') return outcome(client, status);
    // OpenCode forgets an attempt it completed as it forgets one it cancelled; only its accounts tell them apart.
    const completed = await outcome(client, 'complete');
    return completed === undefined ? undefined : completed.kind === 'complete' ? completed : { kind: 'canceled' };
  }

  async function stopHeld(kind: 'canceled' | 'lost'): Promise<void> {
    const held = server;
    if (!held) return;
    try {
      await held.stop();
    } catch {
      return;
    }
    if (server === held) server = undefined;
    if (held.owned && native.kind !== 'none') conclude({ kind });
  }

  async function settleRound(reconnect: () => Promise<OpenCodeServer>): Promise<OpenCodeLoginSettlement | undefined> {
    await starting?.promise;
    const current = native;
    if (current.kind === 'none') return conclude({ kind: 'canceled' });
    if (input.mode === 'spawn') {
      const answered = current.kind === 'started' && server ? await cancelOnce(server.client, current) : undefined;
      if (answered && answered !== 'pending') return conclude(answered);
      if (answered === undefined) await stopHeld('canceled');
      return settlement;
    }
    const held = server;
    const lease = held ?? await reconnect().catch(() => undefined);
    if (!lease) return undefined;
    try {
      if (current.kind === 'started') {
        const answered = await cancelOnce(lease.client, current);
        return answered && answered !== 'pending' ? conclude(answered) : undefined;
      }
      const process = await readOpenCodeProcess(lease.client).catch(() => undefined);
      return process !== undefined && current.process !== undefined && process !== current.process ? conclude({ kind: 'canceled' }) : undefined;
    } finally {
      if (lease !== held) await lease.stop().catch(() => undefined);
    }
  }

  function settle(reconnect = input.reconnect): Promise<OpenCodeLoginSettlement | undefined> {
    if (settlement) return Promise.resolve(settlement);
    round ??= Promise.resolve().then(() => settleRound(reconnect)).catch(() => undefined).finally(() => {
      round = undefined;
      callers = cancellationCallers();
    });
    return round;
  }

  return Object.freeze({
    attemptId: input.attemptId,
    claim: Object.freeze({
      owner: input.owner,
      attemptId: input.attemptId,
      following: () => following,
      reconnect: input.reconnect,
      cancel(by?: OpenCodeLoginClaim, caller?: { signal?: AbortSignal }): Promise<AgentProviderOperationResult> {
        // Through the asking login's connection: this login's instance may be disposed, its registry admitting nothing.
        const work = settle(by?.reconnect ? by.reconnect as () => Promise<OpenCodeServer> : input.reconnect)
          .then((ended) => !ended ? ACCEPTED : ended.kind === 'complete' ? COMPLETED : CANCELED);
        return caller ? callers.join(work, () => ACCEPTED, caller.signal) : work;
      },
    }),
    ending: () => ending,
    settlement: () => settlement,
    concluded: concluded.promise,
    state: () => (settlement ? 'settled' as const : native.kind === 'none' ? 'none' as const : 'held' as const),
    hold(value: OpenCodeServer) { server = value; },
    asking(chosen: OpenCodeLoginMethod, listed: ReadonlySet<string>, process: string | undefined) {
      method = chosen;
      before = listed;
      native = { kind: 'unconfirmed', process };
      starting = Promise.withResolvers<void>();
    },
    refused() { native = { kind: 'none' }; startEnded(); },
    startUnanswered: startEnded,
    started(id: string) { native = { kind: 'started', method: method!, id }; startEnded(); },
    end(value: OpenCodeLoginEnding) {
      ending ??= value;
      wake.resolve();
    },
    async nap(milliseconds: number) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, milliseconds);
        void wake.promise.then(() => { clearTimeout(timer); resolve(); });
      });
      wake = Promise.withResolvers();
    },
    async poll() {
      const current = native;
      const held = server;
      if (settlement || current.kind !== 'started' || !held) return settlement;
      let status: OpenCodeOAuthStatus;
      try {
        status = await readOpenCodeOAuthStatus(held.client, current.method, current.id);
      } catch {
        if (held.owned && !alive(held)) await stopHeld('lost');
        return settlement;
      }
      const ended = status === 'pending' ? undefined : await outcome(held.client, status);
      return ended ? conclude(ended) : settlement;
    },
    settle,
    async close() {
      following = false;
      if (!settlement) await settle();
      await stopHeld('canceled');
    },
    reported,
  });
}
