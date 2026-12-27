// ------------------------------------------------------------------------------------------------
//                processTransport.ts - Codex app-server stdio process transport
// ------------------------------------------------------------------------------------------------

import { StringDecoder } from 'node:string_decoder';
import { callCodexApplication, discardCodexCallbackResult } from './applicationCallbacks.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage } from './protocol.js';
import type { CodexAppServerTransport } from './transport.js';
import { codexFailureWithoutExit, createCodexProcessFailureReporter } from './diagnostics.js';
import { resolveCodexHome } from './homeLayout.js';
import { CODEX_MESSAGE_BACKLOG_LIMIT, createCodexMessageBacklog } from './messageBacklog.js';
import {
  CodexAppServerProcessExitError,
  CodexAppServerProcessTransportError,
  type CodexAppServerProcess,
  type CodexAppServerProcessTransportOptions,
} from './processTransport/contracts.js';
import {
  DEFAULT_TERMINATION_GRACE_PERIOD_MS,
  DEFAULT_TERMINATION_KILL_WAIT_MS,
  codexAppServerArgs,
  resolvePositiveTimeoutMs,
  validateCodexAppServerBinaryPath,
} from './processTransport/helpers.js';
import { codexStdoutFrame, codexStdoutFrameUnknown } from './processTransport/frames.js';
import { codexDeclaredMessage } from './nativeFields.js';
import { createCodexInboundReceivers } from './processTransport/receivers.js';
import { defaultCodexProcessSpawner } from './processTransport/spawner.js';
import { codexStartTimeout, watchCodexStartDeadline } from './processTransport/startDeadline.js';
import { createCodexSelectionWatch } from './turn/selectionWatch.js';
import { watchCodexAccount } from './verification/continuity.js';
import { checkCodexKeyLaunch } from './environmentVariables.js';
import { createCodexProcessOutput } from './processTransport/startupOutput.js';
import { watchCodexStdioDrain } from './processTransport/stdioDrain.js';
import { createCodexProcessTermination } from './processTransport/termination.js';

export {
  CodexAppServerProcessExitError,
  CodexAppServerProcessTransportError,
  type CodexAppServerProcess,
  type CodexAppServerProcessSpawnOptions,
  type CodexAppServerProcessSpawner,
  type CodexAppServerProcessTransportOptions,
  type CodexAppServerPurpose,
  type CodexAppServerStartDeadline,
} from './processTransport/contracts.js';
export { validateCodexAppServerBinaryPath } from './processTransport/helpers.js';

type CodexProcessExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;

const transportClosed = () => new CodexAppServerProcessTransportError(
  'codex_app_server_transport_closed',
  'Codex app-server process transport is closed.',
);

/** Hears every 'error' the process emits; a custom spawn's process only promises `once`. */
function onEveryError(child: CodexAppServerProcess, listener: (error: Error) => void): void {
  child.once('error', (error) => { onEveryError(child, listener); listener(error); });
}

// ------------------------------------------------------------------------------------------------
//                Transport
// ------------------------------------------------------------------------------------------------

