// ------------------------------------------------------------------------------------------------
//                processProbe.ts - Bounded CLI and sessionless ACP discovery
// ------------------------------------------------------------------------------------------------

import { ControlError, createAbortScope, ProviderStartupCleanupError, type ProviderStartupCleanupOwner } from '@agen-ai/provider-kit';
import { startAuthenticationCommand, type GrokBuildAuthenticationOptions } from './authentication/command.js';
import { GrokBuildAuthenticationProbeError, type GrokBuildAcpAttestation } from './acpLifecycle.js';
import { openGrokBuildConnection } from './connection.js';
import { grokBuildPermissionModesFromHelp, type GrokBuildEffectiveSettings } from './effectiveSettings.js';
import type { GrokBuildNativeRuntimeOptions } from './nativeContracts.js';
import { grokControlledProcessArgs } from './controls/updatePolicy.js';
import { grokBuildLogPaths } from './environmentVariables.js';

export async function runGrokBuildBoundedCommand(input: {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly maxBytes: number;
  readonly preserveIndentation?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly acquireCapacity: GrokBuildNativeRuntimeOptions['acquireCapacity'];
  readonly diagnostics: Pick<GrokBuildAuthenticationOptions, 'onDiagnostic' | 'harnessLogs' | 'credentialGuard'>;
  readonly diagnosticCode: string;
}): Promise<string | null> {
  const scope = createAbortScope({
    callerSignal: input.signal, deadline: new Date(Date.now() + (input.timeoutMs ?? 5_000)),
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    if (scope.signal.aborted) return null;
    const command = startAuthenticationCommand({
      binaryPath: () => input.command, cwd: input.cwd, env: input.env, acquireCapacity: input.acquireCapacity,
      ...input.diagnostics,
    }, input.args, scope.signal, {
      stdout(chunk) {
        bytes += chunk.byteLength;
        if (bytes > input.maxBytes) scope.abort();
        else chunks.push(Buffer.from(chunk));
      },
      finish() {},
    }, input.diagnosticCode);
    const result = await command.finished;
    if (!scope.signal.aborted && !result.stopped && result.exit?.code === 0) {
      const text = Buffer.concat(chunks).toString('utf8');
      return input.preserveIndentation ? text.trimEnd() : text.trim();
    }
    if (!input.signal?.aborted) await command.reportFailure(input.diagnosticCode);
    return null;
  } finally {
    scope.dispose();
  }
}

/** Read installed syntax without starting an agent or sending sign-in material. */
export async function readGrokBuildControlProbe(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly command: string;
  readonly cwd: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
  readonly check: () => void;
  readonly noAutoUpdate?: true;
}, args: readonly ['--version'] | readonly ['--help'] | readonly ['agent', '--help']) {
  const { native, command, cwd, probeEnv, signal, check } = input;
  check();
  signal.throwIfAborted();
  const output = await runGrokBuildBoundedCommand({
    command, args: grokControlledProcessArgs(input, args), cwd, env: probeEnv, signal,
    preserveIndentation: args[0] !== '--version',
    maxBytes: args[0] === '--version' ? 1_024 : 256 * 1_024,
    timeoutMs: native.limits?.processStartTimeoutMs,
    acquireCapacity: native.acquireCapacity,
    diagnostics: { onDiagnostic: native.onDiagnostic, harnessLogs: grokBuildLogPaths(probeEnv), credentialGuard: native.credentialGuard },
    diagnosticCode: args[0] === '--version' ? 'grok_build_version_probe_failed' : 'grok_build_help_probe_failed',
  });
  signal.throwIfAborted();
  check();
  if (!output) throw new ControlError('unavailable', 'discover');
  return output;
}

export async function readGrokBuildSettings(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly binaryPath: string;
  readonly cwd: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}) {
  const { native, binaryPath, cwd, probeEnv, signal } = input;
  const help = await runGrokBuildBoundedCommand({
    command: binaryPath,
    args: ['--help'],
    cwd,
    env: probeEnv,
    maxBytes: 256 * 1_024,
    signal,
    timeoutMs: native.limits?.processStartTimeoutMs,
    acquireCapacity: native.acquireCapacity,
    diagnostics: { onDiagnostic: native.onDiagnostic, harnessLogs: grokBuildLogPaths(native.env), credentialGuard: native.credentialGuard },
    diagnosticCode: 'grok_build_help_probe_failed',
  });
  signal.throwIfAborted();
  const connection = await openGrokBuildConnection(native, cwd, signal, native.authMode !== 'harness_login');
  try {
    const { settings, observationSequence } = connection.attestation;
    const configuration: GrokBuildEffectiveSettings = Object.freeze({
      ...settings,
      permissionModes: grokBuildPermissionModesFromHelp(help),
    });
    return { settings: configuration, observationSequence };
  } finally {
    try {
      await connection.dispose();
    } catch (error) {
      throw new ProviderStartupCleanupError([error], connection.dispose);
    }
  }
}

export async function confirmGrokBuildAuthentication(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly startup: ProviderStartupCleanupOwner;
  readonly cwd: string;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly status: 'authenticated' | 'absent' | 'rejected' | 'unknown';
  readonly initialized?: true;
  readonly version?: string;
  readonly method?: NonNullable<GrokBuildAcpAttestation['authentication']>['method'];
}> {
  const signal = input.signal ?? new AbortController().signal;
  return input.startup.run(async () => {
    const scope = createAbortScope({ callerSignal: signal,
      deadline: new Date(Date.now() + (input.native.limits?.processStartTimeoutMs ?? 5_000)) });
    try {
      const control = await openGrokBuildConnection(input.native, input.cwd, scope.signal, 'if_available');
      try {
        const { authentication, agentVersion } = control.attestation;
        return { status: authentication ? 'authenticated' : 'absent', initialized: true,
          version: agentVersion, method: authentication?.method };
      } finally {
        try { await control.dispose(); }
        catch (error) { throw new ProviderStartupCleanupError([error], control.dispose); }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ProviderStartupCleanupError) throw error;
      if (error instanceof GrokBuildAuthenticationProbeError) return { status: error.status, initialized: true,
        version: error.version, method: error.method };
      return { status: 'unknown' };
    } finally { scope.dispose(); }
  });
}
