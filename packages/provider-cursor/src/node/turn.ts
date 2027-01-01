// ------------------------------------------------------------------------------------------------
//                turn.ts - Run ingress, definitive control and ordered teardown
// ------------------------------------------------------------------------------------------------

import type { AgentTurnId, AgentSessionId, AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import { awaitSignal, ControlError, controlReason } from '@agen-ai/provider-kit';
import { createCursorJoinedWrite, type CursorJoinedWrite, type CursorWriteWait } from './joinedWrite.js';
import type { RunResult } from '@cursor/sdk';
import { isAgentRuntimeSessionCloseReason, type AgentProviderOutput, type AgentProviderTurnInterruptionResult } from '@agen-ai/agent-runtime';
import type { CursorCollaboration } from './collaboration.js';
import { cursorCredentialDiscoveryCode, type CursorCredentialWarning } from './credentials.js';
import type { CursorDisplay } from './display.js';
import type { CursorIngress, CursorObservation } from './ingress.js';
import { CursorFailure, cursorDeltaUpdate, cursorError, isCursorTransportFailure, type CursorNative } from './native.js';
import { projectCursorNativeShape } from './nativeShape.js';
import { createCursorPublication } from './publication.js';
import { createCursorRouter } from './router.js';
import { createCursorRunSelectionCollector } from './runSelection.js';
import type { CursorControlRuntime } from './controls.js';
import { createCursorControlObservation } from './controlObservation.js';
import type { CursorRun } from './options.js';
import { cursorCompactionUsage, cursorUsage } from './usage.js';
import { createCursorPrimaryResult, cursorRunFailure, interruptedCursorUsage, isCursorAbort, publishCursorOutput, sumUsage } from './turnOutcome.js';
import { createCursorSteering } from './turnSteering.js';
import { createMarketplacePublication } from './marketplacePublication.js';
import { createMcpAuthPublication } from './mcpAuthPublication.js';
import { createUnlockPublication } from './unlockPublication.js';

type Outcome = 'completed' | 'canceled' | 'failed';
type RunIngress = CursorRun;
type RunControl = Pick<CursorControlRuntime, 'observer' | 'variant' | 'runChecked' | 'closeMcpApprovals'> & {
  readonly confirmInitialRun?: () => void;
  readonly abortOnCancel?: true;
};

const defaultBuffer = { bytes: 8 * 1024 * 1024, items: 4_096 };
export function startCursorRun(input: {
  sessionId: AgentSessionId; turnId: AgentTurnId; cwd: string; signal?: AbortSignal; usageKey?: string;
  native: CursorNative; display: CursorDisplay; collaboration: CursorCollaboration;
  ingress: CursorIngress;
  limits?: { maximumQueuedBytes?: number; maximumQueuedItems?: number };
  prepare?: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]> | undefined;
  refreshExecutedPlugins?: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]>;
  refreshMcpAuth?: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]>;
  unlocking?: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]> | undefined;
  onUnheldAttempts?: (listener: () => void) => () => void;
  start: (delta: (value: unknown) => void | Promise<void>, signal: AbortSignal, connection: (value: unknown) => void, write: CursorJoinedWrite) => Promise<RunIngress>;
} & ({ manual: false; expectedAgentId: string; control?: RunControl; output?: AgentStructuredOutputRequest } | { manual: true })) {
  const { native, display, collaboration, turnId, ingress: observations } = input;
  const controller = new AbortController();
  const write = createCursorJoinedWrite();
  const promptWait = input.manual ? undefined : write.enter();
  const selection = input.manual ? undefined : createCursorRunSelectionCollector(input.expectedAgentId);
  const control = input.manual ? undefined : input.control;
  const output = !input.manual && control ? input.output : undefined;
  const signaledAbort = (cause: unknown) => control?.abortOnCancel && controller.signal.aborted && isCursorAbort(cause);
  const evidence = control && selection
    ? createCursorControlObservation(control.observer, selection.primary, control.variant, control.closeMcpApprovals) : undefined;
  const limits = {
    bytes: input.limits?.maximumQueuedBytes ?? defaultBuffer.bytes,
    items: input.limits?.maximumQueuedItems ?? defaultBuffer.items,
  };
  const pub = createCursorPublication({ sessionId: input.sessionId, turnId }, display, limits,
    (kind) => native.diagnostic(kind === 'child' ? 'cursor_child_text_order_relaxed' : 'cursor_shell_order_relaxed'));
  const router = createCursorRouter(pub, display, collaboration, native, input.manual, input.cwd);
  let run: RunIngress | undefined;
  const steering = createCursorSteering(native, controller.signal);
  // The returned handle still owns stream and wait. Only a verified controlled handle can accept mutations.
  let currentRun: RunIngress | undefined;
  const settledRuns = new Set<RunIngress>();
  const cancellations = new Map<RunIngress, Promise<void>>();
  let cancelRequested = false;
  let announced = false;
  const credentialWarnings = new Set<CursorCredentialWarning>();
  const publishedWarnings = new Set<CursorCredentialWarning>();
  let stopPublishingWarnings: (() => void) | undefined;
  let closing = false;
  let ingress = true;
  let outcome: Outcome | undefined;
  let settlementError: CursorFailure['error'] | undefined;
  let mappingFailure: CursorFailure | undefined;

  const reportRefresh = (warnings: readonly CursorCredentialWarning[]) => {
    for (const warning of warnings) credentialWarnings.add(warning);
    if (announced) warnDiscovery();
  };
  const marketplace = input.refreshExecutedPlugins && createMarketplacePublication(input.refreshExecutedPlugins, observations, reportRefresh);
  const mcpAuth = input.refreshMcpAuth && createMcpAuthPublication(input.refreshMcpAuth, observations, reportRefresh);
  let unlock: ReturnType<typeof createUnlockPublication> | undefined;
  // Attempts that start after this turn began publishing, for a value nothing waits for, may
  // open a declared key only after its decrypted text was published.
  const stopWatchingAttempts = input.onUnheldAttempts?.(() => {
    if (announced && !unlock?.holding) reportRefresh([cursorCredentialDiscoveryCode]);
  });
  const holdPublication = (observation: CursorObservation, bytes: number) => unlock?.retain(observation, bytes)
    ?? marketplace?.retain(observation, bytes) ?? mcpAuth?.retain(observation, bytes);
  const reportField = marketplace
    ? (value: string) => { void observations.post({ kind: 'diagnostic', value }); }
    : native.unknownField;
  const primary = createCursorPrimaryResult(selection, output, reportField, control?.closeMcpApprovals);
  const waitForRun = (owned: RunIngress) => native.invoke(() => owned === run ? primary.wait(owned) : owned.wait())
    .finally(() => { settledRuns.add(owned); });

  function post(kind: 'delta' | 'late' | 'connection' | 'message' | 'follow-up', value: unknown) {
    const fields = kind === 'message' ? selection?.observeInit(value, control) : undefined;
    const root = kind === 'delta' || kind === 'late' ? 'delta' : kind === 'connection' ? 'connection' : 'stream';
    if (root !== 'stream') marketplace?.observe(kind, value);
    const diagnostics: string[] = [];
    const projected = projectCursorNativeShape(root, value, (path) => diagnostics.push(path), fields);
    if (kind === 'message') evidence?.observeInit(projected);
    if (root === 'stream') marketplace?.observe(kind, projected);
    if (kind === 'delta') steering.observe(cursorDeltaUpdate(projected).type);
    return observations.post({ kind, value: projected }, diagnostics);
  }

  function newStop() {
    const write = createCursorJoinedWrite();
    const refused = Promise.withResolvers<AgentProviderTurnInterruptionResult>();
    const settlement = Promise.race([refused.promise, done.then((status): AgentProviderTurnInterruptionResult =>
      status === 'failed' ? { status, error: settlementError ?? cursorError('cursor_interrupt_failed', 'Cursor failed before confirming cancellation.') } : { status })]);
    native.trackStop(settlement, write);
    // A close that joins the stop keeps it in disposal's reach, as its own write, until the close's attempt settles.
    const holdFor = (work: Promise<unknown>) => native.trackClose(work, write);
    return { write, refused, settlement, holdFor };
  }
  let stop: ReturnType<typeof newStop> | undefined;
  let refusedRun: RunIngress | undefined;
  const dispatchCancel = () => {
    const owned = currentRun;
    if (!owned || settledRuns.has(owned)) return undefined;
    // A bound Local send owns cancellation through its signal, including during startup.
    // A second Run.cancel could race the SDK's own stop and rewrite its outcome.
    if (control?.abortOnCancel && owned === run) {
      controller.abort();
      return undefined;
    }
    const pending = cancellations.get(owned);
    if (pending) return pending;
    const attempt = stop ??= newStop();
    const sent = native.dispatch('cancel run', 'run.cancel', () => owned.cancel(), attempt.write);
    cancellations.set(owned, sent);
    void sent.catch(() => {
      refusedRun = owned;
      if (stop === attempt) stop = undefined;
      attempt.refused.resolve({ status: 'failed', error: cursorError('cursor_interrupt_unconfirmed',
        'Cursor refused the cancel. Stopping the run is still owed.') });
    });
    return sent;
  };
  const requestStop = <T>(observe: (attempt: ReturnType<typeof newStop>) => T): T => {
    if (stop) return observe(stop);
    if (refusedRun) { cancellations.delete(refusedRun); refusedRun = undefined; }
    const attempt = stop = newStop();
    const waiting = observe(attempt);
    if (outcome === undefined) {
      if (cancelRequested) dispatchCancel();
      else requestCancel();
    }
    return waiting;
  };
  function announceTurn() {
    if (announced) return;
    announced = true;
    if (!input.manual) pub.event('turn.started', {});
    warnDiscovery();
    stopPublishingWarnings = collaboration.publishWarningsThrough(pub, () => native.diagnostic('cursor_subagent_warning_failed'));
  }

  function warnDiscovery() {
    for (const code of credentialWarnings) {
      if (publishedWarnings.has(code)) continue;
      publishedWarnings.add(code);
      const message = code === cursorCredentialDiscoveryCode ? 'Cursor MCP credential discovery was incomplete.'
        : 'A Cursor MCP credential URL could not be fully traced.';
      pub.event('runtime.warning', { code, message });
      native.diagnostic(code);
    }
  }

  function requestCancel() {
    if (cancelRequested || outcome !== undefined) return;
    cancelRequested = true;
    // A consent callback can reenter here while the receipt is busy. Stop the
    // pending dispatch synchronously and let its guard unwind before recording.
    controller.abort();
    control?.closeMcpApprovals();
    pub.beginTeardown();
    if (marketplace?.pending) dispatchCancel();
    unlock?.cancel();
    marketplace?.cancel();
    mcpAuth?.cancel();
    void observations.post({ kind: 'cancel' });
    void observations.finish();
  }
  // The registry's stop ends a waiting reader with the session's close reason, handing the prompt to the close that
  // follows it. Any other abort is the reader's own departure.
  let handed: CursorWriteWait | undefined;
  const releaseHanded = () => {
    const left = handed;
    handed = undefined;
    left?.depart();
  };
  const onAbort = () => {
    if (promptWait) {
      if (isAgentRuntimeSessionCloseReason(input.signal?.reason)) handed = promptWait;
      else promptWait.depart();
      pub.abandon();
    }
    requestCancel();
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  if (input.signal?.aborted) onAbort();

  function map(observation: CursorObservation) {
    if (observation.kind === 'cancel') {
      dispatchCancel();
      return;
    }
    const { value } = observation;
    try {
      announceTurn();
      warnDiscovery();
      if (observation.kind === 'diagnostic') { native.unknownField(observation.value); return; }
      router.attach(observation);
      switch (observation.kind) {
        case 'late': router.late(value); return;
        case 'connection': router.connection(value); return;
        case 'message': router.message(value); return;
        case 'follow-up': router.message(value); return;
      }
      router.delta(value);
    } catch (cause) {
      mappingFailure ??= native.failure(cause, observation.kind === 'connection' ? 'connection observation' : 'interaction mapping');
      requestCancel();
    }
  }

  const receive: Parameters<CursorIngress['read']>[0]['publish'] = (observation) => {
    map(observation);
    return pub.waitForConsumer();
  };

  async function delta(value: unknown) {
    const current = ingress;
    await post(current ? 'delta' : 'late', value);
    if (current && mappingFailure) throw mappingFailure;
  }

  const done = (async (): Promise<Outcome> => {
    let result: RunResult | undefined;
    let failure: CursorFailure | undefined;
    let nativeError: { cause: unknown; operation: string } | undefined;
    let aborted = false;
    const queuedUsage: unknown[] = [];
    let wait: Promise<RunResult> | undefined;
    let stream: AsyncIterator<unknown> | undefined;
    try {
      // Install session ownership before a native execution observer can reenter close.
      await Promise.resolve();
      try {
        if (!cancelRequested) {
          const learning = input.prepare?.(controller.signal);
          if (learning) for (const warning of await learning) credentialWarnings.add(warning);
        }
      } finally {
        if (!cancelRequested) announceTurn();
        const opening = cancelRequested ? undefined : input.unlocking?.(controller.signal);
        if (opening) unlock = createUnlockPublication(opening, observations, reportRefresh);
        await observations.read({ learn: router.learn, ready: router.ready, publish: receive, limits, holdPublication });
      }
      if (mappingFailure) throw mappingFailure;
      controller.signal.throwIfAborted();
      run = await input.start(delta, controller.signal, (value) => {
        if (ingress) void post('connection', value);
      }, write);
      const entered = run;
      if (!control) currentRun = entered;
      selection?.observeHandle(entered, {
        onMatch() {
          currentRun = entered;
          control?.confirmInitialRun?.();
        },
        onConflict: control?.closeMcpApprovals,
      });
      evidence?.observeHandle();
      control?.runChecked();
      if (cancelRequested) dispatchCancel();
      if (currentRun) steering.ready(currentRun);
      else steering.retire();
      wait = waitForRun(entered);
      void wait.catch(() => undefined);
      entered.supports?.('stream');
      stream = await native.invoke(() => entered.stream());
      while (true) {
        const next = await native.invoke(() => stream!.next());
        if (next.done) break;
        await post('message', next.value);
        if (mappingFailure) throw mappingFailure;
      }
      const settled = await wait;
      marketplace?.begin();
      result = primary.shape(settled);
    } catch (cause) {
      control?.closeMcpApprovals();
      const canceledBeforeSend = control && cancelRequested && !write.dispatched;
      if (canceledBeforeSend) {
        const receipt = control.observer.receipt();
        if (receipt.send === 'prepared' && receipt.cleanup === 'pending') {
          control.observer.refuse(controlReason('canceled', 'send'));
        }
      }
      // Losing the response to agent.send leaves delivery unknown. A later stream or
      // wait failure already has a Run and must not rewrite primary delivery.
      aborted = !!signaledAbort(cause) || (!!canceledBeforeSend && cause instanceof ControlError && cause.reason.code === 'canceled');
      if (!run && write.dispatched && control?.observer.receipt().send === 'dispatched' && (aborted || isCursorTransportFailure(cause))) {
        control.observer.uncertain();
      }
      if (!aborted && (!cancelRequested || (!run && cause !== controller.signal.reason))) {
        nativeError = { cause, operation: 'run' };
        if (!mappingFailure && !cancelRequested) marketplace?.begin();
      }
      if (run) {
        await dispatchCancel()?.catch(() => undefined);
        await observations.finish();
        if (stream?.return) await native.call('close run stream', () => stream!.return!()).catch(() => undefined);
        result = await wait?.then(primary.shape).catch((cause: unknown) => {
          if (signaledAbort(cause)) aborted = true;
          else nativeError ??= { cause, operation: 'wait for run' };
          return undefined;
        });
      }
    } finally {
      ingress = false;
      steering.retire();
      await Promise.allSettled(cancellations.values());
      // An in-flight steer may name a run the SDK has already queued. Drain it under this owner.
      for (const followUp of await steering.queuedRuns()) {
        if (followUp === run) continue;
        currentRun = followUp;
        stop = undefined;
        if (cancelRequested) dispatchCancel();
        const followWait = waitForRun(followUp);
        void followWait.catch(() => undefined);
        try {
          const stream = await native.invoke(() => followUp.stream());
          for await (const value of stream) await post('follow-up', value);
          const next = projectCursorNativeShape('runResult', await followWait, reportField);
          queuedUsage.push(next.usage);
          if (next.status !== 'finished' && result?.status === 'finished') {
            const error = next.error;
            result = { ...result, status: next.status, ...(error ? { error } : {}) };
          }
        } catch (cause) {
          nativeError ??= { cause, operation: 'queued run' };
          await followWait.catch(() => undefined);
        }
      }
      await Promise.allSettled(cancellations.values());
      await unlock?.pending;
      await marketplace?.pending;
      // The drain can reach an MCP result only while finishing, so finish again until no re-read is pending.
      do {
        for (let pending = mcpAuth?.pending; pending; pending = mcpAuth?.pending) await pending;
        await observations.finish();
      } while (mcpAuth?.pending);
      stopWatchingAttempts?.();
      if (!announced) announceTurn();
      warnDiscovery();
      failure = nativeError ? native.failure(nativeError.cause, nativeError.operation) : mappingFailure;
      const status: unknown = result?.status;
      // A stream abort can cross an already definitive native failure in wait().
      outcome = failure || status === 'error' ? 'failed' : aborted ? 'canceled' : status === 'finished' ? 'completed'
        : status === 'cancelled' || (!run && cancelRequested) ? 'canceled' : 'failed';
      if (outcome === 'failed' && !failure) {
        failure = (control && cursorRunFailure(result?.error?.code)) ?? native.failure(result?.error, 'run');
      }
      settlementError = failure?.error;
      try {
        let observed: readonly unknown[] = [];
        pub.finish(() => {
          function report(cause: unknown) {
            failure ??= native.failure(cause, 'output mapping');
            outcome = 'failed';
          }
          if (input.manual && router.compactionFailed && outcome === 'completed') {
            report(new CursorFailure(cursorError('cursor_compaction_failed', 'Cursor reported that summarization failed.')));
          }
          observed = router.flush(() => outcome!, report, closing, result);
          return outcome!;
        }, () => {
          const usage = queuedUsage.length
            ? sumUsage([result?.usage, ...queuedUsage].filter((row) => row !== undefined)) ?? sumUsage(observed)
            : result?.usage ?? (aborted ? interruptedCursorUsage(currentRun) : undefined) ?? sumUsage(observed);
          if (input.usageKey !== undefined) pub.event('usage.observed', cursorCompactionUsage(input.usageKey, usage, outcome !== 'completed'));
          else {
            pub.event('usage.observed', cursorUsage(turnId, usage, outcome !== 'completed'));
            observed.forEach((row, index) => pub.event('usage.observed', cursorUsage(turnId, row, outcome !== 'completed', index)));
          }
          const error = failure?.error ?? settlementError;
          settlementError = error;
          if (error) pub.event('runtime.error', { error });
          if (selection) {
            const canPublish = (value: string) => !display.isProtectedIdentifier(value) && !!display.unchangedNativeValue(value);
            const report = selection.report(canPublish);
            evidence?.publish(report, canPublish, cancelRequested);
            const receipt = control?.observer.receipt();
            const structuredOutput = publishCursorOutput(primary.candidate, outcome!, error?.code, cancelRequested || !!receipt?.canceled,
              report.kind === 'reported' && !receipt?.invalidation && !receipt?.overflow, canPublish);
            pub.terminal({ outcome, structuredOutput, ...(error ? { error } : {}) }, report);
          }
        });
      } finally {
        stopPublishingWarnings?.();
        if (!promptWait) input.signal?.removeEventListener('abort', onAbort);
        observations.retire();
        // A prompt no close took by the turn's end is the reader's own departure.
        releaseHanded();
      }
    }
    return outcome;
  })();
  void done.catch(() => undefined);

  function releaseReader() {
    if (promptWait) {
      if (!handed) promptWait.depart();
      input.signal?.removeEventListener('abort', onAbort);
    }
    stopPublishingWarnings?.();
    pub.abandon();
    if (outcome === undefined) requestCancel();
  }

  const outputs: AsyncIterable<AgentProviderOutput> = {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          const signal = promptWait ? input.signal : undefined;
          signal?.throwIfAborted();
          const pending = pub.next();
          const output = await (signal ? awaitSignal({ operation: pending, signal }) : pending);
          if (output.done || (output.value.kind === 'event' && output.value.event.type === 'turn.completed')) {
            if (promptWait) {
              promptWait.receive();
              input.signal?.removeEventListener('abort', onAbort);
            }
          }
          return output;
        },
        async return() {
          releaseReader();
          return { done: true, value: undefined };
        },
        async throw(cause?: unknown) {
          releaseReader();
          throw cause;
        },
      };
    },
  };

  return {
    turnId, outputs, done, write,
    requestClose(observe?: (attempt: ReturnType<typeof newStop>) => void) {
      closing = true;
      return requestStop(attempt => { observe?.(attempt); return attempt; });
    },
    startup: steering.startup,
    // Close joins a handed prompt's write before releasing the reader's wait on it.
    get handed() { return handed !== undefined; },
    releaseHanded,
    get error() { return settlementError; },
    summary: router.summary,
    // A caller's abort ends its own wait: an interrupt the turn already acted on is accepted, and the
    // turn's own terminal record reports how it ended; one never acted on is canceled.
    async interrupt(signal?: AbortSignal): Promise<AgentProviderTurnInterruptionResult> {
      if (signal?.aborted) return { status: 'canceled' };
      if (outcome !== undefined) return outcome === 'failed' ? { status: outcome, ...(settlementError ? { error: settlementError } : {}) } : { status: outcome };
      return requestStop(attempt => {
        // A refused interrupt can return as soon as identity is known. Close still joins native settlement.
        const response = control ? steering.startup.then<AgentProviderTurnInterruptionResult>(() => {
          if (run && !currentRun) return { status: 'failed', error: cursorError('cursor_interrupt_unconfirmed',
            'Cursor did not confirm the run belongs to this agent. No cancellation was sent to the run.') };
          return attempt.settlement;
        }) : attempt.settlement;
        return attempt.write.wait(response, { signal });
      });
    },
    steer: steering.steer,
  };
}

export type CursorExecution = ReturnType<typeof startCursorRun>;
