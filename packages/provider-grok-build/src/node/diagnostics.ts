// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - Content-free native process and ACP reporting
// ------------------------------------------------------------------------------------------------

import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import { AcpProtocolError, AcpRemoteError } from '@agen-ai/acp-transport';
import { GROK_BUILD_FAILURE_EXIT_WAIT_MS } from './constants.js';
import { GrokBuildNativeRuntimeError } from './nativeContracts.js';
import { startGrokBuildProcess, type GrokBuildProcess, type GrokBuildProcessExit, type GrokBuildProcessFactory, type StartGrokBuildProcessInput } from './nativeProcess.js';
import type { GrokBuildCredentialGuard } from './credentials.js';

export function emitGrokBuildDiagnostic(report: ((diagnostic: ProviderDiagnostic) => void) | undefined, event: ProviderDiagnostic,
  guard?: GrokBuildCredentialGuard): void {
  try { report?.(guard?.redactData(event) ?? event); } catch { /* A diagnostic observer does not own the harness. */ }
}

export function protectGrokBuildAcpError(error: Error, guard: GrokBuildCredentialGuard): Error;
export function protectGrokBuildAcpError(error: unknown, guard: GrokBuildCredentialGuard): unknown;
export function protectGrokBuildAcpError(error: unknown, guard: GrokBuildCredentialGuard): unknown {
  if (error instanceof AcpRemoteError) return new AcpRemoteError(
    typeof error.requestId === 'string' ? guard.redact(error.requestId) : error.requestId,
    error.code, guard.redact(error.remoteMessage), guard.redactData(error.data),
  );
  if (error instanceof AcpProtocolError) return new AcpProtocolError(error.reasonCode, guard.redactData(error.diagnostics));
  return error;
}

export function createGrokBuildProcessReporter(options: {
  readonly onDiagnostic?: (event: ProviderDiagnostic) => void;
  readonly harnessLogs?: readonly string[];
  readonly credentialGuard?: GrokBuildCredentialGuard;
}) {
  let child: GrokBuildProcess | undefined;
  let report: Promise<void> | undefined;
  let finishStderr: (() => void) | undefined;
  const snapshot = async () => {
    const running = child;
    const exit = running === undefined ? null : await new Promise<GrokBuildProcessExit | null>((resolve) => {
      const timer = setTimeout(resolve, GROK_BUILD_FAILURE_EXIT_WAIT_MS, null);
      void running.exited.then(
        (result) => { clearTimeout(timer); resolve(result); },
        () => { clearTimeout(timer); resolve(null); },
      );
    });
    const guard = options.credentialGuard;
    const facts = { exitCode: exit?.code ?? null, signal: exit?.signal ?? null,
      stderrBytes: running?.stderrBytes() ?? 0, harnessLogs: options.harnessLogs ?? [] };
    return guard?.redactData(facts) ?? facts;
  };
  const failure = (reasonCode: string) => report ??= (options.onDiagnostic
    ? snapshot().then((facts) => emitGrokBuildDiagnostic(options.onDiagnostic, { reasonCode, ...facts }, options.credentialGuard))
    : Promise.resolve());
  return Object.freeze({
    start(launch: StartGrokBuildProcessInput, factory: GrokBuildProcessFactory = startGrokBuildProcess) {
      const stderr = typeof launch.stderr === 'function' ? options.credentialGuard?.protectStderr(launch.stderr) : undefined;
      finishStderr = stderr?.finish;
      try { child = factory(stderr ? { ...launch, stderr: stderr.write } : launch); return child; }
      catch (error) { void failure('grok_build_process_spawn_failed'); throw error; }
    },
    error(reasonCode: string, cause?: unknown) {
      void failure(reasonCode);
      return new GrokBuildNativeRuntimeError(reasonCode, { cause }, snapshot);
    },
    failure,
    async terminate() {
      try { await child?.terminate(); }
      catch (error) { await failure('grok_build_process_termination_failed'); throw error; }
      finally {
        try { finishStderr?.(); } catch { /* The observer does not own cleanup. */ }
        finishStderr = undefined;
        await report;
      }
    },
  });
}
