// ------------------------------------------------------------------------------------------------
//                interactionOperations.ts - Qualified Codex session operations - App-server client
// ------------------------------------------------------------------------------------------------

import { callCodexApplication } from './applicationCallbacks.js';
import type {
  AgentError,
  AgentOperationInvocation,
  AgentOperationResult,
  AgentTurnId,
} from '@agen-ai/agent-protocol';
import type {
  AgentProviderEventOutput,
  AgentProviderExecutionStartedObserver,
  AgentProviderOutputObserver,
} from '@agen-ai/agent-runtime';

import { CodexAppServerRequestError, type CodexAppServerClient } from './client.js';
import { codexMethodUnoffered, codexUnsupportedError } from './client/unoffered.js';
import {
  codexCompactionStep,
  createCodexCompactionHold,
  type CodexCompactionObservation,
  type CodexCompactionStep,
} from './compactionMessages.js';
import { codexSessionSelections } from './configurationCatalog.js';
import { withCodexDisplay } from './displayText.js';
import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from './interactionCatalog.js';
import { codexProviderRefs, createCodexRuntimeEvent } from './mapperEvent.js';
import { mapCodexAppServerMessage } from './mapper.js';
import type { CodexRuntimeMappingContext } from './mapperTypes.js';
import { trackCodexOpenOperationItems } from './operationOpenItems.js';
import type { CodexWorkReceipt } from './session/sessionClose.js';
import type { CodexSessionThreads } from './sessionThreads.js';
import { assertVerifiedCodexThread } from './session/verifiedThread.js';
import type { CodexSessionMaterialization } from './turn/contracts.js';
import { codexTurnFlush } from './turn/flush.js';
import { createCodexItemPublication, type CodexItemPublication } from './turn/publicationQueue.js';
import { guardCodexDiagnostic } from './mapperDiagnostics.js';
import { createCodexCallWaiters, waitForCodexCaller, type CodexCallWaiters } from './client/joinedCall.js';
import { createCodexStartAbort } from './turn/teardown.js';
import type { CodexTokenUsage } from './usage.js';
import { withCodexDeadline } from './deadline.js';
import { codexRecord, isCodexAppServerNotification, type CodexAppServerInboundMessage, type CodexJsonValue } from './protocol.js';

// ------------------------------------------------------------------------------------------------
//                Exact Compaction Protocol
// ------------------------------------------------------------------------------------------------

/** Bounds the compaction turn's own messages; session traffic around it does not count. */
const CODEX_COMPACTION_MAX_MESSAGES = 128;
const CODEX_COMPACTION_CANCELLATION_TIMEOUT_MS = 5_000;

type CodexCompactionTerminal = Readonly<{ terminal: 'completed' | 'failed' | 'canceled'; error?: AgentError }>;

function operationError(code: string, message: string) {
  return Object.freeze({ category: 'unknown' as const, code, message, recovery: { kind: 'unknown' as const } });
}

