// ------------------------------------------------------------------------------------------------
//                authentication.ts - Cursor SDK login ownership, progress and sign-out
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseAgentIsoDateTime } from '@agen-ai/agent-protocol';
import { awaitSignal, createAbortScope } from '@agen-ai/provider-kit';
import {
  createAgentAuthenticationOutput,
  createAgentEvidenceOutput,
  type AgentAuthenticationState,
  type AgentProviderAuthentication,
  type AgentProviderAuthenticationStartInput,
  type AgentProviderOperationResult,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';
import { createCursorJoinedWrite } from './joinedWrite.js';
import { createCursorLoginAttempt, loginExpired, type CursorLoginOutcome } from './loginAttempt.js';
import { cursorKeyEnvironment } from './apiKeys.js';
import type { createCursorCredentialGuard } from './credentials.js';
import type { CursorDisplay } from './display.js';
import { CursorFailure, cursorError, record, type CursorNative } from './native.js';
import type { CursorCredentialRoute, CursorSdkModule } from './options.js';
import type { CursorPublishedText } from './textGuard.js';

type State = AgentAuthenticationState['status'];
type Attempt = ReturnType<typeof createCursorLoginAttempt>;
interface SigningOut {
  write: ReturnType<typeof createCursorJoinedWrite>;
  stopped: boolean;
  settled: Promise<AgentProviderOperationResult>;
}

const ownershipKey = Symbol.for('@agen-ai/provider-cursor/authentication-ownership');
const globals: typeof globalThis & { [ownershipKey]?: Map<string, symbol> } = globalThis;

function isLoginCancellation(cause: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  // Cursor reports poll cancellation as an authentication error. A request already minting its key
  // may still return its own answer after the poll's signal aborts.
  return cause === signal.reason || (cause instanceof Error && (cause.name === 'AbortError'
    || (cause.message === 'Login was cancelled.' && record(cause).code === 'unauthenticated')));
}

function canonicalPath(path: string): string {
  try { return realpathSync.native(path); }
  catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), path.slice(parent.length).replace(/^\//u, ''));
  }
}

function validatedStatus(value: unknown): State {
  const status = record(value);
  if (status.status === 'logged-out') return 'unauthenticated';
  if (status.status !== 'logged-in' || typeof status.backendUrl !== 'string') return 'unknown';
  const backend = process.env.CURSOR_BACKEND_URL ?? 'https://api2.cursor.sh';
  try {
    if (new URL(status.backendUrl).href !== new URL(backend).href) return 'unknown';
  } catch { return 'unknown'; }
  const expiry = status.apiKeyExpiresAtMs;
  if (expiry === undefined) return 'authenticated';
  if (typeof expiry !== 'number' || !Number.isFinite(expiry) || expiry <= 0) return 'unknown';
  return expiry > Date.now() ? 'authenticated' : 'unauthenticated';
}