export function createCodexAppServerProcessTransport(
  { apiKey: suppliedKey, ...options }: CodexAppServerProcessTransportOptions,
): CodexAppServerTransport {
  const binaryPath = validateCodexAppServerBinaryPath(options.binaryPath);
  const workingDirectory = options.workingDirectory.trim();
  if (!workingDirectory) {
    throw new CodexAppServerProcessTransportError(
      'codex_working_directory_missing',
      'Codex app-server needs a working directory.',
    );
  }
  const terminationGracePeriodMs = resolvePositiveTimeoutMs(
    options.terminationGracePeriodMs,
    DEFAULT_TERMINATION_GRACE_PERIOD_MS,
    'terminationGracePeriodMs',
  );
  const terminationKillWaitMs = resolvePositiveTimeoutMs(
    options.terminationKillWaitMs,
    DEFAULT_TERMINATION_KILL_WAIT_MS,
    'terminationKillWaitMs',
  );
  if (options.learningTimeoutMs !== undefined && (!Number.isSafeInteger(options.learningTimeoutMs) || options.learningTimeoutMs <= 0)) {
    throw new CodexAppServerProcessTransportError(
      'codex_app_server_request_timeout_invalid',
      'requestTimeoutMs must be a positive safe integer.',
      { value: options.learningTimeoutMs },
    );
  }
  const selection = options.turnSelectionEvidence ? createCodexSelectionWatch() : undefined;
  const account = options.verifyAuthority && watchCodexAccount(options.authMode);
  const verifiedApiKey = options.authMode === 'api_key' && options.verifyAuthority !== undefined;
  options.verifyAuthority?.();
  let apiKey = options.authMode === 'api_key' ? (suppliedKey ? suppliedKey() : options.env.OPENAI_API_KEY) : undefined;
  if (verifiedApiKey && !suppliedKey) throw new Error('Verified Codex login requires a private API key.');
  if (suppliedKey && apiKey) checkCodexKeyLaunch(apiKey, options.env, [binaryPath, workingDirectory], verifiedApiKey);
  const learningTimeoutMs = options.learningTimeoutMs;
  const output = createCodexProcessOutput({
    awaitConfiguration: options.awaitOwnConfiguration ?? false,
    ...(options.stderr === undefined ? {} : { sink: options.stderr }),
    ...(options.onFailure === undefined ? {} : { report: options.onFailure }),
  });
  const failures = createCodexProcessFailureReporter(output.report);
  let stderrBytes = 0;
  const deadline = watchCodexStartDeadline(options.startDeadline, (ms) => fail(codexStartTimeout(ms, stderrBytes)), verifiedApiKey);
  let child: CodexAppServerProcess;
  try {
    child = callCodexApplication(() => (options.spawner ?? defaultCodexProcessSpawner)(
      binaryPath,
      codexAppServerArgs({ authMode: options.authMode, env: options.env, verifiedApiKey }),
      { cwd: workingDirectory, env: options.verifyAuthority ? { ...options.env } : options.env,
        stdio: 'pipe', windowsHide: true, purpose: options.purpose ?? 'session' },
    ));
    if (typeof child?.once !== 'function') {
      discardCodexCallbackResult(child);
      throw new TypeError('The Codex launcher did not return a process synchronously.');
    }
  } catch (error) {
    deadline.stop();
    failures.end(codexFailureWithoutExit('codex_app_server_spawn_failed'));
    output.finishStartup();
    throw new CodexAppServerProcessTransportError(
      'codex_app_server_spawn_failed',
      'Codex app-server could not be started.',
      { message: error instanceof Error ? error.message : String(error) },
    );
  }
  const stdioDrain = watchCodexStdioDrain(child.stdout, child.stderr);
  const inbound = createCodexMessageBacklog();
  const receivers = createCodexInboundReceivers();
  let closed = false;
  let processTerminated = false;
  let exitObserved: CodexProcessExit | null = null;
  let closePromise: Promise<void> | null = null;
  let terminalError: Error | null = null;
  let inputFailure: Error | null = null;
  const exit = Promise.withResolvers<void>();
  const termination = createCodexProcessTermination({
    child,
    exited: () => processTerminated,
    exit: exit.promise,
    graceMs: terminationGracePeriodMs,
    killWaitMs: terminationKillWaitMs,
    outlived: () => new CodexAppServerProcessTransportError(
      'codex_app_server_shutdown_timeout',
      'Codex app-server process did not exit after SIGTERM and SIGKILL.',
      { pid: child.pid, terminationGracePeriodMs, terminationKillWaitMs, stderrBytes },
    ),
  });

  /** Ends Codex's process group; a teardown that fails reaches the reporter once, however often it is retried. */
  async function terminate(): Promise<void> {
    try {
      await termination.terminate();
    } catch (error) {
      const reasonCode = error instanceof CodexAppServerProcessTransportError ? error.reasonCode : 'codex_app_server_shutdown_failed';
      failures.teardownFailed(codexFailureWithoutExit(reasonCode, stderrBytes));
      throw error;
    }
  }

  function removeProcessListeners(): void {
    child.off('exit', onExit);
    child.off('close', onClose);
  }

  function markProcessTerminated(): void {
    processTerminated = true;
    exit.resolve();
  }

  const exitError = (status: CodexProcessExit) =>
    new CodexAppServerProcessExitError({ exitCode: status.code, signal: status.signal, stderrBytes });

  /** The failure that already ended Codex, including an exit whose last output is still being read. */
  function currentFailure(): Error | null {
    return terminalError ?? (exitObserved ? exitError(exitObserved) : null);
  }

  /** Only the failure the reporter takes as the first ends Codex: every waiting reader fails and its group is ended. */
  function settle(error: Error, status?: CodexProcessExit): void {
    const first = failures.end({
      reasonCode: error instanceof CodexAppServerProcessTransportError ? error.reasonCode : 'codex_app_server_process_error',
      exitCode: status?.code ?? null,
      signal: status?.signal ?? null,
      stderrBytes,
    });
    // A failed input was reported first: the end it waited for fails every reader with it.
    if (terminalError || (!first && inputFailure === null)) return;
    terminalError = inputFailure ?? error;
    deadline.stop();
    sealOutput();
    receivers.rejectAll(terminalError);
    output.finishStartup();
    void terminate().catch(() => undefined);
  }

  /**
   * Codex's input failed, which says nothing about what it received: the failure that ends Codex, so nothing more is
   * sent and Codex is shut down, but what it still answers is read until its exit or another failure ends the transport.
   */
  function failInput(error: Error): void {
    if (closed || stdoutSealed || exitObserved || terminalError || inputFailure) return;
    if (!failures.end({ reasonCode: 'codex_app_server_stdin_failed', exitCode: null, signal: null, stderrBytes })) return;
    inputFailure = error;
    deadline.stop();
    output.finishStartup();
    readPastBacklog();
    void terminate().catch(() => undefined);
  }

  /** A failure while Codex runs that the provider did not cause by closing; an exit already explains any later one. */
  function fail(error: Error): void {
    if (closed || stdoutSealed || exitObserved) return;
    settle(error);
  }

  function onExit(code: number | null, signal: NodeJS.Signals | null): void {
    markProcessTerminated();
    // A process that survived the close's kill and exits later: what it wrote before is read first.
    if (closed && !stdoutSealed && closePromise === null) void stdioDrain.afterExit().then(endOutput);
    if (closed || stdoutSealed || exitObserved) return;
    const status: CodexProcessExit = { code, signal };
    exitObserved = status;
    deadline.stop();
    output.finishStartup();
    void stdioDrain.afterExit().then(() => {
      if (!stdoutSealed) settle(exitError(status), status);
    });
  }

  function onClose(code: number | null, signal: NodeJS.Signals | null): void {
    markProcessTerminated();
    if (closed && !stdoutSealed && closePromise === null) endOutput();
    if (closed || stdoutSealed || exitObserved) return;
    settle(exitError({ code, signal }), { code, signal });
  }

  const failsWith = (reasonCode: string, message: string) => (error: Error) => {
    fail(new CodexAppServerProcessTransportError(reasonCode, message, { message: error.message, stderrBytes }));
  };

  child.once('exit', onExit);
  child.once('close', onClose);
  // An 'error' nobody listens for is uncaught in the application's process, so these listeners are never removed.
  onEveryError(child, failsWith('codex_app_server_process_error', 'Codex app-server process failed.'));
  child.stdin.on('error', (error: Error) => failInput(new CodexAppServerProcessTransportError(
    'codex_app_server_stdin_failed', 'Codex app-server stdin failed.', { message: error.message, stderrBytes })));
  child.stdout.on('error', failsWith('codex_app_server_stdout_failed', 'Codex app-server stdout failed.'));
  child.stderr.on('error', failsWith('codex_app_server_stderr_failed', 'Codex app-server stderr failed.'));
  child.stderr.on('data', (chunk: Buffer | string) => {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    stderrBytes += bytes.byteLength;
    output.writeStderr(bytes, stderrBytes);
  });
  child.stderr.once('close', output.endStderr);
  const additiveFieldIgnored = (fieldPath: readonly string[]): void =>
    failures.messageIgnored({ ...codexFailureWithoutExit('codex_app_server_field_ignored', stderrBytes), fieldPath });
  function acceptLine(line: string, finalFragment = false): void {
    if (!stdoutSealed && terminalError) return;
    try {
      const message = codexStdoutFrame(line);
      if (codexStdoutFrameUnknown(message)) failures.messageIgnored(codexFailureWithoutExit('codex_app_server_message_ignored', stderrBytes));
      if (typeof message === 'string') return;
      const declared = codexDeclaredMessage(message, additiveFieldIgnored);
      deadline.received(declared);
      account?.received(declared);
      selection?.received(declared);
      inbound.push(declared);
      receivers.flush(inbound);
    } catch (error) {
      if (stdoutSealed) {
        const code = finalFragment ? 'codex_app_server_stdout_fragment_discarded' : 'codex_app_server_invalid_stdout';
        failures.messageIgnored(codexFailureWithoutExit(code, stderrBytes));
      } else fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  // One pipe chunk may contain many lines. Retain its unparsed suffix when the
  // application falls behind, then resume stdout only after it takes a frame.
  const decoder = new StringDecoder('utf8');
  let pending = '';
  let offset = 0;
  let stdoutEnded = false;
  let stdoutSealed = false;
  /** A close began, or the process is being shut down: every line is read as it arrives, past the backlog. */
  let unbounded = false;
  let backpressured = false;
  let resumeScheduled = false;

  function readLines(): void {
    while (stdoutSealed || (!terminalError && (unbounded || inbound.size() < CODEX_MESSAGE_BACKLOG_LIMIT))) {
      const newline = pending.indexOf('\n', offset);
      if (newline < 0) {
        pending = pending.slice(offset);
        offset = 0;
        if (stdoutEnded && pending) {
          const last = pending;
          pending = '';
          acceptLine(last, stdoutSealed);
        }
        break;
      }
      const line = pending.slice(offset, newline);
      offset = newline + 1;
      acceptLine(line);
    }
    if (stdoutSealed) return;
    const full = !unbounded && inbound.size() >= CODEX_MESSAGE_BACKLOG_LIMIT;
    if (full) child.stdout.pause();
    if (full === backpressured) return;
    backpressured = full;
    stdioDrain.setBackpressured(full);
    if (!full && !terminalError) child.stdout.resume();
  }

  function readPastBacklog(): void {
    if (unbounded || stdoutSealed) return;
    unbounded = true;
    // What the pipe already handed Node is admitted now: each read also emits it to `readStdout`.
    while (child.stdout.read() !== null) { /* admitted through the 'data' listener */ }
    readLines();
  }

  function appendStdout(chunk: Buffer | string): void {
    pending += typeof chunk === 'string' ? chunk : decoder.write(chunk);
  }

  function readStdout(chunk: Buffer | string): void {
    appendStdout(chunk);
    readLines();
  }

  function endStdout(): void {
    pending += decoder.end();
    stdoutEnded = true;
    readLines();
  }

  function sealOutput(): void {
    if (stdoutSealed) return;
    stdoutSealed = true;
    child.stdout.pause();
    child.stdout.off('data', readStdout);
    child.stdout.off('end', endStdout);
    stdioDrain.stop();
    for (let chunk = child.stdout.read() as Buffer | string | null; chunk !== null; chunk = child.stdout.read()) {
      appendStdout(chunk);
    }
    pending += decoder.end();
    stdoutEnded = true;
    readLines();
    // Only the fully drained connection can settle observed activity. Failed openings
    // and materialized sessions both pass here, including a refused or canceled resume.
    selection?.retire();
  }

  function takeAcceptedMessage(): CodexAppServerInboundMessage | undefined {
    const message = inbound.shift();
    if (message && backpressured && !resumeScheduled && !stdoutSealed && !closed && !terminalError) {
      resumeScheduled = true;
      // A synchronous teardown snapshot only includes already accepted frames.
      queueMicrotask(() => {
        resumeScheduled = false;
        if (!stdoutSealed) readLines();
      });
    }
    return message;
  }

  child.stdout.on('end', endStdout).on('data', readStdout);

  async function closeTransport(): Promise<void> {
    apiKey = undefined;
    closed = true;
    selection?.stop();
    deadline.stop();
    // Codex's answers to what was sent keep arriving while it shuts down: every line is read until its process is gone.
    readPastBacklog();
    // The provider closing ends any configuration read, so held output leaves now rather than at the bound.
    output.finishStartup();
    try {
      await terminate();
    } finally {
      // A process that outlived its kill keeps its listeners and its output, so what it still answers is read and a
      // retried close, or its own exit, ends them.
      if (processTerminated) endOutput();
    }
  }

  /** What the closed process's exit ends: its output, its waiting readers, and its listeners and pipes. */
  function endOutput(): void {
    if (stdoutSealed) return;
    sealOutput();
    receivers.rejectAll(transportClosed());
    output.close();
    removeProcessListeners();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }

  return {
    ...(selection && { selection }),
    ...(options.verifyAuthority && {
      verifyAuthority: options.verifyAuthority, assertAccountCurrent: account?.assertCurrent, guardAccountReads: account?.guardReads,
    }),
    ...(verifiedApiKey && { finishVerifiedLogin() {
      if (options.startDeadline && deadline.remainingMs() === 0) throw codexStartTimeout(options.startDeadline.timeoutMs, stderrBytes);
      deadline.stop();
    } }),
    ...(options.authMode === 'api_key' ? { takeApiKey() {
      const value = apiKey;
      apiKey = undefined;
      return value;
    } } : {}),
    failure: currentFailure,
    exited: () => exit.promise,
    takeAcceptedMessage,
    sealOutput,
    readPastBacklog,
    outputBackpressured: () => backpressured && !stdoutSealed,
    controlReceiptProblem: (reason) => output.report(codexFailureWithoutExit(reason, stderrBytes)),
    callSettledAfterWait: (method, outcome) => output.callSettled({ ...codexFailureWithoutExit(outcome, stderrBytes), operation: method }),
    turnWaitingForPrevious: () => failures.turnWaitingForPrevious(codexFailureWithoutExit('codex_turn_waiting_for_previous_turn', stderrBytes)),
    requestTimedOut: () => failures.requestTimedOut(codexFailureWithoutExit('codex_app_server_request_timeout', stderrBytes)),
    additiveFieldIgnored,
    configuration: Object.freeze({
      cwd: workingDirectory,
      ...(options.verifyAuthority
        ? { codexHome: options.env.CODEX_HOME, verifiedHome: options.verifiedHome }
        : { codexHome: resolveCodexHome(options.env) }),
      environment: () => options.env,
      ...(options.authMode === 'api_key' ? { apiKey: true } : {}),
      ...(learningTimeoutMs === undefined ? {} : { boundMs: learningTimeoutMs }),
    }),
    settleStartup: output.settleStartup,
    reportConfiguration: output.notice,
    async send(message: CodexAppServerOutboundMessage): Promise<void> {
      const failure = currentFailure() ?? inputFailure;
      if (failure) throw failure;
      if (closed) throw transportClosed();
      deadline.sent(message);
      account?.sent(message);
      selection?.sent(message);
      const line = `${JSON.stringify(message)}\n`;
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(line, (error?: Error | null) => {
          if (!error) {
            resolve();
            return;
          }
          reject(new CodexAppServerProcessTransportError(
            'codex_app_server_stdin_write_failed',
            'Failed to write to Codex app-server stdin.',
            { message: error.message, stderrBytes },
          ));
        });
      });
    },
    receive(signal?: AbortSignal): Promise<CodexAppServerInboundMessage> {
      const message = takeAcceptedMessage();
      if (message) return Promise.resolve(message);
      if (terminalError) return Promise.reject(terminalError);
      if (closed && stdoutSealed) return Promise.reject(transportClosed());
      if (signal?.aborted) {
        return Promise.reject(new CodexAppServerProcessTransportError(
          'codex_app_server_receive_aborted',
          'Codex app-server process transport receive aborted.',
        ));
      }
      return receivers.wait(signal);
    },
    close(): Promise<void> {
      closePromise ??= closeTransport().catch((error: unknown) => {
        closePromise = null;
        throw error;
      });
      return closePromise;
    },
  };
}