async function publishCompactionObservations(input: Readonly<{
  message: CodexAppServerInboundMessage;
  step: CodexCompactionStep;
  context: CodexRuntimeMappingContext;
  threads: CodexSessionThreads;
  usage: CodexTokenUsage;
  publication: CodexItemPublication;
  nativeTurnId: string | null;
  onOutput?: AgentProviderOutputObserver;
}>): Promise<void> {
  const { message, step } = input;
  const preceding: AgentProviderEventOutput[] = [];
  const publish = async (output: AgentProviderEventOutput): Promise<void> => {
    preceding.push(output);
    await callCodexApplication(() => input.onOutput?.(output));
  };
  input.threads.observe(message);
  input.usage.observe(message, input.nativeTurnId);
  if (step.kind === 'compaction' && isCodexAppServerNotification(message)
    && (message.method === 'item/started' || message.method === 'item/completed')) {
    const route = input.publication.route(message, input.context);
    const mapped = route.dropped ? [] : route.map(() => mapCodexAppServerMessage(message, input.context, { contextCompactionTrigger: 'manual' }).events);
    for (const output of [...route.notices, ...input.publication.accept(mapped, input.context, { nativeItem: true })]) await publish(output);
  }
  if (step.kind === 'warning') {
    for (const output of mapCodexAppServerMessage(message, input.context).events) await publish(output);
  }
  if (step.kind === 'compaction' && step.terminal === 'canceled' && step.error && isCodexAppServerNotification(message)) {
    const params = codexRecord(message.params);
    await publish(withCodexDisplay(input.context.display!, () => createCodexRuntimeEvent(input.context, message.method, params, {
      type: 'runtime.error', providerRefs: codexProviderRefs(params), payload: { error: step.error! },
    })));
  }
  if (step.kind === 'compaction' && step.terminal && step.terminal !== 'completed') {
    for (const output of codexTurnFlush(input.publication, { kind: 'turn', settlement: step.terminal }, input.context)) await publish(output);
  }
  if (step.kind === 'compaction' && step.terminal) input.usage.settle(step.terminal);
  const observed = input.usage.drain({
    sessionId: input.context.sessionId, turnId: input.context.turnId, occurredAt: input.context.occurredAt,
  }, preceding);
  for (const output of observed) await callCodexApplication(() => input.onOutput?.(output));
}

/** Reads until the compaction turn ends; `exceeded` explains a compaction that never does. */
async function readCompactionTurn(
  read: () => Promise<CodexAppServerInboundMessage>,
  step: (message: CodexAppServerInboundMessage) => Promise<CodexCompactionStep>,
  exceeded: string,
): Promise<CodexCompactionTerminal> {
  for (let counted = 0; counted < CODEX_COMPACTION_MAX_MESSAGES;) {
    const observed = await step(await read());
    if (observed.kind !== 'compaction') continue;
    counted += 1;
    if (observed.terminal) return { terminal: observed.terminal, ...(observed.error ? { error: observed.error } : {}) };
  }
  throw new Error(exceeded);
}

/** Codex names the compaction's turn only in `turn/started`, which may follow its receipt: the cancel reads on until it does. */
async function cancelCompaction(input: Readonly<{
  client: CodexAppServerClient;
  threadId: string;
  turnId: () => string | null;
  step: (message: CodexAppServerInboundMessage) => Promise<CodexCompactionStep>;
}>): Promise<CodexCompactionTerminal> {
  return withCodexDeadline(CODEX_COMPACTION_CANCELLATION_TIMEOUT_MS, async (signal) => {
    const read = () => input.client.readMessage(signal);
    for (let counted = 0; input.turnId() === null;) {
      if (counted === CODEX_COMPACTION_MAX_MESSAGES) {
        throw new Error('Codex compaction cancellation is uncertain before the provider turn is observed.');
      }
      const observed = await input.step(await read());
      if (observed.kind !== 'compaction') continue;
      counted += 1;
      if (observed.terminal) return { terminal: observed.terminal, ...(observed.error ? { error: observed.error } : {}) };
    }
    const waiters = createCodexCallWaiters('interrupt'); // This interrupt is owed by teardown.
    await waitForCodexCaller(input.client.interruptTurn({ threadId: input.threadId, turnId: input.turnId()!, signal, waiters }), signal);
    return readCompactionTurn(read, input.step, 'Codex compaction cancellation did not reach a terminal boundary.');
  });
}

/** An invocation outside the catalog is refused before anything acquires a process that could write. */
export function assertCodexOperationInvocation(invocation: AgentOperationInvocation): void {
  if (invocation.operationId !== CODEX_COMPACT_CONTEXT_OPERATION_ID || invocation.expectedRevision !== 1 || invocation.values.length !== 0) {
    throw new Error('Codex operation invocation is outside the qualified catalog.');
  }
}

function operationResult(
  invocation: AgentOperationInvocation,
  settled: CodexCompactionTerminal,
): AgentOperationResult {
  if (settled.terminal !== 'failed') return { invocationId: invocation.invocationId, status: settled.terminal };
  return {
    invocationId: invocation.invocationId,
    status: 'failed',
    error: settled.error ?? operationError('codex_context_compaction_failed', 'Codex could not compact the session context.'),
  };
}

