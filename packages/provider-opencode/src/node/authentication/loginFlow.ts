// ------------------------------------------------------------------------------------------------
//                loginFlow.ts - OpenCode's own provider logins through the runtime port (D32, MS009-D12)
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import { AGENT_AUTHENTICATION_METHOD_LABEL_MAX_LENGTH as METHOD_LABEL_MAX } from '@agen-ai/agent-runtime';
import {
  createAgentAuthenticationOutput,
  type AgentProviderAuthentication,
  type AgentProviderAuthenticationCancelInput,
  type AgentProviderAuthenticationStartInput,
  type AgentProviderOutput,
  type AgentProviderOperationResult,
} from '@agen-ai/agent-runtime';

import { guardAuthenticationProgress } from '../credentialFields.js';
import { reasonDiagnostic, type OpenCodeFailureReporter } from '../diagnostics.js';
import type { OpenCodeDisplay } from '../displayText.js';
import { openCodeFittedOf, openCodeHoldFitted, openCodeSettleDraft, type OpenCodeDraft } from '../fittedPositions.js';
import { openCodeCallerStream, openCodeCallerWait, OpenCodeWriteCallers } from '../joinedCalls.js';
import type { OpenCodeServer } from '../nativeServer.js';
import type { OpenCodeServerConnection } from '../serverConnection.js';
import { OpenCodeTransportError } from '../transport/client.js';
import { openCodeAuthStore } from './authStore.js';
import { readOpenCodeIntegrationAccounts, readOpenCodeIntegrations, type OpenCodeAccountIdentity, type OpenCodeLoginMethod } from './connections.js';
import { createOpenCodeLoginAttempt, readOpenCodeProcess, reportOpenCodeLoginUnread, type OpenCodeLoginAttempt,
  type OpenCodeLoginSettlement } from './loginAttempt.js';
import { OpenCodeLoginError, startOpenCodeOAuth } from './oauthAttempt.js';

export interface OpenCodeLoginFlowInput {
  readonly connection: OpenCodeServerConnection;
  readonly directory: () => Promise<string>;
  readonly listMethods: (signal?: AbortSignal, refresh?: boolean) => Promise<readonly OpenCodeLoginMethod[]>;
  readonly display: OpenCodeDisplay;
  /** The application's diagnostic sink: a login id left out of a published progress is reported there, never silently. */
  readonly failures: OpenCodeFailureReporter;
  /** Invalidate observations at native settlement. Only a confirmed account replaces the login binding. */
  readonly settleAccounts: (account?: OpenCodeAccountIdentity) => number;
  readonly refreshAfterLogin: (server: OpenCodeServer, login: Extract<OpenCodeLoginSettlement, { kind: 'complete' }>) => Promise<void>;
  readonly loginTimeoutMs: number;
  readonly pollIntervalMs: number;
  readonly now: () => Date;
}

type Status = 'awaiting_user' | 'completed' | 'failed' | 'canceled' | 'expired';
type Extra = Omit<Parameters<typeof createAgentAuthenticationOutput>[0], 'attemptId' | 'status' | 'occurredAt'>;

const REFUSALS = Object.freeze({
  opencode_login_in_progress: 'Another OpenCode login is in progress.',
  opencode_sign_out_in_progress: 'An OpenCode sign-out has not finished; sign out again first.',
});
/** The errors OpenCode 2.2.5 declares for an OAuth start (400, 401, 404): it created no attempt. */
const REFUSED_START = new Set(['invalid_request', 'unauthorized', 'not_found', 'conflict']);

function chosenMethod(methods: readonly OpenCodeLoginMethod[], request: AgentProviderAuthenticationStartInput) {
  const matches = methods.filter((method) => method.flow === request.flow
    && (request.methodId === undefined || method.methodId === request.methodId));
  return matches.length === 1 ? matches[0] : undefined;
}

function loginError(code: string, message: string): AgentError {
  return Object.freeze({ category: 'authentication', code, message, recovery: Object.freeze({ kind: 'user_action', action: 'authenticate' }) });
}

const abortReason = (request: AgentProviderAuthenticationStartInput): unknown =>
  request.signal?.reason ?? new DOMException('The login was aborted.', 'AbortError');

/** What a cancel of an attempt that already ended returns: `completed` if OpenCode saved the account. */
const endedAs = (settlement: OpenCodeLoginSettlement) => (settlement.kind === 'complete' ? 'completed' as const : 'canceled' as const);

