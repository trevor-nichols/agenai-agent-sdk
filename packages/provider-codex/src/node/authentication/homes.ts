import { callCodexApplication } from '../applicationCallbacks.js';
// ------------------------------------------------------------------------------------------------
//                homes.ts - One authority per Codex home: whose account a home holds and who may change it
// ------------------------------------------------------------------------------------------------

import { realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import {
  createAgentAuthenticationState,
  type AgentAuthenticationState,
  type AgentProviderOperationResult,
  type AgentProviderReadiness,
} from '@agen-ai/agent-runtime';
import { createProviderReadiness } from '@agen-ai/provider-kit';

import type { CodexSessionHome, CodexSessionInput } from '../../options.js';
import { createCodexCallWaiters, waitForCodexCaller, type CodexCallWaiters } from '../client/joinedCall.js';
import { resolveCodexHome, type CodexAuthMode } from '../homeLayout.js';
import type { CodexProviderOptions } from '../options.js';
import { codexRecord } from '../protocol.js';
import { markCodexProtocolFields } from '../publicationFields.js';
import {
  CODEX_ACCOUNT_UNKNOWN,
  codexAuthenticationState,
  codexRouteRefused,
  type CodexAccountSummary,
} from './account.js';
import { codexApiKeyRefused } from './apiKey.js';

export type CodexHomeChange = 'login' | 'logout';

export type CodexHomeClaim =
  /** `latest` holds until another login or a sign-out starts on the home, from any instance. */
  | Readonly<{ kind: 'claimed'; release: () => void; latest: () => boolean }>
  | Readonly<{ kind: 'held'; by: CodexHomeChange }>;

export interface CodexAccountRead {
  readonly env: NodeJS.ProcessEnv;
  /** Where Codex resolves project configuration; absent, the instance's catalog directory. */
  readonly workingDirectory?: string;
  readonly signal: AbortSignal;
}

/** The Codex home a session's process runs in, from its admission until that process released it. */
export interface CodexSessionHomeBinding {
  /** The session home is the instance home, whose account quota the instance reports. */
  readonly instanceHome: boolean;
  /** The home's revision when Codex read the account the session was admitted with. */
  readonly admitted: number;
  /** Moves on whenever a login or sign-out through any instance may have changed the home's account. */
  readonly revision: () => number;
}

export interface CreateCodexAuthenticationHomesInput {
  readonly authMode: CodexAuthMode;
  readonly requireInstanceHome?: boolean;
  readonly credentialDiscovery?: CodexProviderOptions['credentialDiscovery'];
  /** The instance's child environment; its `CODEX_HOME` (else `~/.codex`) is the instance home. */
  readonly env: NodeJS.ProcessEnv;
  /** Codex's `account/read` from a process of its own; that process's start deadline bounds it. */
  readonly readAccount: (read: CodexAccountRead) => Promise<CodexAccountSummary>;
  /** The instance home's account, from a read no login or sign-out there overtook. */
  readonly onAccount: (account: CodexAccountSummary) => void;
  /** A login or sign-out through any instance on the same home may have changed its account. */
  readonly onChanged: () => void;
  readonly sessionHome?: (input: CodexSessionInput) => Promise<CodexSessionHome>;
  readonly now: () => Date;
}

/**
 * Every authentication path of an instance goes through here, for the home it actually uses: readiness, the sign-in
 * state, a login's account reads and ownership, and sign-out act on the instance home; opening a session acts on its
 * session home when one is configured. A sign-out in progress in a home is waited out before its account is read.
 */
export interface CodexAuthenticationHomes {
  /** Pinned at materialization, including any suffix the harness still needs to create. */
  readonly instanceHome: string;
  /** A login in progress cannot authorize a new verified observation. */
  readonly verificationGeneration: () => string | null;
  readonly readAccount: (signal: AbortSignal) => Promise<CodexAccountSummary>;
  readonly state: (signal: AbortSignal) => Promise<AgentAuthenticationState>;
  /** With a session home, the instance home's account cannot refuse readiness: each session's own home decides. */
  readonly readiness: (check: () => Promise<AgentProviderReadiness>, signal?: AbortSignal) => Promise<AgentProviderReadiness>;
  /** The configured session home, admitted only once Codex, in the session's directory, shows the route's account in it. */
  readonly sessionHome?: (input: CodexSessionInput) => Promise<CodexSessionHome>;
  readonly sessionBinding: (sessionId: string) => CodexSessionHomeBinding | undefined;
  /** A login owns the instance home until it releases it, after its process has closed. */
  readonly claimLogin: () => CodexHomeClaim;
  /** One sign-out per home: one already running there is joined, and a login there refuses it. */
  readonly signOut: (logout: (waiters: CodexCallWaiters<'logout'>) => Promise<AgentProviderOperationResult>, signal?: AbortSignal) => Promise<AgentProviderOperationResult> | 'held';
  readonly changed: () => void;
  /** Refused homes have no session process to own a failed release. The instance retries them. */
  readonly releaseOutstanding: () => Promise<void>;
  readonly dispose: () => void;
}

type HomeOwner =
  | Readonly<{ kind: 'login' }>
  | Readonly<{ kind: 'logout'; waiters: CodexCallWaiters<'logout'>; result: Promise<AgentProviderOperationResult>; done: Promise<void> }>;

interface HomeRecord {
  owner: HomeOwner | null;
  /** Taken anew by each login or sign-out that starts on the home. */
  generation: number;
  /** Taken anew whenever a login or sign-out may have changed the home's account. */
  revision: number;
  /** Open sessions whose process runs in the home; while any is open the record, and so its revision, stays. */
  sessions: number;
  readonly instances: Set<() => void>;
}

/** Process-wide, so instances that share a Codex home never sign it in and out at the same time. */
const HOMES = new Map<string, HomeRecord>();
/** Never repeats, so a home's record pruned and created again cannot reissue a mark. */
let marks = 0;

function canonicalHome(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    const parent = dirname(absolute);
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === absolute) return absolute;
    return join(canonicalHome(parent), basename(absolute));
  }
}

