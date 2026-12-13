// ------------------------------------------------------------------------------------------------
//                nativeServer.ts - One running `opencode serve`: process, client, event stream, failure
// ------------------------------------------------------------------------------------------------

import type { spawn, ChildProcess } from 'node:child_process';

import type { ProviderStderrOption } from '@agen-ai/provider-kit';

import { rethrowAfterCleanup } from './cleanup.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { OPENCODE_FAILURE_EXIT_WAIT_MS, OPENCODE_REQUEST_TIMEOUT_MS, OPENCODE_SERVER_START_TIMEOUT_MS } from './constants.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { OpenCodeServerError, reasonDiagnostic, type OpenCodeDiagnostic, type OpenCodeFailureReporter } from './diagnostics.js';
import { openCodeLogDirectory } from './environmentVariables.js';
import type { OpenCodeEventPolicy } from './events/eventPolicy.js';
import type { OpenCodeEventSink, OpenCodeEventStream } from './events/stream.js';
import { OPENCODE_SERVE_ARGUMENTS } from './launch.js';
import { startOpenCodeProcess, type OpenCodeProcess, type OpenCodeProcessExit } from './nativeProcess.js';
import type { OpenCodeHoldScope } from './outputHolds.js';
import type { OpenCodeReadBudget } from './readBudget.js';
import { connectOpenCodeHandshake, OPENCODE_NOT_HOLDING, openCodeFailureReason, openCodeLearningHold, waitAtMost } from './serverHandshake.js';
import type { OpenCodeServerLease, OpenCodeServerRecord } from './serverRegistry.js';
import { createOpenCodeHttpClient, type OpenCodeHttpClient } from './transport/client.js';
import { watchOpenCodeRequests } from './transport/unwritten.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export type OpenCodeProcessSpawner = (command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) => ChildProcess;

export interface OpenCodeServer {
  readonly client: OpenCodeHttpClient;
  readonly version: string | undefined;
  /** The session's canonical directory; file changes are reported relative to it. */
  readonly workspace: string;
  /** Where OpenCode keeps `model.json` favorites and recents, when the provider knows it. */
  readonly stateDirectory?: string;
  /** A spawned server's session tree is all the server holds; an attached one also serves other clients. */
  readonly owned: boolean;
  /** Settles once with a failure OpenCode caused (exit, closed or broken event stream); `stop` never settles it. */
  readonly failure: Promise<OpenCodeServerError>;
  readonly assertAlive: () => void;
  /** Aborts once `stop` is called: reads and waits scoped to this connection end with it. */
  readonly closed: AbortSignal;
  /** Settles once its exit is observed (an attached connection: once it was released), whoever stopped it. */
  readonly ended: Promise<unknown>;
  /**
   * Settles once the server's first reads (its configuration and integration catalog) answered, or their wait lapsed at
   * OpenCode's request timeout from when they were sent, reported late: what opening a session waits for, like a handshake.
   */
  readonly learned: Promise<void>;
  /** The opening's one budget for its reads, counted from its first read (`readBudget.ts`). */
  readonly budget: OpenCodeReadBudget;
  /** OpenCode's request timeout: a later read's own budget. */
  readonly requestTimeoutMs: number;
  /** Stops a spawned server and its process group; for an attached server, only this connection. */
  readonly stop: () => Promise<void>;
  /**
   * An attached server's: work of the provider's in OpenCode this connection still owes (a session's teardown, whose
   * executions OpenCode has not reported ended). `stop` settles each first and fails while one fails, so the connection
   * stays the registry's until it is settled; the returned function drops it once its owner settled it.
   */
  readonly oblige?: (settle: () => Promise<void>) => () => void;
  /** Keeps it for `work` (a receipt OpenCode has yet to answer): the instance's disposal stops it only once `work` settled. */
  readonly keep: (work: Promise<unknown>) => void;
}

export interface OpenCodeServerTransport {
  readonly fetch?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly eventSilenceMs?: number;
  /** The instance's credentials: kept out of stderr and error facts, and learned from OpenCode's configuration. */
  readonly credentials?: OpenCodeCredentialGuard;
}

/**
 * The instance's reporter and event policy. A server reports a failed start, the failure it settles and a failed stop;
 * a start the caller aborted is not a failure.
 */
