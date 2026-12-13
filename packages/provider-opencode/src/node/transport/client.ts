// ------------------------------------------------------------------------------------------------
//                client.ts - HTTP client for one `opencode serve`, spawned or attached - fetch
// ------------------------------------------------------------------------------------------------

import { isDeepStrictEqual } from 'node:util';

import type { OpenCodeLaunchResolution } from '../configurationEvaluation.js';
import type { OpenCodeConfigurationAnswers } from '../configurationReads.js';
import { OPENCODE_REQUEST_TIMEOUT_MS } from '../constants.js';
import { openCodeCallerWait, OpenCodeWriteCallers } from '../joinedCalls.js';
import type { OpenCodeCredentialGuard } from '../credentials.js';
import type { OpenCodeFailureReporter } from '../diagnostics.js';
import { openCodeNativeShapeDiagnostics } from '../nativeShapeDiagnostics.js';
import { decodeOpenCodeNative, type OpenCodeNative } from '../raw.js';
import { OPENCODE_SAVED_ACCOUNTS_ROUTE } from '../savedAccounts.js';
import { category, errorBody, openCodeBasicAuthorization, OpenCodeTransportError, readBounded, sourceTag } from './answers.js';
import type { OpenCodeHttpClient, OpenCodeRequest } from './contracts.js';
import { reportUnawaitedWrite, type OpenCodeWriteSettlement } from './unawaited.js';

export { openCodeBasicAuthorization, OpenCodeTransportError, openCodeUnreachable, type OpenCodeTransportCategory } from './answers.js';
export type { OpenCodeHttpClient, OpenCodeRequest } from './contracts.js';

const DEFAULT_RESPONSE_MAX_BYTES = 8 * 1_024 * 1_024;
const integrations = (path: string) => path === '/api/integration' || path.startsWith('/api/integration/') && !path.includes('/connect/');
const teaches = (path: string) => path === '/api/config' || path === '/api/provider' || path === OPENCODE_SAVED_ACCOUNTS_ROUTE || integrations(path);

// ------------------------------------------------------------------------------------------------
//                Client
// ------------------------------------------------------------------------------------------------

