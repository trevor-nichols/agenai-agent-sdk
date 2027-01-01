// ------------------------------------------------------------------------------------------------
//                session.ts - Cursor agent ownership and validated session ports
// ------------------------------------------------------------------------------------------------

import { compareStringsByUnicodeCodePoint, parseAgentOperationCatalog, type AgentOperationInvocationId, type AgentOperationResult,
  type AgentSessionBinding, type AgentSessionId } from '@agen-ai/agent-protocol';
import { isAgentRuntimeDeliveryRefusal, isAgentRuntimeSessionCloseReason, type AgentProviderSession, type AgentProviderTurnExecution,
  type AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import { awaitSignal, createAbortScope } from '@agen-ai/provider-kit';
import type { CursorAuthentication } from './authentication.js';
import { cursorCleanupCompleted, cursorCleanupOwed, cursorCleanupResult, withinCursorDeadline, type CursorCleanup } from './cleanup.js';
import { createCursorCollaboration } from './collaboration.js';
import type { CursorConfiguration, CursorSelections } from './configuration.js';
import type { CursorControlRuntime } from './controls.js';
import { admitCursorSend, verifyCursorSend } from './controlWire.js';
import type { CursorCredentialWarning } from './credentials.js';
import type { CursorDisplay } from './display.js';
import { createCursorIngress } from './ingress.js';
import type { CursorInitialRun } from './initialRun.js';
import { createCursorCloseReport, createCursorJoinedWrite, type CursorCleanupWait, type CursorJoinedWrite,
  type CursorWriteWait } from './joinedWrite.js';
import { CursorFailure, cursorError, isCursorTransportFailure, type CursorNative } from './native.js';
import { CURSOR_CONFIGURATION_FIELDS, CURSOR_DEFAULT_OPTION, CURSOR_DEFAULT_SETTING_SOURCES } from '../index.js';
import type { CursorAgent, CursorProviderOptions } from './options.js';
import { isCursorAbort } from './turnOutcome.js';
import { startCursorRun, type CursorExecution } from './turn.js';
import { awaitCursorApplication } from './rejections.js';
import { cursorTurnMessage } from './turnInput.js';

const unsupported = { kind: 'unsupported' } as const;
const managementOperations = {
  'cursor-archive': { action: 'archive', title: 'Archive conversation',
    description: 'Mark the local Cursor conversation as archived and retain its runs and checkpoints.', confirmation: 'none' },
  'cursor-delete': { action: 'delete', title: 'Delete conversation',
    description: 'Permanently delete the local Cursor conversation, its recorded runs and run events, and its checkpoints.',
    confirmation: 'required' },
  'cursor-unarchive': { action: 'unarchive', title: 'Unarchive conversation',
    description: 'Return the archived local Cursor conversation to idle.', confirmation: 'none' },
} as const;

const nativeOperations = parseAgentOperationCatalog({
  revision: 1,
  operations: [
    ...Object.entries(managementOperations).map(([operationId, { title, description, confirmation }]) => ({
      operationId, revision: 1, kind: 'session_control', title, description, confirmation,
      context: 'session', timing: 'idle_session', executionMode: 'immediate', fields: [], idempotency: 'not_required', resultKind: 'none',
    })),
    {
    operationId: 'cursor-reload-settings', revision: 1, kind: 'session_control', title: 'Reload settings',
    description: 'Ask Cursor to reload the local agent configuration from its settings sources.',
    context: 'session', timing: 'idle_session', executionMode: 'immediate', fields: [],
    confirmation: 'none', idempotency: 'not_required', resultKind: 'none',
  }, {
    operationId: 'cursor-summarize', revision: 1, kind: 'session_control', title: 'Summarize conversation',
    description: 'Run Cursor’s conversation summarizer to free context. Cursor may save a trimmed conversation if summarization fails.',
    context: 'session', timing: 'idle_session', executionMode: 'immediate', fields: [],
    confirmation: 'none', idempotency: 'not_required', resultKind: 'canonical_output',
  }].sort((a, b) => compareStringsByUnicodeCodePoint(a.operationId, b.operationId)),
});

export function createCursorSession(input: {
  agent: CursorAgent; binding: AgentSessionBinding; sessionId: AgentSessionId; cwd: string;
  selections: CursorSelections; auth: CursorAuthentication; catalog: CursorConfiguration;
  options: CursorProviderOptions; display: CursorDisplay; native: CursorNative;
  refreshCredentials: (signal?: AbortSignal, report?: boolean) => Promise<readonly CursorCredentialWarning[]> | undefined;
  refreshExecutedPlugins?: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]>;
  refreshMcpAuth?: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]>;
  unlocking: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]> | undefined;
  onUnheldAttempts: (listener: () => void) => () => void;
  manualConnection: { observe?: (value: unknown) => void };
  closeAgent: (write?: CursorJoinedWrite) => Promise<void>; onClosed: () => void; closeTimeoutMs: number;
  onCloseAttempt?: (attempt: Promise<CursorCleanup>) => void;
  initialRun?: CursorInitialRun;
  controls?: CursorControlRuntime;
  // Each sends its call to Cursor through `native.dispatch` when invoked.
  management: Partial<Record<'archive' | 'unarchive' | 'delete', (write: CursorJoinedWrite) => Promise<unknown>>>;
  onReconfiguration: (work: Promise<unknown>) => void;
  reconfigure?: (selections: CursorSelections, write: CursorJoinedWrite, signal: AbortSignal) =>
    Promise<{ agent: CursorAgent; close: (write?: CursorJoinedWrite) => Promise<void>; abandon: () => Promise<void> }>;
}): { session: AgentProviderSession; disposeSession: () => Promise<void> } {
  const { binding, sessionId, auth, catalog, options, display, native, onClosed, reconfigure, initialRun, management } = input;
  const { controls } = input;
  const settings = controls?.selection.settingSources ?? options.settingSources ?? CURSOR_DEFAULT_SETTING_SOURCES;
  const pluginsEnabled = settings.includes('plugins') || (settings.length === 1 && settings[0] === 'all');
  let agent = input.agent;
  let selections = input.selections;
  let closeCurrent = input.closeAgent;
  const agentDisposals = new Set([closeCurrent]);
  let changing: Promise<unknown> | undefined;
  const collaboration = createCursorCollaboration(display);
  const ingress = createCursorIngress();
  let active: CursorExecution | undefined;
  let latestTurn: CursorExecution | undefined;
  const lifetime = new AbortController();
  let closing = false;
  let closed = false;
  let deleted = false;
  // An operation's write, and the signal whose abort ends its caller's wait.
  type PendingOperation = { work: Promise<unknown>; write: CursorJoinedWrite; signal: AbortSignal };
  let managing: (PendingOperation & { work: Promise<void> }) | undefined;
  let summarizing: PendingOperation | undefined;
  type CloseAttempt = {
    result: Promise<CursorCleanup>;
    stopping?: ReturnType<CursorExecution['requestClose']>;
    write: CursorJoinedWrite;
    report: CursorCleanupWait;
    joined: readonly PendingOperation[];
    prompt?: Pick<PendingOperation, 'work' | 'write'>;
  };
  let closeAttempt: CloseAttempt | undefined;

  function assertIdle() {
    if (active || closing || changing || managing || deleted) throw new CursorFailure(cursorError('cursor_session_busy', 'The Cursor session is busy or closing.'));
    auth.assertRoute();
  }
  async function withSession<T>(callerSignal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (!callerSignal) return run(lifetime.signal);
    const scope = createAbortScope({ ownerSignal: lifetime.signal, callerSignal });
    try { return await run(scope.signal); }
    finally { scope.dispose(); }
  }
  async function settleOperation(invocationId: AgentOperationInvocationId, operation: string, signal: AbortSignal,
    started: () => boolean, run: (write: CursorJoinedWrite) => Promise<void>, beforeRun?: () => void): Promise<AgentOperationResult> {
    const write = createCursorJoinedWrite();
    const pending = Promise.withResolvers<void>();
    const work = pending.promise;
    const pendingManagement = { work, write, signal };
    managing = pendingManagement;
    const clear = () => { if (managing === pendingManagement) managing = undefined; };
    void work.then(clear, clear);
    try { beforeRun?.(); }
    catch (cause) { pending.resolve(); throw cause; }
    const settlement = work.then(() => ({ status: 'completed' } as const), (cause: unknown) => {
      if (!started()) { signal.throwIfAborted(); throw native.failure(cause, operation); }
      if (operation === 'reload settings' && write.dispatched && isCursorTransportFailure(cause)) return { status: 'accepted' } as const;
      return { status: 'failed', error: native.failure(cause, operation).error } as const;
    });
    const receipt = write.wait(settlement, { signal, onDeparture: () => write.unsent({ status: 'canceled' }) });
    pending.resolve(Promise.resolve().then(() => run(write)));
    const result = await receipt;
    if (!started()) signal.throwIfAborted();
    return { invocationId, ...result };
  }
  const marketplace = { unlocking: input.unlocking, onUnheldAttempts: input.onUnheldAttempts,
    ...(input.refreshMcpAuth ? { refreshMcpAuth: input.refreshMcpAuth } : {}),
    ...(pluginsEnabled && input.refreshExecutedPlugins ? { refreshExecutedPlugins: input.refreshExecutedPlugins } : {}) };

  function own(execution: CursorExecution) {
    active = execution;
    const release = () => { if (active === execution) active = undefined; };
    void execution.done.then(release, release);
    return execution;
  }

  function startTurn(turn: AgentProviderStartTurnInput): AgentProviderTurnExecution {
    assertIdle();
    const execution = own(startCursorRun({
      ...turn, sessionId, cwd: input.cwd, native, display, collaboration, ingress, manual: false,
      expectedAgentId: binding.conversationId,
      control: controls && {
        observer: controls.observer, variant: controls.variant,
        runChecked: controls.runChecked, closeMcpApprovals: controls.closeMcpApprovals,
        confirmInitialRun: initialRun?.confirmAgent,
        ...(controls.selection.abortOnCancel && { abortOnCancel: true }),
      },
      prepare: (signal) => input.refreshCredentials(signal, false), ...marketplace,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
      start: async (delta, signal, connection, write) => {
        const message = await cursorTurnMessage(turn.parts, signal);
        if (controls) await verifyCursorSend(controls, agent, display, signal);
        signal.throwIfAborted();
        native.acknowledge('onProviderExecutionStarted', () => turn.onProviderExecutionStarted?.());
        signal.throwIfAborted();
        const mode = turn.interactionMode === 'plan' ? 'plan' : 'agent';
        const selected = controls && admitCursorSend(controls, mode, signal, turn);
        const send = () => native.dispatch('send prompt', 'agent.send', () => agent.send(message, {
          mode, ...selected,
          onDelta: delta,
          local: { onConnectionStateChange: connection },
        }), write, selected?.signal && { isCancellation: isCursorAbort });
        return initialRun ? initialRun.claim(send, selected?.signal) : send();
      },
    }));
    latestTurn = execution;
    return {
      turnId: turn.turnId, outputs: execution.outputs,
      resolveRequest: async () => ({
        status: 'rejected', requestState: 'unavailable',
        error: cursorError('cursor_request_unanswerable', 'Cursor has no headless request response API.'),
      }),
    };
  }

  function close(application: boolean, signal?: AbortSignal) {
    if (signal?.aborted) return cursorCleanupResult(Promise.resolve(cursorCleanupOwed));
    let exit: ((left: boolean) => void) | undefined;
    const observe = (attempt: CloseAttempt) => {
      if (application) {
        // Close's own writes, its agent close and the run's stop, owe a caller who leaves one report of its outcome.
        // An application interrupt's cancel becomes close's own once close joins it; an interrupt caller who had
        // already left keeps its report.
        const reserved = attempt.write.enter(attempt.report);
        const stop = attempt.stopping?.write.enter(attempt.report);
        // Close receives, once it settles, the write of an operation still waited on, or one whose wait the
        // runtime's session close ended just before this close, a reading turn's prompt included. A caller who
        // left on its own is owed the late outcome, and so is this close's caller if close returns first.
        const leftOnItsOwn = (pending: PendingOperation) => pending.write.abandoned && !isAgentRuntimeSessionCloseReason(pending.signal.reason);
        const handedOver = [...attempt.joined.filter(pending => !leftOnItsOwn(pending)), ...(attempt.prompt ? [attempt.prompt] : [])];
        const joined = handedOver.map(({ work, write }) => {
          const wait: CursorWriteWait = write.enter();
          void work.then(wait.receive, wait.receive);
          return wait;
        });
        exit = (left) => {
          if (left) { reserved.depart(); stop?.depart(); }
          else { reserved.receive(); stop?.receive(); }
          for (const wait of joined) wait.depart();
        };
      }
      return attempt.result;
    };
    const cleanup = withinCursorDeadline(input.closeTimeoutMs, () => {
      if (closed) return Promise.resolve(cursorCleanupCompleted);
      if (closeAttempt) return observe(closeAttempt);
      const execution = active;
      const write = createCursorJoinedWrite();
      const pendingManagement = managing;
      const entered = Promise.withResolvers<void>();
      const result = entered.promise.then(async () => {
        const change = changing;
        await pendingManagement?.work.catch(() => undefined);
        // The SDK may acquire an executor before send or summarize returns.
        // Cancellation is already armed. Join startup before disposing the
        // handle, while still dispatching close before joining the stream.
        await execution?.startup;
        // Each owned handle is disposed once per attempt; one whose close failed, reported by its
        // own diagnostic, is still owed once the configuration change and the run have settled.
        const attempted = new Set<typeof closeCurrent>();
        let failed = false;
        const disposeOwned = async () => {
          const owed = [...agentDisposals].filter((dispose) => !attempted.has(dispose));
          for (const dispose of owed) attempted.add(dispose);
          for (const result of await Promise.allSettled(owed.map(async (dispose) => {
            await dispose(write);
            agentDisposals.delete(dispose);
          }))) if (result.status === 'rejected') failed = true;
        };
        await disposeOwned();
        await change?.catch(() => undefined);
        await disposeOwned();
        if ((await current.stopping?.settlement)?.error?.code === 'cursor_interrupt_unconfirmed') return cursorCleanupOwed;
        if (failed) return cursorCleanupOwed;
        await ingress.close();
        collaboration.close();
        closed = true;
        onClosed();
        return cursorCleanupCompleted;
      }).finally(() => { if (closeAttempt === current) closeAttempt = undefined; });
      // Close takes over the prompt of the turn it stops while its reader still waits, or one the registry's stop handed it.
      const handed = latestTurn && (latestTurn.handed || (latestTurn === execution && latestTurn.write.waiting)) ? latestTurn : undefined;
      const current: CloseAttempt = { result, write, report: createCursorCloseReport(result),
        joined: [pendingManagement, summarizing].filter(pending => pending !== undefined),
        ...(handed ? { prompt: { work: handed.done, write: handed.write } } : {}) };
      closeAttempt = current;
      native.trackClose(result, write);
      input.onCloseAttempt?.(result);
      closing = true;
      execution?.requestClose(attempt => { current.stopping = attempt; attempt.holdFor(result); observe(current); });
      if (!current.stopping) observe(current);
      handed?.releaseHanded();
      lifetime.abort();
      ingress.beginClose(execution === undefined);
      entered.resolve();
      return result;
    }, () => exit?.(true));
    const waited = signal ? awaitSignal({ operation: cleanup, signal }).catch(() => { exit?.(true); return cursorCleanupOwed; }) : cleanup;
    return cursorCleanupResult(waited.then(result => { exit?.(false); return result; }));
  }

  const session: AgentProviderSession = {
    binding, startTurn,
    interruption: {
      kind: 'supported',
      interruptTurn({ turnId, signal }) {
        if (latestTurn?.turnId !== turnId) return { status: 'failed', error: cursorError('cursor_turn_not_active', 'The Cursor turn is inactive.') };
        return latestTurn.interrupt(signal);
      },
    },
    steering: {
      kind: 'supported',
      steerTurn({ turnId, parts, signal }) {
        if (active?.turnId !== turnId || closing || parts.some((part) => part.type !== 'text')) {
          return { status: 'rejected', error: cursorError('cursor_steer_unavailable', 'The Cursor turn cannot accept steering.') };
        }
        const text = parts.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n');
        return active.steer(text, signal);
      },
    },
    configuration: {
      kind: 'selectable',
      listConfiguration: (input) => withSession(input?.signal, (signal) => catalog(signal, selections)),
      applyConfigurationSelection({ selection, signal: parentSignal, onProviderExecutionStarted }) {
        assertIdle();
        parentSignal?.throwIfAborted();
        const admitting = Promise.withResolvers<void>();
        changing = admitting.promise;
        try {
          native.acknowledge('onProviderExecutionStarted', () => onProviderExecutionStarted?.());
          lifetime.signal.throwIfAborted();
          parentSignal?.throwIfAborted();
        } finally {
          changing = undefined;
          admitting.resolve();
        }
        if (!reconfigure || selection.value.fieldKind !== 'single_select') {
          return { status: 'failed', error: cursorError('cursor_configuration_unavailable', 'Cursor could not apply the selected setting.', 'invalid_request') };
        }
        const next = new Map(selections);
        const option = selection.value.optionId;
        if ((next.get(selection.key) ?? CURSOR_DEFAULT_OPTION) === option) return { status: 'completed' };
        if (initialRun?.pending) {
          return { status: 'failed', error: cursorError('cursor_configuration_initial_turn_required',
            'Choose settings when opening the conversation or apply them after its first turn.', 'invalid_request') };
        }
        if (selection.key === CURSOR_CONFIGURATION_FIELDS.model) {
          for (const key of next.keys()) if (key.startsWith(CURSOR_CONFIGURATION_FIELDS.parameterPrefix)) next.delete(key);
        }
        next.set(selection.key, option);
        const previous = closeCurrent;
        const write = createCursorJoinedWrite();
        const result = withSession(parentSignal, (signal) => {
          const withdrawn = () => ({ status: write.dispatched ? 'accepted' as const : 'canceled' as const });
          const work = reconfigure(next, write, signal).then(async replacement => {
            if (signal.aborted) {
              await replacement.abandon();
              return withdrawn();
            }
            agentDisposals.add(replacement.close);
            agent = replacement.agent;
            closeCurrent = replacement.close;
            selections = next;
            try {
              await previous(write);
              agentDisposals.delete(previous);
            } catch { /* The session retains the old lease for close to retry. */ }
            return { status: 'completed' } as const;
          }, (cause: unknown) => signal.aborted || (write.dispatched && isCursorTransportFailure(cause)) ? withdrawn()
            : { status: 'failed' as const, error: native.failure(cause, 'apply configuration').error });
          input.onReconfiguration(work);
          return write.observe(work, signal, withdrawn);
        }).finally(() => { if (changing === result) changing = undefined; });
        changing = result;
        return result;
      },
    },
    operations: {
      kind: 'supported',
      listOperations: () => ({ ...nativeOperations, operations: deleted ? [] : nativeOperations.operations.filter(({ operationId }) => {
        const operation = managementOperations[operationId as keyof typeof managementOperations];
        return operation ? typeof management[operation.action] === 'function'
          : operationId === 'cursor-reload-settings' ? typeof agent.reload === 'function' : typeof agent.summarize === 'function';
      }) }),
      invokeOperation: (operation) => withSession(operation.signal, async (signal) => {
        const { invocationId, operationId } = operation.invocation;
        let started = false;
        const start = () => { started = true; native.acknowledge('onProviderExecutionStarted', () => operation.onProviderExecutionStarted?.()); };
        const action = managementOperations[operationId as keyof typeof managementOperations]?.action;
        const manage = action === undefined ? undefined : management[action];
        if (action && manage) {
          assertIdle();
          signal.throwIfAborted();
          return settleOperation(invocationId, action, signal, () => started, async (write) => {
            signal.throwIfAborted();
            if (action === 'delete') await initialRun?.release(write, signal);
            signal.throwIfAborted();
            await manage(write);
            if (action === 'delete') deleted = true;
          }, start);
        }
        if (operationId === 'cursor-reload-settings' && typeof agent.reload === 'function') {
          assertIdle();
          signal.throwIfAborted();
          const reload = agent.reload;
          const owned = agent;
          return settleOperation(invocationId, 'reload settings', signal, () => started, async (write) => {
            await input.refreshCredentials(signal);
            signal.throwIfAborted();
            start();
            signal.throwIfAborted();
            await native.dispatch('reload settings', 'agent.reload', () => reload.call(owned), write, { uncertainOnTransportFailure: true });
          });
        }
        const summarize = agent.summarize;
        if (typeof summarize !== 'function' || operation.invocation.operationId !== 'cursor-summarize') {
          return { invocationId, status: 'failed', error: cursorError('cursor_operation_unavailable', 'The installed Cursor SDK does not offer this operation.') };
        }
        assertIdle();
        const execution = own(startCursorRun({
          sessionId, turnId: operation.observationTurnId, cwd: input.cwd, native, display, collaboration, ingress, manual: true,
          usageKey: `compaction:${invocationId}`, prepare: (signal) => input.refreshCredentials(signal, false), ...marketplace,
          signal,
          start: (_delta, signal, connection, write) => {
            signal.throwIfAborted();
            start();
            signal.throwIfAborted();
            input.manualConnection.observe = connection;
            return native.dispatch('summarize', 'agent.summarize', () => summarize.call(agent), write, { outcome: execution.done });
          },
        }));
        const pendingSummary = { work: execution.done, write: execution.write, signal };
        summarizing = pendingSummary;
        const clear = () => { if (summarizing === pendingSummary) summarizing = undefined; };
        void execution.done.then(clear, clear);
        // A caller's abort ends its own wait at once. A summarize Cursor has is accepted, after asking
        // Cursor to cancel its run: the run's output, its closing item and usage included, still reaches
        // `onOutput`, and its outcome is reported once it settles. One never sent is canceled.
        // Only the runtime's refusal of an output ends delivery, and it is no application failure. An
        // application callback's own failure is reported, and later outputs still reach it.
        let refused = false;
        const reportOutputFailure = (cause: unknown) => {
          if (isAgentRuntimeDeliveryRefusal(cause)) refused = true;
          else native.applicationFailure('onOutput');
        };
        const drained = (async () => {
          try {
            for await (const output of execution.outputs) {
              if (refused) continue;
              await awaitCursorApplication(() => operation.onOutput?.(output), reportOutputFailure);
            }
            return await execution.done;
          } finally { delete input.manualConnection.observe; }
        })();
        const settlement = drained.then(status => ({
          status, ...(status === 'completed' ? { outputText: execution.summary() } : {}),
          ...(status === 'failed' ? { error: execution.error ?? cursorError('cursor_compaction_failed', 'Cursor did not complete compaction.') } : {}),
        }));
        const { write } = execution;
        const receipt = await write.wait(settlement, { signal, onDeparture: () => write.unsent({ status: 'canceled' }) });
        if (!started) {
          signal.throwIfAborted();
          throw new CursorFailure(execution.error ?? cursorError('cursor_compaction_failed', 'Cursor did not complete compaction.'));
        }
        return { invocationId, ...receipt };
      }),
    },
    collaboration: {
      kind: 'supported',
      spawnCollaboration() {
        throw new CursorFailure(cursorError('cursor_subagent_control_unsupported', 'Cursor creates subagents through its own task tool.'));
      },
      controlCollaboration({ control, onProviderExecutionStarted }) {
        const node = control.action === 'inspect' ? collaboration.inspect(control.collaborationId) : undefined;
        if (!node) throw new CursorFailure(cursorError('cursor_subagent_unavailable', 'The Cursor subagent is unavailable for this action.'));
        native.acknowledge('onProviderExecutionStarted', () => onProviderExecutionStarted?.());
        return node;
      },
    },
    managedContent: unsupported, generatedResources: unsupported, environment: unsupported,
    close: ({ signal }) => close(true, signal),
  };
  return { session, disposeSession: () => close(false) };
}
