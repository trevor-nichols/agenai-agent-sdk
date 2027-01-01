// ------------------------------------------------------------------------------------------------
//                native.ts - One Claude Code query: startup, initialization and teardown (B4, D47)
// ------------------------------------------------------------------------------------------------
// Opening calls the SDK's `startup()` when the installed SDK has it (so initialization failures surface
// before the first prompt) and otherwise `query()`; then reads `initializationResult()`. The startup
// call, the query and the process they launch are owned from the moment each is created: every exit
// path, an abort included, closes them and ends the process group before the opening settles.

import { ControlError } from '@agen-ai/provider-kit';

import { verifyClaudeCodeDelivery } from '../controls/options.js';
import type { ClaudeCodeControlRuntime } from '../controls/runtime.js';
import { verifyClaudeCodeSpawn } from '../controls/wire.js';
import { claudeCodeExitFacts } from '../diagnostics.js';
import { ClaudeCodeProviderError } from '../errors.js';
import type { ClaudeCodeProcessHost } from '../publicTypes.js';
import { ClaudeCodeInputQueue } from '../sdk/inputQueue.js';
import {
  nativeRecord, nativeString, nativeStrings, type ClaudeAgentSdkModule, type ClaudeCodeQuery,
  type ClaudeCodeQueryOptions, type NativeRecord,
} from '../sdk/contracts.js';
import { waitForClaudeCodeCaller } from './callerWait.js';
import { createClaudeCodeProcessOwner } from './process.js';
import type { ClaudeCodeProcessRegistry } from './processRegistry.js';
import type { ClaudeCodeControl, ClaudeCodeQueryReads } from './sent.js';

export interface ClaudeCodeInitialization {
  readonly claudeCodeVersion?: string;
  readonly permissionMode?: string;
  readonly capabilities: ReadonlySet<string>;
  readonly models: readonly NativeRecord[];
  readonly raw: NativeRecord;
}

export interface ClaudeCodeNativeConnection {
  /** Claude Code's query, its reads alone: a request that changes the session goes through the session's sender (sent.ts). */
  readonly query: ClaudeCodeQueryReads;
  /** The query's control methods, for the session's sender alone. */
  readonly control: ClaudeCodeControl;
  readonly input: ClaudeCodeInputQueue;
  readonly initialization: ClaudeCodeInitialization;
  /**
   * Closes the query and ends Claude Code's process groups with its normal shutdown grace, never cut short. Resolves whether every group
   * was confirmed ended; `by` (a performance.now() deadline) bounds only how long it waits on a startup still in flight. A call while one
   * runs joins it; one after a close that could not confirm a group stops that group again.
   */
  readonly close: (by?: number) => Promise<boolean>;
  /** Settles once every Claude Code process it started has exited, as observed: never on its output ending alone. */
  readonly exited: () => Promise<void>;
  /** Whether a process it started is not yet confirmed ended. */
  readonly owed: () => boolean;
}

interface Closable { close(): void }

/** `promise`, or the abort reason as soon as `signal` aborts (the work itself is the caller's to end). */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  return waitForClaudeCodeCaller(promise, signal);
}

export function readClaudeCodeInitialization(value: unknown): ClaudeCodeInitialization {
  const raw = nativeRecord(value);
  return Object.freeze({
    ...(nativeString(raw.claude_code_version) ? { claudeCodeVersion: nativeString(raw.claude_code_version)! } : {}),
    ...(nativeString(raw.current_permission_mode) ? { permissionMode: nativeString(raw.current_permission_mode)! } : {}),
    capabilities: new Set(nativeStrings(raw.capabilities)),
    models: Array.isArray(raw.models) ? raw.models.map(nativeRecord) : [],
    raw,
  });
}