export function createOpenCodeHttpClient(input: {
  readonly origin: string;
  /** Sent as HTTP Basic auth when given; an attached server without a password gets no header. */
  readonly password?: string;
  readonly directory: string;
  readonly fetch?: typeof fetch;
  /** A spawned server listens on loopback only; an attached one may be any `http:` or `https:` origin. */
  readonly loopbackOnly?: boolean;
  /** Attach mode: every request names the session's directory, since the server serves others too. */
  readonly locateAll?: boolean;
  readonly requestTimeoutMs?: number;
  /** Learns the provider keys OpenCode's configuration reports, and keeps credentials out of error facts. */
  readonly credentials?: OpenCodeCredentialGuard;
  /** The OpenCode process whose reads these are: what its held output may end (`outputHolds.ts`). */
  readonly holdScope?: object;
  /** A server the provider launched: the environment and directory its configuration resolves against. */
  readonly launched?: OpenCodeLaunchResolution;
  readonly failures?: OpenCodeFailureReporter;
  /** Where the server's release is no exit (an attached connection): each write keeps it until settled (`serverRegistry.ts`). */
  readonly keep?: (work: Promise<unknown>, operation: string) => void;
  /**
   * The verified exit of the process its writes reach, its output read to its end: a spawned OpenCode's. None for an
   * attached server, whose exit the instance never observes, so a write it left with no answer stays owed.
   */
  readonly ended?: () => Promise<unknown>;
}): OpenCodeHttpClient {
  const origin = new URL(input.origin);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password
    || (input.loopbackOnly !== false && (origin.protocol !== 'http:' || !loopback))) {
    throw new OpenCodeTransportError('invalid_request', 'transport.configure');
  }
  const base = origin.pathname.replace(/\/+$/u, '');
  const authorization = input.password === undefined ? undefined : openCodeBasicAuthorization(input.password);
  const disposed = new AbortController();
  const fetchFn = input.fetch ?? fetch;
  const shapes = input.failures && openCodeNativeShapeDiagnostics(input.failures);
  const context = { connection: {}, directory: input.directory, ...(input.launched ? { launched: input.launched } : {}) };
  type OpeningReports = Map<keyof OpenCodeConfigurationAnswers, Readonly<{ answer: unknown; result: Promise<boolean> }>>;
  let opening: OpeningReports | undefined;

  function url(path: string, query: Readonly<Record<string, string>> | undefined, located: boolean): string {
    const target = new URL(`${base}${path}`, origin.origin);
    if (located || input.locateAll) target.searchParams.set('location[directory]', input.directory);
    for (const [key, value] of Object.entries(query ?? {})) target.searchParams.set(key, value);
    return target.href;
  }

  /** An answer that teaches the credential set: every output path waits while it is read. */
  function request<T = OpenCodeNative>(request: OpenCodeRequest): Promise<T | undefined> {
    let complete = true;
    if (request.openingReport) opening ??= new Map();
    const answer = send<T>({ ...request, learned: (read) => { complete = read; request.learned?.(read); } }, opening);
    // A read that failed, was refused or left a file it names unread did not finish, its server's own failure included;
    // one canceled with its connection (a teardown) is no failure of its own.
    if (request.holdsOutput !== false && teaches(request.path)) {
      input.credentials?.refreshing(answer.then(() => complete, (error: unknown) => error instanceof OpenCodeTransportError && error.category === 'canceled'),
        input.holdScope);
    }
    return answer;
  }

  const owing = new Map<Promise<unknown>, string>();

  /**
   * A read's deadline is its own timer, cleared as it settles, so no timer outlives a request or its client. Once its
   * client is disposed or its own signal aborted (a teardown, an opening's abort), nothing is sent. On the wire, nothing
   * aborts a write already sent, and it has no timeout. The one settlement model (item 7): it is answered by OpenCode's
   * answer (any status), or by its effect shown (`decided`); it is unanswered only by the verified exit of the process it
   * reached, read to its end (`ended`), whatever its exchange still waits on; a transport error settles nothing. Told as
   * `exchanged`, it stays owed until then; its caller's abort ends only the caller's wait, and a write whose caller never
   * saw the answer is reported as it settles (`unawaited.ts`). A read ends at the answer, its server's exit or its
   * deadline, and a caller's abort or the client's disposal ends the wait for it. A reply after the exchange ended is
   * never returned. What an answer teaches is learned within the deadline, never cut short by its server stopping.
   */
  async function send<T>(request: OpenCodeRequest, initial?: OpeningReports): Promise<T | undefined> {
    if (disposed.signal.aborted || request.signal?.aborted) throw new OpenCodeTransportError('canceled', request.operation);
    const expiry = new AbortController();
    const read = request.method === 'GET';
    const timer = read ? setTimeout(() => expiry.abort(), request.timeoutMs ?? input.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS) : undefined;
    timer?.unref();
    const signal = AbortSignal.any([expiry.signal, ...(read ? [disposed.signal] : []), ...(request.signal ? [request.signal] : [])]);
    let dispatched = false;
    const answer = Promise.withResolvers<number>();
    const { owner } = request;
    const direct = !read && owner === undefined ? new OpenCodeWriteCallers() : undefined;
    const leave = direct?.wait();
    const exchanged = exchange<T>({ ...request, dispatched: () => { dispatched = true; request.dispatched?.(); } }, expiry.signal, signal,
      answer.resolve);
    void exchanged.catch(() => undefined);
    let unanswered: Promise<never> | undefined;
    if (!read && dispatched) {
      const settled = new Promise<OpenCodeWriteSettlement>((resolve) => {
        void answer.promise.then((heard) => resolve({ status: heard }));
        void request.decided?.then(() => resolve('decided'), () => undefined);
        void input.ended?.().then(() => resolve(undefined), () => resolve(undefined));
      });
      // Its process gone, its output read, no answer can still come: the caller's wait ends too.
      unanswered = settled.then((how) => (how === undefined ? Promise.reject(new OpenCodeTransportError('unavailable', request.operation))
        : new Promise<never>(() => undefined)));
      void unanswered.catch(() => undefined);
      owing.set(settled, request.operation);
      void settled.then(() => owing.delete(settled));
      input.keep?.(settled, request.operation);
      request.exchanged?.(settled);
      if (request.answered) {
        // A matching effect or verified exit releases cleanup even if fetch is still holding the response.
        const receipt = settled.then((outcome) => typeof outcome === 'object' ? exchanged : undefined);
        request.answered(Promise.race([exchanged, receipt]).then(() => undefined, () => undefined));
      }
      const operation = direct ?? owner;
      operation?.observe(settled, () => reportUnawaitedWrite(input.failures, request.operation, settled));
    }
    const parsed = (unanswered ? Promise.race([exchanged, unanswered]) : exchanged).then(async (value) => {
      if (value !== undefined) await learn(request, value, expiry.signal, initial);
      return value;
    }, async (error: unknown) => {
      // An OpenCode without the providers route reports none: its configuration's own routes decide.
      if (request.path === '/api/provider' && error instanceof OpenCodeTransportError && error.category === 'not_found') await learn(request, null, expiry.signal, initial);
      throw error;
    });
    return openCodeCallerWait(parsed, signal, () => {
      throw new OpenCodeTransportError(expiry.signal.aborted ? 'timeout' : 'canceled', request.operation);
    }, leave).finally(() => {
      if (!signal.aborted || expiry.signal.aborted) clearTimeout(timer);
      else void parsed.then(() => clearTimeout(timer), () => clearTimeout(timer));
    });
  }

  async function exchange<T>(request: OpenCodeRequest, deadline: AbortSignal, signal: AbortSignal, heard?: (status: number) => void): Promise<T | undefined> {
    // A reply that arrives after its request ended is ignored entirely: nothing reads, judges or reports it.
    const ended = () => {
      if (deadline.aborted) throw new OpenCodeTransportError('timeout', request.operation);
      if (signal.aborted) throw new OpenCodeTransportError('canceled', request.operation);
    };
    let response: Response;
    try {
      request.dispatched?.();
      response = await fetchFn(url(request.path, request.query, request.located ?? false), {
        method: request.method,
        headers: {
          ...(authorization === undefined ? {} : { authorization }),
          accept: 'application/json',
          ...(request.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
        // Only the endpoint asked may answer: a redirect's 2xx would come from somewhere else.
        redirect: 'manual',
        signal: deadline,
      });
    } catch {
      ended();
      throw new OpenCodeTransportError('unavailable', request.operation);
    }
    heard?.(response.status);
    // A read whose caller stopped waiting is answered all the same; its body is let go unread.
    if (signal.aborted) void response.body?.cancel().catch(() => undefined);
    ended();
    let text: string;
    try {
      text = await readBounded(response, request.maxBytes ?? DEFAULT_RESPONSE_MAX_BYTES, request.operation);
    } catch (error) {
      if (error instanceof OpenCodeTransportError) throw error;
      ended();
      throw new OpenCodeTransportError('unavailable', request.operation);
    }
    ended();
    if (response.status < 200 || response.status >= 300) {
      const body = errorBody(text);
      shapes?.answer(request.operation, request.method, request.path, response.status, body);
      const tag = sourceTag(body);
      throw new OpenCodeTransportError(category(response.status), request.operation,
        { status: response.status, ...(tag === undefined ? {} : { sourceTag: input.credentials?.redact(tag) ?? tag }) });
    }
    if (response.status === 204 || text.length === 0) {
      shapes?.answer(request.operation, request.method, request.path, response.status, undefined);
      return undefined;
    }
    let parsed: T;
    try {
      parsed = decodeOpenCodeNative(text) as T;
    } catch {
      throw new OpenCodeTransportError('protocol_error', request.operation, { status: response.status });
    }
    shapes?.answer(request.operation, request.method, request.path, response.status, parsed);
    return parsed;
  }

  /** What an answer teaches the credential set: a configuration's files are read within `deadline`. */
  async function learn(request: OpenCodeRequest, parsed: unknown, deadline: AbortSignal, initial?: OpeningReports): Promise<void> {
    if (request.path === '/api/config' || request.path === '/api/provider') {
      const kind = request.path === '/api/config' ? 'configuration' : 'providers';
      const previous = initial?.get(kind);
      const result = previous && isDeepStrictEqual(previous.answer, parsed) ? previous.result
        : input.credentials?.observeReports({ [kind]: parsed }, { ...context, signal: deadline }) ?? Promise.resolve(true);
      if (result !== previous?.result) initial?.set(kind, { answer: parsed, result });
      request.learned?.(await result);
    }
    if (request.path === '/openapi.json') input.credentials?.observeDocument(parsed);
    if (integrations(request.path)) input.credentials?.observeIntegrations(parsed, context);
    // The answer's key material joins the credential set, and the answer itself is returned to no one who keeps it.
    if (request.path === OPENCODE_SAVED_ACCOUNTS_ROUTE && request.method === 'GET') input.credentials?.observeSavedAccounts(parsed);
  }

  return Object.freeze({
    origin: `${origin.origin}${base}`,
    directory: input.directory,
    requestTimeoutMs: input.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS,
    request,
    finishOpeningReports() { opening = undefined; },
    async openEvents(signal: AbortSignal) {
      if (disposed.signal.aborted) throw new OpenCodeTransportError('canceled', 'event.subscribe');
      let response: Response;
      try {
        // Only its reader ends it: a spawned OpenCode's stop reads it to its end past the client's disposal.
        response = await fetchFn(new URL(`${base}/api/event`, origin.origin).href, {
          headers: { ...(authorization === undefined ? {} : { authorization }), accept: 'text/event-stream' },
          redirect: 'manual',
          signal,
        });
      } catch {
        throw new OpenCodeTransportError(signal.aborted || disposed.signal.aborted ? 'canceled' : 'unavailable', 'event.subscribe');
      }
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        throw new OpenCodeTransportError(category(response.status), 'event.subscribe', { status: response.status });
      }
      return response.body;
    },
    owed() {
      const settled = (async () => { while (owing.size > 0) await Promise.all(owing.keys()); })();
      return { operations: [...owing.values()], settled };
    },
    dispose() { disposed.abort(); opening = undefined; },
  });
}