/** A compaction carries no model overrides. Only the current thread can establish its pair. */
async function verifyCompaction(state: CodexSessionMaterialization, timeoutMs: number, operation: AbortSignal): Promise<void> {
  const { client, context, threadId, observations, turns, environment } = state;
  const { verification, settings } = observations;
  if (!verification) return;
  try {
    await client.withinRequestTimeout(timeoutMs, operation, async (signal) => {
      await turns.previousTurnEnd(signal);
      verification.assertSelection(settings.configuration());
      await verification.verify(client, signal);
      const read = await client.readThread({ threadId, includeTurns: false, signal });
      assertVerifiedCodexThread(verification, read, context.workingDirectory, { method: 'thread/read', threadId });
      const thread = codexRecord(codexRecord(read).thread);
      const configuration = settings.configuration();
      verification.assertSelection(configuration);
      const selected = codexSessionSelections(configuration);
      if (codexRecord(thread.status).type !== 'idle' || thread.model !== selected.get('model')
        || thread.reasoningEffort !== selected.get('reasoning_effort')) {
        throw new Error('codex_compaction_selection_unverified');
      }
    });
    environment.assertCurrent(operation);
  } catch {
    operation.throwIfAborted();
    throw new Error('codex_verification_refused');
  }
}

/**
 * Subagent requests, their resolutions and collaboration items that arrive during compaction are put
 * back for the next turn, which surfaces or answers them exactly as if they had arrived between turns.
 */
