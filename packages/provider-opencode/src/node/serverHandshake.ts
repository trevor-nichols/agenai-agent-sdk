// ------------------------------------------------------------------------------------------------
//                serverHandshake.ts - Connecting to one `opencode serve`: its info, first reads and event stream - Dependencies: transport, events
// ------------------------------------------------------------------------------------------------

import { setTimeout as delay } from 'node:timers/promises';

import { openCodeAdvertisedRoutes } from './advertisement.js';
import { OPENCODE_FAILURE_EXIT_WAIT_MS, OPENCODE_REQUEST_TIMEOUT_MS } from './constants.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { OpenCodeServerError } from './diagnostics.js';
import { openOpenCodeEventStream, type OpenCodeEventSink, type OpenCodeEventStream } from './events/stream.js';
import { OPENCODE_EXIT_GRACE_MS } from './exitGrace.js';
import { OpenCodeProcessError } from './nativeProcess.js';
import type { OpenCodeServerReporting, OpenCodeServerTransport } from './nativeServer.js';
import { createOpenCodeReadBudget, openCodeBudgetedClient, openCodeBudgetSignal, type OpenCodeReadBudget } from './readBudget.js';
import { OPENCODE_SAVED_ACCOUNTS_ROUTE, type OpenCodeSavedAccountsReads } from './savedAccounts.js';
import { openCodeUnreachable, OpenCodeTransportError, type OpenCodeHttpClient } from './transport/client.js';
import { openCodeVersionFromOutput } from './version.js';

export type OpenCodeHolding = ReturnType<OpenCodeCredentialGuard['holding']>;
/** For a server with no credential set: nothing waits. */
export const OPENCODE_NOT_HOLDING: OpenCodeHolding = Object.freeze({ sending: () => undefined, done: (_finished?: boolean) => undefined, settled: Promise.resolve() });

/**
 * A server's wait for its first reads. A start that fails `release`s it: at once if the reads were never sent, else when
 * they settle (within their budget), so what they teach still reaches the stderr held meanwhile.
 */
export function openCodeLearningHold(hold: OpenCodeHolding): OpenCodeHolding & Readonly<{ release: () => void }> {
  let sent = false;
  return Object.freeze({ ...hold, sending: (withinMs?: number) => { sent = true; hold.sending(withinMs); }, release: () => { if (!sent) hold.done(); } });
}

/** Reads of OpenCode's integration catalog, configuration, providers and saved accounts at connect; the credential set learns from them. */
const CREDENTIAL_ROUTE_ATTEMPTS = 3;
const CREDENTIAL_ROUTE_RETRY_MS = 100;

/** Settles when `promise` does, or after `milliseconds`, whichever is first. */
export function waitAtMost(promise: Promise<unknown>, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    void promise.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}

/**
 * One of OpenCode's credential routes (its integration catalog, its configuration), read for this connection's directory
 * with retries; the client teaches the credential set what the answer names, and tells `learned` whether every file a
 * configuration names was read. False when OpenCode never answered, and undefined when the server was stopped first
 * (`signal`, which also ends a retry's wait). The caller holds output for the whole read, bounded from when it is sent
 * (a server's start, a refresh), so a retry never holds it past the bound again.
 */
export async function readOpenCodeCredentialRoute(client: Pick<OpenCodeHttpClient, 'request'>, path: string,
  signal?: AbortSignal, learned?: (complete: boolean) => void, openingReport?: true): Promise<boolean | undefined> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await client.request({ operation: 'server.credential_routes', method: 'GET', path, located: true, holdsOutput: false,
        ...(signal ? { signal } : {}), ...(learned ? { learned } : {}), ...(openingReport ? { openingReport } : {}) });
      return true;
    } catch (error) {
      if (error instanceof OpenCodeTransportError && error.category === 'canceled' || signal?.aborted) return undefined;
      // An OpenCode without the route gives no report of its providers: the configuration's own routes decide.
      if (path === '/api/provider' && error instanceof OpenCodeTransportError && error.category === 'not_found') return true;
      if (attempt === CREDENTIAL_ROUTE_ATTEMPTS) return false;
      await delay(CREDENTIAL_ROUTE_RETRY_MS * attempt, undefined, signal ? { signal } : {}).catch(() => undefined);
      if (signal?.aborted) return undefined;
    }
  }
}