export function createCursorAuthentication(input: {
  sdk?: CursorSdkModule;
  route: CursorCredentialRoute;
  loginKeyName?: string;
  native: CursorNative;
  display: CursorDisplay;
  credentialGuard: ReturnType<typeof createCursorCredentialGuard>;
}) {
  const { sdk, route, native, display, credentialGuard } = input;
  const owners = globals[ownershipKey] ??= new Map();
  const auth = sdk?.Cursor.auth;
  const authPath = () => resolve(sdk?.getDefaultSdkAuthPath?.() ?? join(homedir(), '.cursor', 'sdk', 'auth.json'));
  const home = canonicalPath(authPath());
  if (credentialGuard.ambient) credentialGuard.share(home);
  const instanceLifetime = new AbortController();
  const token = Symbol('cursor auth owner');
  let attempt: Attempt | undefined;
  let signingOut: SigningOut | undefined;

  const error = (code: string, message: string) => new CursorFailure(cursorError(code, message, 'authentication'));
  const failed = (code: string, message: string): AgentProviderOperationResult => ({ status: 'failed', error: error(code, message).error });

  function assertRoute(): void {
    const keys = route.keyEnvironment ?? cursorKeyEnvironment('exact');
    if (cursorKeyEnvironment(keys.rule).fingerprint !== keys.fingerprint || canonicalPath(authPath()) !== home) {
      throw error('cursor_authentication_route_changed', 'The Cursor credential route changed after materialization.');
    }
  }

  async function status(signal?: AbortSignal): Promise<State> {
    assertRoute();
    if (route.kind !== 'stored_login') return route.apiKey ? 'authenticated' : 'unauthenticated';
    if (!auth) return 'unknown';
    const operation = native.call('authentication status', () => auth.status(), signal);
    return validatedStatus(await (signal ? awaitSignal({ operation, signal }) : operation));
  }

  async function withReadSignal<T>(callerSignal: AbortSignal | undefined, read: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!callerSignal) return read(instanceLifetime.signal);
    const scope = createAbortScope({ ownerSignal: instanceLifetime.signal, callerSignal });
    try { return await read(scope.signal); }
    finally { scope.dispose(); }
  }

  function start(startInput: AgentProviderAuthenticationStartInput): AsyncIterable<AgentProviderOutput> {
    const loginId = randomUUID();
    const current = createCursorLoginAttempt(startInput, loginId);
    const { signal, write } = current;
    const output = (url?: CursorPublishedText) =>
      createAgentAuthenticationOutput({
        attemptId: current.attemptId, providerLoginId: loginId, status: 'awaiting_user', occurredAt: new Date().toISOString(),
        ...(url ? { verificationUrl: url.text, interaction: { kind: 'browser', url: url.text } } : {}),
      });

    const canStart = auth && route.kind === 'stored_login' && !instanceLifetime.signal.aborted
      && !owners.has(home) && !attempt && !signingOut && startInput.flow === 'browser';
    if (canStart && !signal.aborted) {
      owners.set(home, token);
      attempt = current;
    }

    const canceled = (cause: unknown) => isLoginCancellation(cause, signal);
    async function run(): Promise<CursorLoginOutcome> {
      try {
        if (!canStart) throw error('cursor_login_unavailable', 'Cursor browser login is unavailable for this instance or already in progress.');
        signal.throwIfAborted();
        await credentialGuard.refreshMcpCredentials([], signal);
        if (signal.aborted) throw error('cursor_login_aborted', 'Cursor login was aborted.');
        const before = await status(signal);
        if (before !== 'unauthenticated') throw error('cursor_login_state_conflict', 'Cursor login requires a confirmed signed-out state.');
        assertRoute();
        let shown = false;
        let refusedUrl = false;
        function publishUrl(url: string) {
          if (shown || signal.aborted) return;
          try {
            const visible = display.isProtectedIdentifier(url) ? undefined : display.nativeField(url, { limit: 2_048 });
            if (visible) {
              current.publish(output(visible));
              shown = true;
              return;
            }
          } catch {
            // The runtime also validates the shape of the optional URL.
          }
          if (refusedUrl) return;
          refusedUrl = true;
          current.publish(output());
          const code = 'cursor_login_url_private';
          native.diagnostic(code);
          current.publish(createAgentEvidenceOutput({ category: 'diagnostic', source: 'cursor.authentication',
            data: { code, message: 'Cursor supplied a login URL that cannot be displayed.' } }));
        }
        signal.throwIfAborted();
        // The attempt settles by Cursor's answer, also after its own cancellation: Cursor's login
        // honours its signal while it polls, but mints the key after the poll without it.
        await native.dispatch('login', 'auth.login', async () => {
          const result = await auth.login({
            openBrowser: false, signal,
            ...(input.loginKeyName === undefined ? {} : { apiKeyName: input.loginKeyName }),
            onLoginUrl: publishUrl,
          });
          if (credentialGuard.ambient) credentialGuard.recordLoginKey(result.apiKey);
        }, write, { isCancellation: canceled, outcome: current.done.then(({ status }) => status) });
        return { status: 'completed' };
      } catch (cause) {
        if (canStart && signal.aborted && (!write.dispatched || canceled(cause))) {
          return { status: signal.reason === loginExpired ? 'expired' : 'canceled' };
        }
        const failure = native.failure(cause, 'login');
        return { status: 'failed', error: failure.error };
      }
    }

    void run().then(outcome => {
      if (attempt === current) {
        attempt = undefined;
        if (owners.get(home) === token) owners.delete(home);
      }
      current.finish(outcome);
    });
    return current.outputs;
  }

  const authentication: AgentProviderAuthentication = auth && route.kind === 'stored_login' ? {
    kind: 'supported', start,
    // A cancel waits for the attempt's own settlement; its own abort ends only its wait, and Cursor's
    // login, if sent, then reports its outcome when it settles.
    cancel({ attemptId, providerLoginId, reason, signal }) {
      if (signal?.aborted) return { status: 'canceled' };
      const current = attempt;
      if (!current || current.attemptId !== attemptId || (providerLoginId !== undefined && current.providerLoginId !== providerLoginId)) {
        return failed('cursor_login_unknown', 'The Cursor login attempt is inactive or unknown.');
      }
      const receipt = current.write.wait(current.cancelSettled, { signal, consume: false });
      current.stop(reason === 'timeout' ? loginExpired : undefined);
      return receipt;
    },
    signOut,
  } : { kind: 'unsupported' };

  function signOut(input?: { signal?: AbortSignal }): Promise<AgentProviderOperationResult> | AgentProviderOperationResult {
    if (input?.signal?.aborted) return { status: 'canceled' };
    if (signingOut?.stopped) {
      const previous = signingOut;
      const signal = input?.signal;
      const released = signal ? awaitSignal({ operation: previous.settled, signal }) : previous.settled;
      return released.then(() => signOut(input), (): AgentProviderOperationResult => ({ status: 'canceled' }));
    }
    if (!signingOut) {
      if (owners.has(home) || instanceLifetime.signal.aborted) {
        return failed('cursor_logout_unavailable', 'Cursor sign-out is unavailable while another account operation owns its store.');
      }
      signingOut = startSignOut();
    }
    const current = signingOut;
    return current.write.wait(current.settled, { signal: input?.signal, onDeparture() {
      if (!current.write.dispatched && !current.write.waiting) {
        current.stopped = true;
        current.write.unsent({ status: 'canceled' });
      }
    } });
  }

  function startSignOut(): SigningOut {
    owners.set(home, token);
    const write = createCursorJoinedWrite();
    const read = () => withReadSignal(undefined, status).catch((): State => 'unknown');
    const settled = Promise.resolve().then(async (): Promise<AgentProviderOperationResult> => {
      try {
        if (current.stopped) return { status: 'canceled' };
        const before = await withReadSignal(undefined, status);
        if (current.stopped) return { status: 'canceled' };
        if (before === 'unknown') return failed('cursor_logout_account_unknown', 'Cursor did not confirm the account this instance uses.');
        if (before === 'unauthenticated') return { status: 'completed' };
        assertRoute();
        // A refusal settles this write. Another caller can change the store before a read-back.
        await native.dispatch('logout', 'auth.logout', () => auth!.logout(), write);
        return { status: await read() === 'unauthenticated' ? 'completed' : 'accepted' };
      } catch (cause) {
        if (!write.dispatched && instanceLifetime.signal.aborted) return { status: 'canceled' };
        return { status: 'failed', error: native.failure(cause, 'logout').error };
      } finally {
        owners.delete(home);
        if (signingOut === current) signingOut = undefined;
      }
    });
    const current: SigningOut = { write, stopped: false, settled };
    return current;
  }

  return {
    authentication, assertRoute, status, withReadSignal,
    // Controlled launches require the SDK's own store path and no concurrent login or logout.
    // The canonical home identifies the owner. Cursor also checks the final path itself with lstat.
    controlLoginPath() {
      if (route.kind !== 'stored_login' || !auth || owners.has(home)) return undefined;
      const path = sdk?.getDefaultSdkAuthPath?.();
      if (!path || canonicalPath(resolve(path)) !== home) return undefined;
      return resolve(path);
    },
    /** A verified launch compares private identity around each catalog read. Never publish it. */
    async loginIdentity(signal: AbortSignal) {
      assertRoute();
      if (route.kind !== 'stored_login' || !auth) return undefined;
      const operation = native.call('authentication status', () => auth.status(), signal);
      const result = await awaitSignal({ operation, signal });
      signal.throwIfAborted();
      // Read each field once. SDK email and expiry are optional and supplement the host's account revision.
      const { status, backendUrl, email, apiKeyExpiresAtMs } = record(result);
      if (status !== 'logged-in' || typeof backendUrl !== 'string'
        || validatedStatus({ status, backendUrl, apiKeyExpiresAtMs }) !== 'authenticated') return undefined;
      if (email !== undefined && (typeof email !== 'string' || !email || email.length > 1024
        || email.trim() !== email || /[\u0000-\u001F\u007F-\u009F]/u.test(email))) return undefined;
      if (apiKeyExpiresAtMs !== undefined && (typeof apiKeyExpiresAtMs !== 'number'
        || !Number.isSafeInteger(apiKeyExpiresAtMs))) return undefined;
      return { backendUrl, email, apiKeyExpiresAtMs };
    },
    read: (signal?: AbortSignal): Promise<AgentAuthenticationState> => withReadSignal(signal, async (currentSignal) => {
      currentSignal.throwIfAborted();
      let checked: State;
      try { checked = await status(currentSignal); }
      catch (cause) { currentSignal.throwIfAborted(); native.failure(cause, 'authentication status'); checked = 'unknown'; }
      return {
        checkedAt: parseAgentIsoDateTime(new Date().toISOString()), status: checked,
        ...(checked === 'authenticated' ? { method: route.kind === 'stored_login' ? 'harness_login' : 'api_key' } : {}),
      };
    }),
    async dispose() {
      instanceLifetime.abort();
      attempt?.stop();
      await Promise.all([attempt?.done, signingOut?.settled]);
    },
  };
}

export type CursorAuthentication = ReturnType<typeof createCursorAuthentication>;
