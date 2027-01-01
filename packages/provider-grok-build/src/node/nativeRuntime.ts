// ------------------------------------------------------------------------------------------------
//                nativeRuntime.ts - One native `grok agent stdio` process, ACP connection and session
// ------------------------------------------------------------------------------------------------

import { realpath } from 'node:fs/promises';

import { createAcpStandardSessionOperations } from '@agen-ai/acp-transport/client';
import { AcpClientError } from '@agen-ai/acp-transport';
import { createAbortScope, createCleanupScope, ProviderStartupCleanupError } from '@agen-ai/provider-kit';

import { grokBuildLaunchOptions } from '../controlTypes.js';
import { createGrokBuildAcpBoundary } from './acpBoundary.js';
import { closeGrokBuildAcpSession, initializeGrokBuildAcpSession } from './acpLifecycle.js';
import {
  GROK_BUILD_ACP_LIMITS,
  GROK_BUILD_CANCEL_GRACE_MS,
  GROK_BUILD_FAILURE_EXIT_WAIT_MS,
  GROK_BUILD_PROCESS_START_TIMEOUT_MS,
} from './constants.js';
import { createGrokBuildEnvironmentObservation, type GrokBuildEnvironmentObservation } from './environment/observation.js';
import { createGrokBuildEnvironmentTransport } from './environment/transport.js';
import { createGrokBuildProcessReporter } from './diagnostics.js';
import { grokBuildLogPaths } from './environmentVariables.js';
import { createGrokBuildAcpClient } from './unknownMessages.js';
import { bindSandboxProcess } from './controls/sandbox.js';
import { createGrokBuildLaunch } from './launch.js';
import { createGrokBuildContextUsageState } from './mapperTypes.js';
import type { GrokBuildProcess } from './nativeProcess.js';
import {
  GrokBuildNativeRuntimeError,
  type GrokBuildMaterializedSession,
  type GrokBuildNativeRuntimeInput,
  type GrokBuildNativeRuntimeOptions,
} from './nativeContracts.js';
import { applyGrokBuildSessionSettings, assertGrokBuildPermissionMode, createGrokBuildSessionSettingsMemory } from './sessionSettings.js';
import { createGrokBuildIgnoredResponseCounter } from './unmatchedResponses.js';
import { drainGrokBuildTurnTransport } from './turnPublication.js';
import { createGrokBuildTokenUsage } from './usage.js';
import { createGrokBuildBranchPositionReader } from './sessionBranch.js';

export { GrokBuildNativeRuntimeError } from './nativeContracts.js';
export type { GrokBuildMaterializedSession, GrokBuildNativeRuntimeOptions } from './nativeContracts.js';

/** ACP rejects pending requests as soon as Grok's output closes; Grok's exit or the client's close follows shortly. */
const GROK_OUTPUT_CLOSED_REASONS = new Set(['acp_peer_closed', 'acp_client_closed']);

function settledWithin(promise: Promise<unknown>, milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    void promise.then(() => { clearTimeout(timer); resolve(); });
  });
}

async function drainIfAlreadyExited(child: GrokBuildProcess, transportClosed: Promise<unknown>) {
  try { child.assertAlive(); }
  catch { await drainGrokBuildTurnTransport(transportClosed); }
}

// ------------------------------------------------------------------------------------------------
//                Factory
// ------------------------------------------------------------------------------------------------