function homeRecord(home: string): HomeRecord {
  const existing = HOMES.get(home);
  if (existing) return existing;
  const record: HomeRecord = { owner: null, generation: ++marks, revision: ++marks, sessions: 0, instances: new Set() };
  HOMES.set(home, record);
  return record;
}

function prune(home: string, record: HomeRecord): void {
  if (record.owner === null && record.instances.size === 0 && record.sessions === 0 && HOMES.get(home) === record) {
    HOMES.delete(home);
  }
}

export { waitForCodexCaller as untilAborted };

/** Resolves once no sign-out is changing `home`. */
async function signedOutSettled(home: string, signal: AbortSignal | undefined): Promise<void> {
  for (let owner = HOMES.get(home)?.owner; owner?.kind === 'logout'; owner = HOMES.get(home)?.owner) {
    await waitForCodexCaller(owner.done, signal);
  }
}

async function refuseSessionHome(release: () => Promise<void>, error: Error): Promise<never> {
  try {
    await callCodexApplication(() => release());
  } catch (releaseError) {
    throw new AggregateError([error, releaseError], error.message);
  }
  throw error;
}

function refusedByAccount(readiness: AgentProviderReadiness): boolean {
  return readiness.status === 'missing_credentials' || readiness.reason?.code === 'codex_account_unknown';
}

/** Keep the provider's coverage notice even if bounding discarded the entire native error. */
function declaredCoverage(readiness: AgentProviderReadiness): AgentProviderReadiness {
  const data = codexRecord(readiness.diagnostics.data);
  const result = data.maskingMode === 'declared-only' ? readiness : createProviderReadiness({
    ...readiness,
    diagnostics: { maskingMode: 'declared-only', truncated: true, ...(data.authentication && { authentication: data.authentication }) },
  });
  markCodexProtocolFields(codexRecord(result.diagnostics.data), ['maskingMode']);
  return result;
}