export async function openClaudeCodeConnection(input: {
  readonly sdk: ClaudeAgentSdkModule;
  readonly options: ClaudeCodeQueryOptions;
  readonly control?: ClaudeCodeControlRuntime;
  /** A read-only discovery query has its own fixed launch and no session approval. */
  readonly requireVerifiedSpawn?: boolean;
  readonly beforeSpawn?: () => void;
  readonly signal?: AbortSignal;
  /** Claude Code's stderr bytes, unchanged. */
  readonly stderr?: (chunk: Uint8Array) => void;
  /** A process group started after close finished could not be confirmed ended. */
  readonly unconfirmed?: () => void;
  /** The instance's registry of every process it starts (processRegistry.ts). */
  readonly registry?: ClaudeCodeProcessRegistry;
  /** The operating system the owner runs Claude Code on; the real one by default. */
  readonly host?: ClaudeCodeProcessHost;
  /** A Claude Code child process exists (the operating system started it). */
  readonly onSpawned?: () => void;
}): Promise<ClaudeCodeNativeConnection> {
  const queue = new ClaudeCodeInputQueue();
  const processes = createClaudeCodeProcessOwner({ stderr: (chunk) => input.stderr?.(chunk), ...(input.unconfirmed ? { unconfirmed: input.unconfirmed } : {}),
    ...(input.registry ? { registry: input.registry } : {}), ...(input.host ? { host: input.host } : {}),
    ...(input.onSpawned ? { onSpawned: input.onSpawned } : {}) });
  const verified = input.control || input.requireVerifiedSpawn ? verifyClaudeCodeSpawn({
    options: input.options, ...(input.control && { control: input.control }), spawn: processes.spawn,
    beforeSpawn() {
      if (handedOver || closing || input.signal?.aborted) throw new ControlError('canceled', input.control ? 'open' : 'discover');
      input.beforeSpawn?.();
    },
  }) : undefined;
  const options: ClaudeCodeQueryOptions = { ...input.options, spawnClaudeCodeProcess: verified?.spawn ?? processes.spawn };
  const owned: Closable[] = [];
  let starting: Promise<unknown> | undefined;
  let closing: Promise<boolean> | undefined;
  /** Set once close has closed what the opening owned: anything acquired after it is closed at once. */
  let handedOver = false;
  const closeOwned = () => {
    handedOver = true;
    for (const resource of owned.splice(0)) {
      try { resource.close(); } catch { /* Closing a query the SDK already closed is a no-op. */ }
    }
  };
  const own = (resource: Closable, first = false) => {
    if (first) owned.unshift(resource);
    else owned.push(resource);
    if (handedOver) closeOwned();
  };
  const close = (by?: number): Promise<boolean> => {
    closing ??= (async () => {
      // The input ends (the SDK then closes Claude Code's stdin itself) and the children are ended, with Claude Code's normal grace,
      // whatever a startup still in flight does: ending them is what unblocks it.
      queue.close();
      const retired = processes.close();
      // The query is closed only once Claude Code is gone: the SDK's close rejects every request still waiting on Claude's answer,
      // which Claude may yet give during its shutdown grace.
      const handedBack = retired.then(closeOwned, closeOwned);
      // A startup still in flight is adopted and closed exactly once, when it settles and the children are gone; close waits for it only
      // until the children are retired and the deadline, never on a startup that does not settle. The race runs whatever is in flight.
      const adopted = (starting ?? Promise.resolve()).then((started) => { if (started) own(started as Closable); return handedBack; }, () => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const left = by === undefined ? undefined : Math.max(0, by - performance.now());
      await Promise.race([adopted, retired, ...(left === undefined ? [] : [new Promise((resolve) => { timer = setTimeout(resolve, left); })])]);
      clearTimeout(timer);
      const ended = await retired;
      // A group not confirmed ended stays owed: the next close stops it again.
      closing = undefined;
      return ended;
    })();
    return closing;
  };
  try {
    let query: ClaudeCodeQuery;
    if (typeof input.sdk.startup === 'function') {
      const pending = input.sdk.startup({ options });
      starting = pending;
      const warm = await abortable(pending, input.signal);
      starting = undefined;
      own(warm);
      // Checked again in the step that hands Claude its input: an abort after startup settled acquires nothing more.
      input.signal?.throwIfAborted();
      query = warm.query(queue);
    } else {
      input.signal?.throwIfAborted();
      query = input.sdk.query({ prompt: queue, options });
    }
    own(query, true);
    const raw = await abortable(query.initializationResult(), input.signal);
    if (verified) {
      verified.verify();
      verifyClaudeCodeDelivery(input.control, raw);
      // A second attempt, even one the SDK catches, disqualifies the original launch.
      input.control?.guard(verified.verify);
    }
    const initialization = readClaudeCodeInitialization(raw);
    return Object.freeze({ query: query as ClaudeCodeQueryReads, control: query as ClaudeCodeControl, input: queue, initialization, close,
      exited: processes.exited, owed: processes.owed });
  } catch (error) {
    // A failed or canceled opening also cancels the SDK's own startup work.
    options.abortController?.abort();
    await close();
    if (input.signal?.aborted) throw input.signal.reason;
    const refusal = verified?.failure();
    if (refusal) throw refusal;
    if (verified && error instanceof ControlError) throw error;
    // The SDK's own error text can carry harness output, so only its exit facts are kept (D34).
    const failure = new ClaudeCodeProviderError('claude_code_session_start_failed', 'Claude Code did not start the session.');
    throw Object.assign(failure, { exit: claudeCodeExitFacts(error) });
  }
}