export interface OpenCodeServerReporting {
  readonly failures: OpenCodeFailureReporter;
  readonly events: OpenCodeEventPolicy;
  /**
   * The instance's owner of every server, told of this one as it is spawned or attached, before its handshake: the
   * server is held for whoever launched it from then until that owner's stop.
   */
  readonly register?: (record: OpenCodeServerRecord) => OpenCodeServerLease | undefined;
}

/** The lease a server without a registry stands under: its owner's stop is its stop, and nothing else stops it. */
export const unregistered = (record: OpenCodeServerRecord): OpenCodeServerLease => ({ stop: record.stop, keep: () => undefined, owe: () => undefined });

/** How long a spawned OpenCode's failure waits for its event stream to read what OpenCode wrote before exiting, to its end. */
const OPENCODE_EXIT_DRAIN_MS = 2_000;

// ------------------------------------------------------------------------------------------------
//                Spawned Server
// ------------------------------------------------------------------------------------------------

/** Starts OpenCode as it ships, in the session's directory, and waits until its event stream is connected. */
export async function startOpenCodeServer(input: OpenCodeServerTransport & OpenCodeServerReporting & {
  readonly binaryPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly password: string;
  readonly onEvent: OpenCodeEventSink;
  /** Whose waits this server's reads make; its own when absent. */
  readonly holdScope?: OpenCodeHoldScope;
  readonly stateDirectory?: string;
  readonly signal?: AbortSignal;
  readonly startTimeoutMs?: number;
  readonly stderr?: ProviderStderrOption;
  readonly spawner?: OpenCodeProcessSpawner;
  readonly terminationGraceMs?: number;
}): Promise<OpenCodeServer> {
  const holdScope = input.holdScope ?? {};
  const learning = openCodeLearningHold(input.credentials?.holding(holdScope) ?? OPENCODE_NOT_HOLDING);
  const lifetime = new AbortController();
  let opencode: OpenCodeProcess;
  try {
    opencode = startOpenCodeProcess({
      command: input.binaryPath, args: OPENCODE_SERVE_ARGUMENTS, cwd: input.cwd, env: input.env,
      startTimeoutMs: input.startTimeoutMs ?? OPENCODE_SERVER_START_TIMEOUT_MS,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(input.stderr === undefined ? {} : { stderr: input.stderr }),
      ...(input.credentials === undefined ? {} : { credentials: input.credentials }),
      onStderrWithheld: (bytes) => input.failures.report({ reasonCode: 'opencode_stderr_withheld',
        diagnostics: async () => Object.freeze({ ...reasonDiagnostic('opencode_stderr_withheld'), stderrBytes: bytes }) }),
      onApplicationFailure: (reasonCode) => input.failures.report({ reasonCode, diagnostics: async () => reasonDiagnostic(reasonCode) }),
      ...(input.spawner === undefined ? {} : { spawner: input.spawner }),
      ...(input.terminationGraceMs === undefined ? {} : { terminationGraceMs: input.terminationGraceMs }),
    });
  } catch (error) {
    learning.done();
    if (input.signal?.aborted) throw error;
    const spawnFailure = new OpenCodeServerError(openCodeFailureReason(error, 'opencode_process_spawn_failed'));
    input.failures.report(spawnFailure);
    throw spawnFailure;
  }
  const logs = openCodeLogDirectory(input.env);
  let stopping = false;
  let exit: OpenCodeProcessExit | undefined;
  /** Read after the failed session stopped: at most a bounded wait more for OpenCode's exit status. */
  const diagnostics = (reasonCode: string) => async (): Promise<OpenCodeDiagnostic> => {
    await waitAtMost(opencode.exited, OPENCODE_FAILURE_EXIT_WAIT_MS);
    const bytes = opencode.outputBytes();
    return Object.freeze({ reasonCode, exitCode: exit?.code ?? null, signal: exit?.signal ?? null,
      stderrBytes: bytes.stderr, stdoutBytes: bytes.stdout, harnessLogs: Object.freeze([logs]) });
  };
  const failure = Promise.withResolvers<OpenCodeServerError>();
  let failed = false;
  const fail = (reasonCode: string) => {
    if (stopping || failed) return;
    failed = true;
    const reason = exit === undefined ? reasonCode : 'opencode_process_exited';
    failure.resolve(new OpenCodeServerError(reason, diagnostics(reason)));
  };
  let stream: OpenCodeEventStream | undefined;
  // Its exit, observed once its output was read to its end, however long that takes: what settles a write OpenCode left
  // unanswered (item 7).
  const exitRead = Promise.withResolvers<void>();
  void opencode.exited.then(async (status) => {
    exit = status;
    requests?.release();
    void (stream?.outputEnded ?? Promise.resolve()).then(() => exitRead.resolve());
    // Events OpenCode wrote before it exited reach every exit path first, so long as they arrive within the drain's wait.
    if (stream) {
      await waitAtMost(stream.drained, OPENCODE_EXIT_DRAIN_MS);
      if (stream.backpressured()) await stream.drained;
    }
    fail('opencode_process_exited');
  }, () => { exitRead.resolve(); requests?.release(); fail('opencode_process_exited'); });
  let client: OpenCodeHttpClient | undefined;
  let requests: ReturnType<typeof watchOpenCodeRequests> | undefined;
  // Its stop, on the one cleanup owner: concurrent stops join one attempt, so a failed one is reported once; the next
  // stop tries again.
  const stopper = createOpenCodeCleanupOwner({ join: 'work',
    announce: () => {
      stopping = true;
      if (!lifetime.signal.aborted) lifetime.abort();
    },
    start: () => ({ done: (async () => {
      void stream?.stop({ drain: true });
      client?.dispose();
      // Once OpenCode stops, a request Node has not yet written meets a reset connection (`transport/unwritten.ts`).
      const unwritten = requests?.pending();
      if (unwritten) await Promise.race([unwritten, opencode.exited.catch(() => undefined)]);
      await opencode.terminate().catch((error: unknown) => {
        const reasonCode = openCodeFailureReason(error, 'opencode_process_termination_failed');
        const teardown = new OpenCodeServerError(reasonCode, diagnostics(reasonCode));
        input.failures.report(teardown);
        throw teardown;
      });
    })() }) });
  const stop = () => stopper.attempt();
  const record = { exited: opencode.exited, stop };
  let lease: OpenCodeServerLease;
  try { lease = input.register?.(record) ?? unregistered(record); } catch (error) { learning.release(); return rethrowAfterCleanup(error, stop); }
  try {
    input.credentials?.bootstrapInline({ env: input.env, cwd: input.cwd }, holdScope,
      input.signal ? AbortSignal.any([input.signal, lifetime.signal]) : lifetime.signal);
    const origin = await opencode.listening;
    requests = watchOpenCodeRequests(origin);
    client = createOpenCodeHttpClient({ origin, password: input.password, directory: input.cwd, failures: input.failures, holdScope,
      // Its stop is the exit that settles a write OpenCode left unanswered, so no write it sent holds that stop back.
      ended: () => exitRead.promise, launched: { env: input.env, cwd: input.cwd },
      ...(input.credentials ? { credentials: input.credentials } : {}),
      ...(input.fetch ? { fetch: input.fetch } : {}), ...(input.requestTimeoutMs ? { requestTimeoutMs: input.requestTimeoutMs } : {}) });
    const connected = await connectOpenCodeHandshake({ ...input, client, fail, failure: failure.promise, exited: opencode.exited, learning, closed: lifetime.signal });
    stream = connected.stream;
    const owned = client;
    void failure.promise.then((error) => input.failures.report(error));
    return Object.freeze({
      client: owned, version: connected.version, workspace: input.cwd, owned: true,
      ...(input.stateDirectory ? { stateDirectory: input.stateDirectory } : {}),
      failure: failure.promise,
      assertAlive() {
        opencode.assertAlive();
        if (failed) throw new OpenCodeServerError('opencode_server_failed', diagnostics('opencode_server_failed'));
      },
      closed: lifetime.signal,
      ended: opencode.exited.catch(() => undefined),
      learned: learning.settled,
      budget: connected.budget,
      requestTimeoutMs: input.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS,
      stop: lease.stop,
      keep: lease.keep,
    });
  } catch (error) {
    learning.release();
    const reasonCode = openCodeFailureReason(error, 'opencode_server_start_failed');
    const startFailure = new OpenCodeServerError(reasonCode, diagnostics(reasonCode));
    if (!input.signal?.aborted) input.failures.report(startFailure);
    return rethrowAfterCleanup(startFailure, lease.stop);
  }
}