export function createCodexAuthenticationHomes(input: CreateCodexAuthenticationHomesInput): CodexAuthenticationHomes {
  const home = canonicalHome(resolveCodexHome(input.env));
  const record = homeRecord(home);
  record.instances.add(input.onChanged);
  const notify = () => {
    record.revision = ++marks;
    for (const listener of [...record.instances]) listener();
  };

  const readInstanceHome = async (signal: AbortSignal): Promise<CodexAccountSummary> => {
    await signedOutSettled(home, signal);
    const revision = record.revision;
    const account = await input.readAccount({ env: input.env, signal });
    if (record.revision === revision) input.onAccount(account);
    return account;
  };
  /** Resolves the home's revision the admitting account belongs to; a refused home is released. */
  const admitSessionHome = async (opened: CodexSessionHome, session: CodexSessionInput, path: string, pinned: HomeRecord) => {
    if (input.authMode !== 'chatgpt') return pinned.revision;
    let account: CodexAccountSummary;
    let revision = pinned.revision;
    try {
      await signedOutSettled(path, session.signal);
      revision = pinned.revision;
      account = await input.readAccount({
        env: { ...input.env, CODEX_HOME: opened.path }, workingDirectory: session.workingDirectory, signal: session.signal,
      });
    } catch (error) {
      if (session.signal.aborted) return refuseSessionHome(opened.release, error instanceof Error ? error : new Error(String(error)));
      account = CODEX_ACCOUNT_UNKNOWN;
    }
    if (!codexRouteRefused(input.authMode, account)) return revision;
    return refuseSessionHome(opened.release, new Error(account.kind === 'signed_out' ? 'codex_login_required' : 'codex_account_unknown'));
  };
  const bindings = new Map<string, CodexSessionHomeBinding>();
  const outstanding = new Set<() => Promise<void>>();
  const configuredSessionHome = input.sessionHome;
  const sessionHome = configuredSessionHome === undefined ? undefined : async (session: CodexSessionInput) => {
    const provided = await callCodexApplication(() => configuredSessionHome(session));
    let attempt: Promise<void> | undefined;
    const release = () => {
      if (attempt) return attempt;
      outstanding.add(release);
      attempt = Promise.resolve().then(() => callCodexApplication(() => provided.release())).then(
        () => { outstanding.delete(release); },
        (error: unknown) => { attempt = undefined; throw error; },
      );
      return attempt;
    };
    let openedPath: string;
    let path: string;
    try {
      openedPath = provided.path;
      path = canonicalHome(openedPath);
    } catch {
      return refuseSessionHome(release, new Error('codex_session_home_invalid'));
    }
    const opened = { path: openedPath, release };
    if (input.requireInstanceHome && (path !== home || openedPath !== input.env.CODEX_HOME)) {
      return refuseSessionHome(opened.release, new Error('codex_verification_refused'));
    }
    const pinned = homeRecord(path);
    pinned.sessions += 1;
    const unpin = () => {
      pinned.sessions -= 1;
      prune(path, pinned);
    };
    let admitted: number;
    try {
      admitted = await admitSessionHome(opened, session, path, pinned);
    } catch (error) {
      unpin();
      throw error;
    }
    const binding: CodexSessionHomeBinding = Object.freeze({ instanceHome: path === home, admitted, revision: () => pinned.revision });
    bindings.set(session.sessionId, binding);
    let bound = true;
    return Object.freeze({
      path: openedPath,
      async release() {
        if (bound) {
          bound = false;
          if (bindings.get(session.sessionId) === binding) bindings.delete(session.sessionId);
          unpin();
        }
        await callCodexApplication(() => opened.release());
      },
    });
  };

  return Object.freeze({
    instanceHome: home,
    verificationGeneration: () => record.owner ? null : JSON.stringify([record.generation, record.revision]),
    readAccount: readInstanceHome,
    async state(signal: AbortSignal) {
      try {
        const account = await readInstanceHome(signal);
        return codexAuthenticationState(input.authMode, account, input.now().toISOString());
      } catch (error) {
        if (signal.aborted) throw error;
        return createAgentAuthenticationState(input.authMode === 'api_key' && codexApiKeyRefused(error)
          ? { status: 'unauthenticated', checkedAt: input.now().toISOString() }
          : { status: 'unknown', checkedAt: input.now().toISOString() });
      }
    },
    async readiness(check: () => Promise<AgentProviderReadiness>, signal?: AbortSignal) {
      signal?.throwIfAborted();
      await signedOutSettled(home, signal);
      signal?.throwIfAborted();
      // The probe answers every check, so an aborted caller only stops waiting for it.
      const readiness = await waitForCodexCaller(check(), signal);
      const sessionAccount = !input.requireInstanceHome && sessionHome !== undefined
        && input.authMode === 'chatgpt' && refusedByAccount(readiness);
      const { data } = readiness.diagnostics;
      const result = sessionAccount ? createProviderReadiness({
        status: 'ready',
        checkedAt: readiness.checkedAt,
        ...(readiness.version === undefined ? {} : { version: readiness.version }),
        diagnostics: {
          ...(typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {}),
          authentication: { route: 'harness_login', home: 'session' },
        },
      }) : readiness;
      return input.credentialDiscovery === 'declared-only' ? declaredCoverage(result) : result;
    },
    ...(sessionHome === undefined ? {} : { sessionHome }),
    sessionBinding: (sessionId: string) => bindings.get(sessionId),
    claimLogin(): CodexHomeClaim {
      if (record.owner !== null) return Object.freeze({ kind: 'held', by: record.owner.kind });
      const owner: HomeOwner = Object.freeze({ kind: 'login' });
      record.owner = owner;
      const generation = record.generation = ++marks;
      return Object.freeze({
        kind: 'claimed',
        release() {
          if (record.owner !== owner) return;
          record.owner = null;
          prune(home, record);
        },
        latest: () => HOMES.get(home)?.generation === generation,
      });
    },
    signOut(logout: (waiters: CodexCallWaiters<'logout'>) => Promise<AgentProviderOperationResult>, signal?: AbortSignal) {
      if (record.owner?.kind === 'logout') return record.owner.waiters.wait(record.owner.result, signal, { status: 'accepted' });
      if (record.owner !== null) return 'held';
      const done = Promise.withResolvers<void>();
      const result = Promise.withResolvers<AgentProviderOperationResult>();
      const waiters = createCodexCallWaiters('logout');
      const owner: HomeOwner = Object.freeze({ kind: 'logout', waiters, result: result.promise, done: done.promise });
      record.owner = owner;
      record.generation = ++marks;
      const receipt = waiters.wait(result.promise, signal, { status: 'accepted' });
      const run = async () => {
        let outcome: AgentProviderOperationResult;
        try {
          outcome = await logout(waiters);
        } finally {
          if (record.owner === owner) record.owner = null;
          prune(home, record);
          done.resolve();
        }
        if (outcome.status !== 'failed') notify();
        return outcome;
      };
      void run().then(result.resolve, result.reject);
      return receipt;
    },
    changed: notify,
    async releaseOutstanding() {
      const results = await Promise.allSettled([...outstanding].map((release) => release()));
      if (results.some((result) => result.status === 'rejected')) throw new Error('codex_session_home_release_failed');
    },
    dispose() {
      record.instances.delete(input.onChanged);
      prune(home, record);
    },
  });
}