export function createGrokBuildNativeRuntimeFactory(
  options: GrokBuildNativeRuntimeOptions,
): (input: GrokBuildNativeRuntimeInput) => Promise<GrokBuildMaterializedSession> {
  return async (input) => {
    const cleanup = createCleanupScope();
    const process = createGrokBuildProcessReporter({ ...options, harnessLogs: grokBuildLogPaths(options.env) });
    const reportDeadline = <Value>(request: Promise<Value>, reasonCode: string): Promise<Value> => request.catch((error: unknown) => {
      if (error instanceof AcpClientError && error.reasonCode === 'acp_request_deadline_exceeded') void process.failure(reasonCode);
      throw error;
    });
    let startedProcess = false;
    const failure = Promise.withResolvers<Error>();
    let settledFailure: Error | undefined;
    const fail = (error: Error) => {
      settledFailure ??= error;
      failure.resolve(error);
    };
    /** A startup that failed because Grok exited, closed its output or broke ACP fails with that process failure. */
    const startupProcessFailure = async (error: unknown): Promise<GrokBuildNativeRuntimeError | undefined> => {
      if (settledFailure === undefined && error instanceof AcpClientError && GROK_OUTPUT_CLOSED_REASONS.has(error.reasonCode)) {
        await settledWithin(failure.promise, GROK_BUILD_FAILURE_EXIT_WAIT_MS);
      }
      return settledFailure instanceof GrokBuildNativeRuntimeError && settledFailure.processDiagnostics ? settledFailure : undefined;
    };
    let closed = false;
    const { control } = input;
    const requestOptions = { timeoutMs: options.limits?.requestTimeoutMs ?? 30_000 };
    let nativeClose: Promise<void> | undefined;
    let closeOwned: (() => Promise<void> | undefined) | undefined;
    let environment: GrokBuildEnvironmentObservation | null = null;
    const dispose = async () => {
      closed = true;
      environment?.dispose();
      await cleanup.dispose();
    };
    const startup = createAbortScope({
      ownerSignal: input.source.signal,
      callerSignal: input.signal,
      deadline: new Date(Date.now() + (options.limits?.processStartTimeoutMs ?? GROK_BUILD_PROCESS_START_TIMEOUT_MS)),
    });
    try {
      startup.signal.throwIfAborted();
      if (!input.source.isCurrent()) throw new GrokBuildNativeRuntimeError('grok_build_environment_source_changed');
      const workspaceRoot = await realpath(input.workingDirectory);
      const execution = control?.execution;
      const permissionMode = control ? execution?.selection.permissionMode : input.settings?.permissionMode;
      control?.check();
      const launch = createGrokBuildLaunch(options, permissionMode, workspaceRoot, control?.launch, execution?.selection);
      const boundary = createGrokBuildAcpBoundary({
        onModels: options.onModels, openingTrust: input.openingTrust, ...(control && { control }),
      });
      cleanup.defer(() => boundary.close());
      startup.signal.throwIfAborted();
      if (!input.source.isCurrent()) throw new GrokBuildNativeRuntimeError('grok_build_environment_source_changed');
      const capacity = options.acquireCapacity();
      let child: GrokBuildProcess;
      try {
        input.onProviderExecutionStarted?.();
        control?.check();
        child = process.start(launch, options.processFactory);
        startedProcess = true;
      } catch (error) {
        capacity.release();
        const launchFailure = process.error('grok_build_process_spawn_failed', error);
        fail(launchFailure);
        throw launchFailure;
      }
      cleanup.defer(async () => {
        await process.terminate();
        capacity.release();
      });
      if (execution) {
        const { selection, observer } = execution;
        if (selection.noAutoUpdate) observer.sent('noAutoUpdate', 'launch.noAutoUpdate', true);
        if (selection.permissionMode) observer.sent('permissionMode', 'launch.permissionMode', selection.permissionMode);
        for (const field of grokBuildLaunchOptions) {
          if (Object.hasOwn(selection, field)) observer.sent(field, `launch.${field}`, selection[field]);
        }
        if (selection.sandboxProfile) observer.sent('sandboxProfile', 'launch.sandboxProfile', selection.sandboxProfile);
        const threshold = selection.autoCompactThresholdPercent;
        if (threshold !== undefined) observer.sent('autoCompactThresholdPercent', 'session.auto_compact_threshold_percent', threshold);
        if (selection.webSettings) observer.sent('webSettings', 'profile.webSettings', selection.webSettings);
        if (selection.instructionFiles) observer.sent('instructionFiles', 'paths.extra_rule_dirs', selection.instructionFiles);
        if (selection.nativeSources) observer.sent('nativeSources', 'profile.nativeSources', selection.nativeSources);
      }
      // The client never gets Grok's stderr, so its diagnostics hold only transport notes and no Grok stderr
      // line can pass for an ignored response.
      const client = createGrokBuildAcpClient(options, {
        stdout: child.stdout,
        stdin: child.stdin,
        schemaProfile: 'v0.11.4',
        schemaChannel: 'unstable',
        unmatchedResponses: 'ignore',
        limits: GROK_BUILD_ACP_LIMITS,
        outboundRequestIdPrefix: 'agenai-grok-',
        extensions: boundary.extensions,
        reverseRequestHandlers: boundary.reverseRequestHandlers,
        notificationHandlers: boundary.notificationHandlers,
        onFatalError: (error) => fail(
          process.error('grok_build_acp_protocol_failed', error),
        ),
      });
      cleanup.defer(() => client.dispose());
      // Runs before the client closes, which would stop writing answers: every open request gets Grok's cancel.
      cleanup.defer(() => boundary.drain(options.limits?.cancelGraceMs ?? GROK_BUILD_CANCEL_GRACE_MS));
      if (control) {
        closeOwned = () => {
          if (!nativeClose && !closed && !settledFailure && control.canClose() && control.nativeSessionId) {
            boundary.cancelHeldRequests();
            nativeClose = reportDeadline(closeGrokBuildAcpSession(client, control.nativeSessionId, requestOptions, true),
              'grok_build_session_close_timeout').then(() => control.closed());
          }
          return nativeClose;
        };
      }
      void client.closed.then((result) => {
        if (!closed && result.kind !== 'disposed') {
          fail(process.error('grok_build_acp_transport_failed', result.error));
        }
      });
      let exitDrain: Promise<void> | undefined;
      const drainOnExit = () => exitDrain ?? drainIfAlreadyExited(child, client.closed);
      // Process exit can precede pipe delivery. ACP closure means all readable frames were handled.
      const afterStdout = async (reasonCode: string) => {
        exitDrain ??= drainGrokBuildTurnTransport(client.closed);
        await exitDrain;
        if (!closed && settledFailure === undefined) fail(process.error(reasonCode));
      };
      void child.exited.then(
        ({ code }) => afterStdout(code === 0 ? 'grok_build_process_exited' : 'grok_build_process_failed'),
        () => afterStdout('grok_build_process_spawn_failed'),
      );

      const session = await initializeGrokBuildAcpSession({
        client,
        boundary,
        ...(control && { control, onInitialized: () => bindSandboxProcess(control, child, () => closed) }),
        clientInfo: options.clientInfo,
        authMode: options.authMode,
        workspaceRoot,
        env: options.env,
        providerThreadId: input.providerThreadId,
        branchSource: input.branchSource,
        pluginDirs: input.pluginDirs,
        ...(input.onProviderThreadCreated ? { onProviderThreadCreated: input.onProviderThreadCreated } : {}),
        signal: startup.signal,
        requestTimeoutMs: options.limits?.requestTimeoutMs,
      });
      options.onModels?.(session.attestation.settings, session.attestation.observationSequence);
      if (!control) assertGrokBuildPermissionMode(input.settings?.permissionMode, boundary.sessionState().permissionMode);
      const settingsMemory = input.settingsMemory ?? createGrokBuildSessionSettingsMemory();
      const applySettings: GrokBuildMaterializedSession['applySettings'] = (settings, signal, onProviderExecutionStarted, selection) =>
        control ? Promise.reject(new GrokBuildNativeRuntimeError('grok_build_control_frozen')) : applyGrokBuildSessionSettings({
          client: { request: (method, params, requestOptions) =>
            reportDeadline(client.request(method, params, requestOptions), 'grok_build_configuration_timeout') },
          providerThreadId: session.providerThreadId,
          resumed: session.resumed,
          own: session.attestation.settings,
          processModels: boundary.processModels,
          settings,
          memory: settingsMemory,
          state: boundary.sessionState,
          recordConfiguration: boundary.recordConfiguration,
          selectedEffort: selection?.selectedEffort,
          omissions: selection?.omissions,
          onProviderExecutionStarted,
          ...(signal === undefined ? {} : { signal }),
          requestTimeoutMs: options.limits?.requestTimeoutMs,
        });
      if (!control) await applySettings(input.settings ?? {}, startup.signal, undefined,
        input.effortOmissions === undefined ? undefined : { omissions: input.effortOmissions });

      const transport = createGrokBuildEnvironmentTransport({
        client,
        sessionId: session.providerThreadId,
        workspaceRoot,
        assertCurrent() {
          if (closed || !input.source.isCurrent()) throw new GrokBuildNativeRuntimeError('grok_build_environment_source_changed');
        },
      });
      environment = createGrokBuildEnvironmentObservation({
        transport,
        source: input.source,
        sessionId: session.providerThreadId,
        workspaceRoot,
        commands: boundary.commands,
        onDeadline: fail,
      });
      cleanup.defer(() => environment?.drain());
      const onSourceAbort = () => {
        environment?.dispose();
        fail(new GrokBuildNativeRuntimeError('grok_build_environment_source_changed'));
      };
      input.source.signal.addEventListener('abort', onSourceAbort, { once: true });
      cleanup.defer(() => input.source.signal.removeEventListener('abort', onSourceAbort));
      startup.signal.throwIfAborted();

      const standard = createAcpStandardSessionOperations(client);
      return Object.freeze<GrokBuildMaterializedSession>({
        ...session,
        ...(control && { control }),
        drainOnExit,
        reportFailure: process.failure,
        readBranchPosition: createGrokBuildBranchPositionReader({
          client, sessionId: session.providerThreadId, requestOptions,
          reportTimeout: () => { void process.failure('grok_build_session_info_timeout'); },
        }),
        prompt(params, requestOptions) {
          return reportDeadline(standard.prompt(params, requestOptions), 'grok_build_prompt_timeout');
        },
        environment,
        commands: boundary.commands,
        client,
        failure: failure.promise,
        async assertAuthority() {
          await input.revalidateSource();
          if (closed || !input.source.isCurrent()) throw new GrokBuildNativeRuntimeError('grok_build_environment_source_changed');
          child.assertAlive();
        },
        isIdle: () => boundary.heldRequests() === 0,
        async cancelActiveOperations() { boundary.cancelHeldRequests(); },
        workspaceRoot,
        contextUsage: createGrokBuildContextUsageState(),
        tokenUsage: createGrokBuildTokenUsage(),
        sessionState: boundary.sessionState,
        modeObservation: boundary.modeObservation,
        async setMode(modeId, expected, signal) {
          if (control) throw new GrokBuildNativeRuntimeError('grok_build_control_frozen');
          let acknowledged = expected;
          await reportDeadline(client.request('session/set_mode', { sessionId: session.providerThreadId, modeId }, {
            ...requestOptions, signal,
            onBeforeWrite() {
              if (boundary.modeObservation() !== expected) throw new GrokBuildNativeRuntimeError('grok_build_mode_superseded');
            },
            onResponseReceived(response) {
              if (response.kind === 'result') acknowledged = boundary.recordMode(modeId);
            },
          }), 'grok_build_mode_set_timeout');
          return acknowledged;
        },
        launchPermissionMode: permissionMode,
        applySettings,
        takeUnrestoredSettings: () => settingsMemory.unrestored.splice(0),
        takeIgnoredResponses: createGrokBuildIgnoredResponseCounter(client),
        bindTurnRoute: boundary.bindTurnRoute,
        async dispose() {
          if (closeOwned) closeOwned();
          else if (!nativeClose && !closed && session.attestation.closeSession && !settledFailure) {
            boundary.cancelHeldRequests();
            nativeClose = reportDeadline(closeGrokBuildAcpSession(client, session.providerThreadId, requestOptions),
              'grok_build_session_close_timeout');
          }
          // Local cleanup can be retried after a failed close, but it cannot confirm the native result.
          try { await nativeClose; } finally { await dispose(); }
        },
      });
    } catch (error) {
      const startupError = await startupProcessFailure(error) ?? error;
      if (startedProcess && startup.signal.reason?.name === 'TimeoutError') {
        void process.failure('grok_build_process_start_timeout');
      } else if (startedProcess && !startup.signal.aborted && startupError === error) {
        void process.failure('grok_build_process_start_failed');
      }
      try {
        try { await closeOwned?.(); } finally { await dispose(); }
      } catch (cleanupError) {
        throw new ProviderStartupCleanupError([startupError, cleanupError], dispose);
      }
      throw startupError;
    } finally {
      startup.dispose();
    }
  };
}