/**
 * Lists, starts, follows and cancels OpenCode's own OAuth logins through the integration API that `opencode auth login`
 * and `/connect` use. OpenCode performs and stores the login; the provider never reads or forwards a token. Every start,
 * cancel and disposal goes through the auth store's owner, which one login or sign-out holds at a time across every
 * instance on that store; an attempt holds it until OpenCode settles it (`loginAttempt.ts`).
 */
export function createOpenCodeLoginFlow(input: OpenCodeLoginFlowInput): Readonly<{
  authentication: Extract<AgentProviderAuthentication, { kind: 'supported' }>;
  dispose: () => Promise<void>;
  observeDisposal: (signal: AbortSignal) => () => void;
}> {
  const store = openCodeAuthStore(input.connection.authStore);
  const owner = Symbol('opencode-login');
  const cleanupCallers = new OpenCodeWriteCallers();
  const used = new Set<string>();
  const canceledBeforeStart = new Set<string>();
  const attempts = new Map<string, {
    attempt: OpenCodeLoginAttempt;
    entered: boolean;
    delivered: boolean;
    canceledBeforeRead: boolean;
  }>();
  /** How each attempt OpenCode settled ended, kept once its iterator is gone. */
  const ended = new Map<string, 'completed' | 'canceled'>();
  let disposed = false;
  const unread = (attempt: OpenCodeLoginAttempt, output: AgentProviderOutput) => reportOpenCodeLoginUnread(input.failures, attempt, output);

  /** Follows OpenCode until it settles the attempt; after an abort, an unsettled round ends the iterator and the store keeps the claim. */
  async function follow(attempt: OpenCodeLoginAttempt, request: AgentProviderAuthenticationStartInput): Promise<OpenCodeLoginSettlement> {
    for (;;) {
      const settlement = attempt.ending() ? await attempt.settle() : await attempt.poll();
      if (settlement) return settlement;
      if (attempt.ending() === 'aborted') throw abortReason(request);
      await attempt.nap(input.pollIntervalMs);
    }
  }

  async function* run(attempt: OpenCodeLoginAttempt, method: OpenCodeLoginMethod, request: AgentProviderAuthenticationStartInput,
    writeOwner: OpenCodeWriteCallers):
    AsyncGenerator<AgentProviderOutput, AgentProviderOutput> {
    const progress = (status: Status, extra: OpenCodeDraft<Extra> = {}) => {
      const guarded = guardAuthenticationProgress(input.display.credentials, openCodeSettleDraft<Extra>(extra).value);
      if (extra.providerLoginId !== undefined && guarded.providerLoginId === undefined) {
        input.failures.report({ reasonCode: 'opencode_login_id_withheld', diagnostics: async () => reasonDiagnostic('opencode_login_id_withheld') });
      }
      const output = createAgentAuthenticationOutput({ attemptId: attempt.attemptId, status, occurredAt: input.now().toISOString(), ...guarded });
      openCodeHoldFitted(output.progress, openCodeFittedOf(guarded));
      return output;
    };
    const failed = (code: string, message: string) => progress('failed', { error: loginError(code, message) });
    const deadline = Math.min(request.deadlineAt ? Date.parse(request.deadlineAt) : Infinity, Date.now() + input.loginTimeoutMs);
    // Only marks the attempt expired for its next read: a reader held at its prompt, then canceled or disposed, never
    // resumes the generator that would clear it.
    const timer = setTimeout(() => attempt.end('expired'), Math.max(0, deadline - Date.now()));
    timer.unref();
    // A terminal decision made during preflight takes precedence over the response that arrived later.
    let preflight = true;
    const preflightEnd = () => {
      if (Date.now() >= deadline) attempt.end('expired');
      const ending = attempt.ending();
      if (ending === 'aborted') throw abortReason(request);
      return ending ? progress(ending) : undefined;
    };
    const aborted = () => attempt.end('aborted');
    request.signal?.addEventListener('abort', aborted, { once: true });
    try {
      const server = await input.connection.launcher(await input.directory(), `login:${attempt.attemptId}`)({ onEvent: () => undefined });
      attempt.hold(server);
      const afterLaunch = preflightEnd();
      if (afterLaunch) return afterLaunch;
      const listed = await readOpenCodeIntegrations(server.client, input.display);
      const afterList = preflightEnd();
      if (afterList) return afterList;
      if (listed.methodsTruncated || chosenMethod(listed.methods, request)?.methodId !== method.methodId
        || listed.integrations.filter((id) => id === method.integrationId).length !== 1) {
        return failed('opencode_login_method_unavailable', 'OpenCode no longer offers this login.');
      }
      const current = await readOpenCodeIntegrationAccounts(server.client, method.integrationId, {
        method, implicit: request.methodId === undefined,
      }).catch(() => undefined);
      const afterDetail = preflightEnd();
      if (afterDetail) return afterDetail;
      if (!current) return failed('opencode_login_method_unavailable', 'OpenCode could not confirm the selected login method.');
      const before = new Set(current.accounts.map((account) => account.id));
      const process = server.owned ? undefined : await readOpenCodeProcess(server.client);
      const beforeStart = preflightEnd();
      if (beforeStart) return beforeStart;
      attempt.asking(method, before, process);
      preflight = false;
      let opened: Awaited<ReturnType<typeof startOpenCodeOAuth>>;
      try {
        opened = await startOpenCodeOAuth(server.client, method, writeOwner, server.owned ? undefined : attempt.concluded, request.signal);
      } catch (error) {
        if (error instanceof OpenCodeTransportError && REFUSED_START.has(error.category)) attempt.refused();
        else {
          attempt.startUnanswered();
          if (!await attempt.settle()) throw new OpenCodeLoginError('opencode_login_start_unconfirmed');
        }
        if (request.signal?.aborted) throw abortReason(request);
        if (attempt.ending() === 'canceled') return progress('canceled');
        return failed('opencode_login_failed', 'The OpenCode login could not be started.');
      }
      attempt.started(opened.attemptId);
      if (opened.kind === 'unusable') {
        attempt.end('canceled');
        await follow(attempt, request);
        return failed('opencode_login_method_unavailable',
          'This OpenCode login needs input typed into OpenCode; finish it with `opencode auth login` or `/connect`.');
      }
      if (!attempt.ending()) {
        // OpenCode's URL and code are raw: each through the fitter, never the policy (they are opened and typed as written).
        const { settleValue } = input.display.credentials;
        const url = settleValue(opened.verificationUrl);
        const code = opened.userCode ? settleValue(opened.userCode) : undefined;
        const interaction = opened.interaction.kind === 'device_code' ? { kind: 'device_code' as const, verificationUrl: url, userCode: code ?? settleValue(opened.interaction.userCode) }
          : opened.interaction.kind === 'browser' ? { kind: 'browser' as const, url } : opened.interaction;
        yield progress('awaiting_user', { providerLoginId: opened.attemptId, verificationUrl: url,
          ...(code ? { userCode: code } : {}), interaction,
          ...(opened.expiresAt || Number.isFinite(deadline)
            ? { expiresAt: new Date(Math.min(opened.expiresAt ? Date.parse(opened.expiresAt) : Infinity, deadline)).toISOString() } : {}) });
      }
      const settlement = await follow(attempt, request);
      const ending = attempt.ending();
      if (settlement.kind === 'complete') {
        await input.refreshAfterLogin(server, settlement).catch(() => undefined);
        return progress('completed', { accountLabel: input.display.text(settlement.label, 200, 'authentication.account') ?? method.integrationId });
      }
      if (settlement.kind === 'canceled') {
        if (ending === 'aborted') throw abortReason(request);
        return progress(ending === 'expired' ? 'expired' : 'canceled');
      }
      if (settlement.kind === 'lost') return failed('opencode_login_attempt_lost', 'OpenCode no longer holds this login attempt.');
      if (settlement.kind === 'expired') return progress('expired');
      if (settlement.kind === 'failed') return failed('opencode_login_failed', 'OpenCode reported that the login failed.');
      return failed('opencode_login_unconfirmed', 'OpenCode could not identify one new OAuth account for this login.');
    } catch (error) {
      // A rejected lookup skips the checks above. After dispatch only native settlement can end the attempt.
      if (preflight) {
        const ended = preflightEnd();
        if (ended) return ended;
      }
      const ending = attempt.ending();
      if (request.signal?.aborted || ending === 'aborted' || attempt.state() === 'held') throw error;
      return ending && attempt.state() === 'none' ? progress(ending)
        : failed('opencode_login_failed', 'The OpenCode login could not be started or followed.');
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', aborted);
    }
  }

  function start(request: AgentProviderAuthenticationStartInput): AsyncIterable<AgentProviderOutput> {
    const { attemptId, signal } = request;
    const refuse = (code: string, message: string) => createAgentAuthenticationOutput({
      attemptId, status: 'failed', occurredAt: input.now().toISOString(), error: loginError(code, message) });
    if (signal?.aborted || disposed || used.has(attemptId) || canceledBeforeStart.delete(attemptId)) {
      return (async function* () {
        signal?.throwIfAborted();
        if (disposed) yield refuse('opencode_login_unavailable', 'The OpenCode instance is disposed.');
        else if (used.has(attemptId)) yield refuse('opencode_login_attempt_reused', 'This login attempt id was already used.');
        else used.add(attemptId);
      })();
    }
    used.add(attemptId);
    const callers = new OpenCodeWriteCallers();
    callers.include(cleanupCallers);
    const leave = callers.wait();
    const attempt = createOpenCodeLoginAttempt({ attemptId, owner, mode: input.connection.mode, reader: callers, settleAccounts: input.settleAccounts,
      reconnect: async () => input.connection.launcher(await input.directory(), `login:${attemptId}`)({ onEvent: () => undefined }) });
    const entry = { attempt, entered: false, delivered: false, canceledBeforeRead: false };
    attempts.set(attemptId, entry);
    const stream = (async function* () {
      entry.entered = true;
      try {
        if (entry.canceledBeforeRead) return;
        const admitted = await store.claimLogin(attempt.claim);
        let terminal: AgentProviderOutput;
        if (admitted !== 'claimed') terminal = refuse(admitted, REFUSALS[admitted]);
        else {
          try {
            const methods = attempt.ending() ? [] : await input.listMethods(signal).catch(() => []);
            const method = chosenMethod(methods, request);
            const ending = attempt.ending();
            signal?.throwIfAborted();
            if (ending === 'aborted') throw abortReason(request);
            if (ending) terminal = createAgentAuthenticationOutput({ attemptId, status: ending, occurredAt: input.now().toISOString() });
            else if (!method) {
              terminal = refuse('opencode_login_method_unavailable', request.methodId === undefined
                ? 'Choose one of the OpenCode login methods for this flow.' : 'OpenCode does not offer this login method for this flow.');
            } else terminal = yield* run(attempt, method, request, callers);
          } finally {
            await attempt.close();
            if (attempt.settlement()) store.releaseLogin(attempt.claim);
          }
        }
        if (signal?.aborted) unread(attempt, terminal);
        signal?.throwIfAborted();
        entry.delivered = true;
        yield terminal;
      } finally {
        const settlement = attempt.settlement();
        if (settlement) ended.set(attemptId, endedAs(settlement));
        attempts.delete(attemptId);
      }
    })();
    return openCodeCallerStream(stream, signal, leave, {
      onLeave() {
        if (!entry.entered) attempts.delete(attemptId);
        else if (!entry.delivered) attempt.end('aborted');
      },
      onUnread: (output) => unread(attempt, output),
    });
  }

  return Object.freeze({
    authentication: Object.freeze({
      kind: 'supported' as const,
      start,
      listMethods: (options: { signal?: AbortSignal } = {}) => openCodeCallerWait(input.listMethods(options.signal, true), options.signal)
        .then((methods) => methods.map(({ methodId, label, flow }) =>
          Object.freeze({ methodId, label: (input.display.excerpt(label, METHOD_LABEL_MAX, 'single_line') ?? label).text, flow }))),
      // The cancel is the attempt's, which the auth store owns: the caller's abort ends only its own wait. Its receipt is the
      // cancel's own result, separate from the attempt's outcome, which its reader still receives once, or one report.
      async cancel({ attemptId, signal }: AgentProviderAuthenticationCancelInput): Promise<AgentProviderOperationResult> {
        signal?.throwIfAborted();
        const entry = attempts.get(attemptId);
        const settled = entry ? entry.attempt.settlement() : undefined;
        const outcome = settled ? endedAs(settled) : entry ? undefined : ended.get(attemptId);
        if (outcome) return { status: outcome };
        if (entry && !entry.entered) {
          entry.canceledBeforeRead = true;
          entry.attempt.end('canceled');
          return { status: 'canceled' };
        }
        // The validating adapter can defer start until the first pull. An earlier cancel still owns that outcome.
        if (!entry && !used.has(attemptId)) {
          canceledBeforeStart.add(attemptId);
          return { status: 'canceled' };
        }
        entry?.attempt.end('canceled');
        return openCodeCallerWait<AgentProviderOperationResult>(store.cancelLogin(owner, attemptId, signal), signal, () => ({ status: 'accepted' }));
      },
    }),
    observeDisposal: () => cleanupCallers.observation(),
    /** Cancels this instance's logins natively; an attempt OpenCode has not settled stays with the auth store's owner. */
    async dispose() {
      disposed = true;
      await Promise.all([...attempts.values()].map(async ({ attempt }) => {
        attempt.end('aborted');
        await attempt.close();
      }));
    },
  });
}