export async function invokeCodexSessionOperation(input: Readonly<{
  state: CodexSessionMaterialization;
  requestTimeoutMs: number;
  invocation: AgentOperationInvocation;
  observationTurnId: AgentTurnId;
  sessionStopped: AbortSignal;
  signal?: AbortSignal;
  onProviderExecutionStarted?: AgentProviderExecutionStartedObserver;
  waiters: CodexCallWaiters<'compaction'>;
  onOutput?: AgentProviderOutputObserver;
  /** `thread/compact/start` passed every check and goes to Codex. */
  onAdmitted?: () => void;
  /** What Codex's answer to `thread/compact/start` says of a native turn for it. */
  onReceipt?: (outcome: CodexWorkReceipt) => void;
  now: () => Date;
}>): Promise<AgentOperationResult> {
  assertCodexOperationInvocation(input.invocation);
  const { client, context: session, threadId, usage, observations } = input.state;
  const { display, threads, verification } = observations;
  let observation: CodexCompactionObservation = {
    turnId: null,
    itemId: null,
    itemStarted: false,
    itemCompleted: false,
  };
  const mappingContext = {
    sessionId: session.sessionId,
    turnId: input.observationTurnId,
    providerThreadId: threadId,
    workingDirectory: session.workingDirectory,
    display,
  } as const;
  const nextTurn = createCodexCompactionHold();
  const compactionFrames = verification ? new WeakSet<CodexAppServerInboundMessage>() : undefined;
  const publication = createCodexItemPublication();
  let acknowledged = false;
  let terminalObserved = false;
  let outputFailed = false;
  let readInterrupted = false;
  const publish = input.onOutput;
  const opened = publish && trackCodexOpenOperationItems({ publish, stopped: input.sessionStopped, signal: input.signal,
    context: () => ({ ...mappingContext, occurredAt: input.now().toISOString() }) });
  const outputSignal = input.signal ? AbortSignal.any([input.signal, input.sessionStopped]) : input.sessionStopped;
  const onOutput: AgentProviderOutputObserver = async (output) => {
    if (publish === undefined) return;
    try {
      input.sessionStopped.throwIfAborted();
      opened?.observe(output);
      await waitForCodexCaller(Promise.resolve(callCodexApplication(() => publish(output))),
        outputSignal, () => input.sessionStopped.throwIfAborted());
    } catch (error) {
      outputFailed = true;
      throw error;
    }
  };
  const step = async (message: CodexAppServerInboundMessage): Promise<CodexCompactionStep> => {
    const queued = compactionFrames && !compactionFrames.has(message);
    const guarded = guardCodexDiagnostic(message, verification?.protects);
    const observed = withCodexDisplay(display, () => codexCompactionStep(guarded, threadId, queued ? null : observation));
    if (observed.kind === 'held') nextTurn.hold(message);
    if (observed.kind === 'compaction') {
      observation = observed.observation;
      terminalObserved ||= observed.terminal !== undefined;
    }
    await publishCompactionObservations({
      message: guarded,
      step: observed,
      context: { ...mappingContext, occurredAt: input.now().toISOString() },
      threads,
      usage,
      publication,
      nativeTurnId: queued ? null : observation.turnId,
      onOutput,
    });
    return observed;
  };
  try {
    if (verification) await verifyCompaction(input.state, input.requestTimeoutMs, outputSignal);
    let admitted = false;
    const startAbort = createCodexStartAbort(input.signal, () => admitted);
    let response: CodexJsonValue;
    try {
      response = await client.startThreadCompaction({
        threadId,
        waiters: input.waiters,
        ...(startAbort.signal === undefined ? {} : { signal: startAbort.signal }),
        onProviderExecutionStarted: () => callCodexApplication(() => input.onProviderExecutionStarted?.()),
        onAdmitted: () => {
          admitted = true;
          client.selectionWatch?.trackCompaction(compactionFrames);
          input.onAdmitted?.();
        },
      });
      acknowledged = true;
      input.onReceipt?.('accepted');
    } catch (error) {
      const outcome = !admitted ? 'unsent' : error instanceof CodexAppServerRequestError ? 'refused' : 'unknown';
      if (outcome === 'unknown') verification?.invalidate();
      input.onReceipt?.(outcome);
      if (!codexMethodUnoffered(error, 'thread/compact/start')) {
        if (admitted) {
          for (let pending = client.takePendingMessage(); pending; pending = client.takePendingMessage()) {
            const observed = await step(pending);
            if (observed.kind === 'compaction' && observed.terminal) {
              return operationResult(input.invocation, { terminal: observed.terminal, error: observed.error });
            }
          }
        }
        throw error;
      }
      return { invocationId: input.invocation.invocationId, status: 'failed',
        error: codexUnsupportedError('codex_context_compaction_unsupported', 'The running Codex does not offer thread/compact/start.') };
    } finally {
      startAbort.cleanup();
    }
    if (response === null || typeof response !== 'object' || Array.isArray(response)) {
      throw new Error('Codex thread/compact/start returned an invalid response.');
    }

    const read = async () => {
      try {
        return await client.readMessage(input.signal);
      } catch (error) {
        readInterrupted = input.signal?.aborted === true;
        throw error;
      }
    };
    return operationResult(input.invocation,
      await readCompactionTurn(read, step, 'Codex compaction exceeded the bounded protocol message limit.'));
  } catch (error) {
    let failure = error;
    if (readInterrupted) {
      try {
        return operationResult(input.invocation, await cancelCompaction({
          client,
          threadId,
          turnId: () => observation.turnId,
          step,
        }));
      } catch (cancellationError) {
        failure = cancellationError;
      }
    }
    if (acknowledged && !terminalObserved) verification?.invalidate();
    if (observation.turnId && !terminalObserved) {
      usage.settle('canceled');
      if (!outputFailed) {
        const context = { ...mappingContext, occurredAt: input.now().toISOString() };
        const settlement = readInterrupted ? 'canceled' : 'failed';
        for (const output of codexTurnFlush(publication, { kind: 'turn', settlement }, context)) await callCodexApplication(() => onOutput(output));
        for (const output of usage.drain(context)) await callCodexApplication(() => onOutput(output));
      }
    }
    throw failure;
  } finally {
    client.selectionWatch?.trackCompaction(undefined);
    opened?.release();
    client.restoreMessages(nextTurn.take());
  }
}
