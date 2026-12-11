// ------------------------------------------------------------------------------------------------
//                attachedServer.ts - A connection to an `opencode serve` the application runs: nothing spawned, never stopped
// ------------------------------------------------------------------------------------------------

import { rethrowAfterCleanup } from './cleanup.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { OPENCODE_REQUEST_TIMEOUT_MS } from './constants.js';
import { OpenCodeServerError } from './diagnostics.js';
import type { OpenCodeEventSink, OpenCodeEventStream } from './events/stream.js';
import { unregistered, type OpenCodeServer, type OpenCodeServerReporting, type OpenCodeServerTransport } from './nativeServer.js';
import type { OpenCodeHoldScope } from './outputHolds.js';
import { connectOpenCodeHandshake, OPENCODE_NOT_HOLDING, openCodeFailureReason, openCodeLearningHold } from './serverHandshake.js';
import type { OpenCodeServerLease } from './serverRegistry.js';
import { createOpenCodeHttpClient } from './transport/client.js';

/** A connection to an `opencode serve` the application runs: nothing is spawned and the server is never stopped. */
export async function connectOpenCodeServer(input: OpenCodeServerTransport & OpenCodeServerReporting & {
  readonly url: string;
  readonly password?: string;
  readonly directory: string;
  readonly onEvent: OpenCodeEventSink;
  /** Whose waits this server's reads make; its own when absent. */
  readonly holdScope?: OpenCodeHoldScope;
  readonly stateDirectory?: string;
  readonly signal?: AbortSignal;
}): Promise<OpenCodeServer> {
  const holdScope = input.holdScope ?? {};
  const learning = openCodeLearningHold(input.credentials?.holding(holdScope) ?? OPENCODE_NOT_HOLDING);
  const lifetime = new AbortController();
  const failure = Promise.withResolvers<OpenCodeServerError>();
  let stopping = false;
  let failed = false;
  const fail = (reasonCode: string) => {
    if (stopping || failed) return;
    failed = true;
    failure.resolve(new OpenCodeServerError(reasonCode));
  };
  // Each write the client sends joins the lease's ledger, registered once the client exists, until OpenCode answers it or
  // shows its effect: the process it reached is the application's, whose exit the instance never observes, and its
  // release is no exit, so a write left with no answer stays owed (item 7).
  const ledger: { owe?: (work: Promise<unknown>, operation: string) => void } = {};
  const client = createOpenCodeHttpClient({ origin: input.url, directory: input.directory, loopbackOnly: false, locateAll: true, failures: input.failures, holdScope,
    keep: (work, operation) => ledger.owe?.(work, operation),
    ...(input.password === undefined ? {} : { password: input.password }), ...(input.credentials ? { credentials: input.credentials } : {}),
    ...(input.fetch ? { fetch: input.fetch } : {}), ...(input.requestTimeoutMs ? { requestTimeoutMs: input.requestTimeoutMs } : {}) });
  let stream: OpenCodeEventStream | undefined;
  const released = Promise.withResolvers<void>();
  // Its release, on the one cleanup owner: once released, releasing again has nothing left to do.
  const releaser = createOpenCodeCleanupOwner({ join: 'attempt',
    announce: () => {
      stopping = true;
      if (!lifetime.signal.aborted) lifetime.abort();
    },
    start: () => ({ done: (async () => {
      await stream?.stop();
      client.dispose();
      released.resolve();
    })() }) });
  const release = () => releaser.attempt();
  // An interrupt OpenCode has not confirmed stays this connection's: a stop that cannot settle it fails, to be tried again.
  const obligations = new Set<() => Promise<void>>();
  const stop = async () => {
    for (const settle of [...obligations]) await settle();
    await release();
  };
  const record = { exited: released.promise, stop };
  let lease: OpenCodeServerLease;
  try { ledger.owe = (lease = input.register?.(record) ?? unregistered(record)).owe; } catch (error) { learning.release(); return rethrowAfterCleanup(error, stop); }
  try {
    const connected = await connectOpenCodeHandshake({ ...input, client, fail, failure: failure.promise, learning, closed: lifetime.signal });
    stream = connected.stream;
    void failure.promise.then((error) => input.failures.report(error));
    return Object.freeze({
      client, version: connected.version, workspace: input.directory, owned: false,
      ...(input.stateDirectory ? { stateDirectory: input.stateDirectory } : {}),
      failure: failure.promise,
      assertAlive() { if (failed) throw new OpenCodeServerError('opencode_server_unreachable'); },
      closed: lifetime.signal,
      ended: released.promise,
      learned: learning.settled,
      budget: connected.budget,
      requestTimeoutMs: input.requestTimeoutMs ?? OPENCODE_REQUEST_TIMEOUT_MS,
      stop: lease.stop,
      keep: lease.keep,
      oblige(settle: () => Promise<void>) {
        obligations.add(settle);
        return () => { obligations.delete(settle); };
      },
    });
  } catch (error) {
    learning.release();
    await lease.stop().catch(() => undefined);
    const connectFailure = error instanceof OpenCodeServerError ? error : new OpenCodeServerError(openCodeFailureReason(error, 'opencode_server_unreachable'));
    if (!input.signal?.aborted) input.failures.report(connectFailure);
    throw connectFailure;
  }
}