/**
 * One read of OpenCode's saved accounts, with the credential routes' retries; the client hands the answer to the
 * guard, which keeps only its key material in the instance's credential set. A read that fails or runs past its budget
 * leaves them untraced until a later one finishes; one cut short with its server (undefined) judges nothing.
 */
export async function readOpenCodeSavedAccounts(client: Pick<OpenCodeHttpClient, 'request'>, reads: OpenCodeSavedAccountsReads | undefined,
  signal?: AbortSignal): Promise<boolean | undefined> {
  const settle = reads?.savedAccountsRead();
  const read = await readOpenCodeCredentialRoute(client, OPENCODE_SAVED_ACCOUNTS_ROUTE, signal);
  if (read !== undefined) settle?.(read);
  return read;
}

/**
 * `work`, unless one of `signals` aborts first (the instance disposed, the session closed, the start interrupted or its
 * caller's abort): a start's step then ends at once with `opencode_server_start_aborted`, whatever it waited for.
 */
export async function untilOpenCodeStartAborted<T>(work: Promise<T>, signals: readonly (AbortSignal | undefined)[]): Promise<T> {
  const ended = Promise.withResolvers<never>();
  const end = () => ended.reject(new OpenCodeServerError('opencode_server_start_aborted'));
  for (const signal of signals) signal?.addEventListener('abort', end, { once: true });
  try {
    if (signals.some((signal) => signal?.aborted)) end();
    return await Promise.race([work, ended.promise]);
  } finally {
    for (const signal of signals) signal?.removeEventListener('abort', end);
  }
}

/** Whether OpenCode gives no HTTP answer at all to `/api/info`, as when its process is exiting; never asked once it is stopped. */
async function openCodeGone(client: Pick<OpenCodeHttpClient, 'request'>, closed: AbortSignal): Promise<boolean> {
  if (closed.aborted) return false;
  return client.request({ operation: 'server.info', method: 'GET', path: '/api/info', timeoutMs: OPENCODE_EXIT_GRACE_MS, signal: closed })
    .then(() => false, openCodeUnreachable);
}

export function openCodeFailureReason(error: unknown, fallback: string): string {
  return error instanceof OpenCodeProcessError || error instanceof OpenCodeTransportError || error instanceof OpenCodeServerError
    ? error.reasonCode : fallback;
}

/**
 * Opens the event stream and reads `/api/info`; a server without OpenCode 2's API fails `opencode_api_unavailable`.
 * Only the record is required: a version OpenCode leaves out is unknown, never a refusal.
 */
