// ------------------------------------------------------------------------------------------------
//                command.ts - Owned non-interactive Grok authentication commands
// ------------------------------------------------------------------------------------------------

import { ProviderStartupCleanupError, type CapacityLease, type ProviderDiagnostic } from '@agen-ai/provider-kit';
import type { GrokBuildProcessExit } from '../nativeProcess.js';
import { createGrokBuildProcessReporter } from '../diagnostics.js';

export interface GrokBuildAuthenticationOptions {
  readonly binaryPath: () => string | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly loginTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly acquireCapacity?: () => CapacityLease;
  readonly onDiagnostic?: (diagnostic: ProviderDiagnostic) => void;
  readonly credentialGuard?: import('../credentials.js').GrokBuildCredentialGuard;
  readonly harnessLogs?: readonly string[];
  readonly now?: () => Date;
  readonly onChanged?: () => void;
  readonly retainCleanup?: (error: ProviderStartupCleanupError) => void;
}

type CommandResult = Readonly<{
  exit: GrokBuildProcessExit | null;
  stopped: boolean;
  stderrBytes: number;
}>;

export interface GrokBuildAuthenticationCommand {
  readonly started: boolean;
  readonly finished: Promise<CommandResult>;
  readonly reportFailure: (reasonCode: string) => Promise<void>;
}

interface CommandOutput {
  readonly stdout: (chunk: Uint8Array) => void;
  readonly stderr?: (chunk: Uint8Array) => void;
  readonly finish: () => void;
}

export function startAuthenticationCommand(
  options: GrokBuildAuthenticationOptions,
  args: readonly string[],
  signal: AbortSignal,
  output?: CommandOutput,
  diagnosticCode = args[0] === 'models' ? 'grok_build_account_probe_failed'
    : args[0] === 'logout' ? 'grok_build_logout_failed' : 'grok_build_login_failed',
): GrokBuildAuthenticationCommand {
  signal.throwIfAborted();
  const command = options.binaryPath();
  if (command === undefined) throw new Error('The installed Grok Build executable was not found.');
  const capacity = options.acquireCapacity?.();
  const reporter = createGrokBuildProcessReporter(options);
  let child;
  try {
    child = reporter.start({
      command,
      args,
      cwd: options.cwd,
      env: { ...options.env },
      stderr: output?.stderr ?? 'ignore',
      gracefulStdinMs: 0,
      terminationGraceMs: options.cancelGraceMs ?? 2_000,
    });
  } catch (error) {
    capacity?.release();
    throw error;
  }
  child.stdin.end();
  if (output === undefined) child.stdout.resume();
  else child.stdout.on('data', output.stdout);
  const stdoutEnded = Promise.withResolvers<void>();
  child.stdout.once('end', stdoutEnded.resolve);
  child.stdout.once('close', stdoutEnded.resolve);
  child.stdout.once('error', stdoutEnded.resolve);

  let stopped = false;
  const cleanupFailure = Promise.withResolvers<never>();
  const abort = () => {
    stopped = true;
    void reporter.terminate().catch(cleanupFailure.reject);
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();

  const cleanup = async () => {
    await reporter.terminate();
    capacity?.release();
  };
  const finished = (async (): Promise<CommandResult> => {
    let exit: GrokBuildProcessExit | null = null;
    try {
      exit = await Promise.race([
        child.exited.catch(() => null),
        cleanupFailure.promise.catch(() => null),
      ]);
      if (!stopped) {
        // Read a final line without a newline, but never let a descendant with an inherited pipe delay cleanup.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([stdoutEnded.promise, new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 250);
          })]);
          if (!stopped) output?.finish();
        } finally {
          clearTimeout(timer);
        }
      }
      if ((!stopped && exit?.code !== 0) || signal.reason?.name === 'TimeoutError') await reporter.failure(diagnosticCode);
      return { exit, stopped, stderrBytes: child.stderrBytes() };
    } finally {
      signal.removeEventListener('abort', abort);
      // Keep the capacity lease if native cleanup could not be confirmed.
      try {
        await cleanup();
      } catch (error) {
        const retained = new ProviderStartupCleanupError([error], cleanup);
        options.retainCleanup?.(retained);
        throw retained;
      }
    }
  })();
  return { started: child.pid > 0, finished, reportFailure: reporter.failure };
}