export async function connectOpenCodeHandshake(input: OpenCodeServerTransport & OpenCodeServerReporting & {
  readonly client: OpenCodeHttpClient;
  readonly onEvent: OpenCodeEventSink;
  readonly fail: (reasonCode: string) => void;
  readonly failure: Promise<OpenCodeServerError>;
  readonly exited?: Promise<unknown>;
  readonly signal?: AbortSignal;
  /** Output waits for the server's first reads: bounded from when they are sent, ended when they answer. */
  readonly learning: OpenCodeHolding;
  readonly closed: AbortSignal;
}): Promise<Readonly<{ stream: OpenCodeEventStream; version: string | undefined; budget: OpenCodeReadBudget }>> {
  // The native operation's own read: OpenCode's ordinary request timeout, never the learning reads' budget.
  const info = await input.client.request<unknown>({
    operation: 'server.info', method: 'GET', path: '/api/info', ...(input.signal ? { signal: input.signal } : {}),
  }).catch((error: unknown) => {
    const unreachable = error instanceof OpenCodeTransportError && ['unavailable', 'timeout'].includes(error.category);
    throw new OpenCodeServerError(unreachable ? 'opencode_server_unreachable' : error instanceof OpenCodeTransportError
      && error.category === 'unauthorized' ? 'opencode_server_unauthorized' : 'opencode_api_unavailable');
  });
  if (!info || typeof info !== 'object' || Array.isArray(info)) throw new OpenCodeServerError('opencode_api_unavailable');
  const { version } = info as Record<string, unknown>;
  // The provider's learning reads share one budget, counted from the first of them, retries included.
  const budget = createOpenCodeReadBudget(input.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS);
  const reads = openCodeBudgetedClient(input.client, budget);
  // The client teaches the instance's credential set the variables and fields these name. Output and the opening
  // (`learned`) wait for them, within the budget; the stream does not. OpenCode's own document only adds to the generated
  // identifiers, so nothing waits for it, but one that fails or answers after the budget says so.
  const document = openCodeBudgetSignal(budget, input.closed);
  void Promise.race([openCodeAdvertisedRoutes(input.client).then((routes) => routes !== undefined),
    new Promise<boolean>((resolve) => { document.signal.addEventListener('abort', () => resolve(false), { once: true }); })]).then((answered) => {
    document.dispose();
    if (!answered && !input.closed.aborted) input.failures.report(new OpenCodeServerError('opencode_openapi_read_late'));
  });
  const scope = input.signal ? AbortSignal.any([input.signal, input.closed]) : input.closed;
  input.learning.sending(budget.remainingMs());
  let complete = true;
  const learned = (read: boolean) => { complete &&= read; };
  const routes = Promise.all([
    readOpenCodeCredentialRoute(reads, '/api/integration', scope, learned),
    readOpenCodeCredentialRoute(reads, '/api/config', scope, learned, true),
    readOpenCodeCredentialRoute(reads, '/api/provider', scope, learned, true),
  ]).finally(input.client.finishOpeningReports);
  void Promise.all([routes, readOpenCodeSavedAccounts(reads, input.credentials, scope)]).then(([read, saved]) => {
    // An opening aborted or a server stopped before its reads answered released what they held: they did not finish.
    if (read.includes(undefined) || saved === undefined) {
      input.learning.done(false);
      return;
    }
    input.credentials?.observeRoutesRead(read.every(Boolean), input.client.directory);
    if (!read.every(Boolean)) input.failures.report(new OpenCodeServerError('opencode_sign_in_routes_unread'));
    // A read OpenCode never answered, after its attempts, or one that left a file it names unread, did not finish: the
    // wait ends unfinished and warns. Saved accounts unread are the guard's to report, as untraced.
    input.learning.done(read.every(Boolean) && complete && saved);
  }).finally(() => input.learning.done());
  const stream = openOpenCodeEventStream({ client: input.client, onEvent: input.onEvent, policy: input.events,
    ...(input.eventSilenceMs === undefined ? {} : { silenceMs: input.eventSilenceMs }) });
  void stream.failure.then(async (error) => {
    // A spawned OpenCode that exits closes its stream too, and its exit is the reason. One that no longer answers at all is
    // exiting: its exit is awaited, bounded, however late a loaded machine sees it; one that answers gets a moment's grace.
    if (input.exited) await waitAtMost(input.exited, await openCodeGone(input.client, input.closed) ? OPENCODE_FAILURE_EXIT_WAIT_MS : OPENCODE_EXIT_GRACE_MS);
    input.fail(openCodeFailureReason(error, 'opencode_event_stream_failed'));
  });
  // A start aborted (the instance disposed) or a server stopped while the subscription waits for OpenCode ends it now.
  try {
    await untilOpenCodeStartAborted(Promise.race([stream.ready, input.failure.then((error) => { throw error; })]), [input.signal, input.closed]);
  } catch (error) {
    await stream.stop();
    throw error;
  }
  return { stream, version: typeof version === 'string' ? openCodeVersionFromOutput(version) : undefined, budget };
}
