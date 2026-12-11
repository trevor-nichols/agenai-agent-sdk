// ------------------------------------------------------------------------------------------------
//                readiness.ts - Native installation, version and credential observations
// ------------------------------------------------------------------------------------------------

import { createProviderReadiness, type ProviderStartupCleanupOwner } from '@agen-ai/provider-kit';
import type { AgentProviderReadinessCheckInput } from '@agen-ai/agent-runtime';
import { GROK_BUILD_AUTHENTICATION_FLOWS } from '../capabilities.js';
import { resolveGrokBuildBinaryPath } from './binary.js';
import { grokBuildLogPaths } from './environmentVariables.js';
import type { GrokBuildNativeRuntimeOptions } from './nativeContracts.js';
import { runGrokBuildBoundedCommand, type confirmGrokBuildAuthentication } from './processProbe.js';
import { grokBuildCompatibilityAdvisory, grokBuildVersionFromVersionOutput } from './version.js';

export function createGrokBuildReadinessCheck(input: {
  readonly native: GrokBuildNativeRuntimeOptions;
  readonly cwd: string;
  readonly probeEnv: Readonly<Record<string, string>>;
  readonly startup: ProviderStartupCleanupOwner;
  readonly readAuthentication: (signal?: AbortSignal) => ReturnType<typeof confirmGrokBuildAuthentication>;
  readonly now?: () => Date;
}) {
  return async ({ signal }: AgentProviderReadinessCheckInput = {}) => {
    signal?.throwIfAborted();
    const checkedAt = (input.now?.() ?? new Date()).toISOString();
    const binaryPath = resolveGrokBuildBinaryPath(input.native);
    if (!binaryPath) return createProviderReadiness({
      checkedAt, status: 'missing_executable', reasonCode: 'grok_build_binary_not_found',
      message: 'Install Grok Build or provide the absolute path to its executable.',
    });

    const versionOutput = await input.startup.run(() => runGrokBuildBoundedCommand({
      command: binaryPath, args: ['--version'], cwd: input.cwd, env: input.probeEnv,
      maxBytes: 1_024, signal, acquireCapacity: input.native.acquireCapacity,
      timeoutMs: input.native.limits?.processStartTimeoutMs,
      diagnostics: { onDiagnostic: input.native.onDiagnostic, harnessLogs: grokBuildLogPaths(input.native.env), credentialGuard: input.native.credentialGuard },
      diagnosticCode: 'grok_build_version_probe_failed',
    }));
    signal?.throwIfAborted();
    const { authMode, inheritedAuth } = input.native;
    const reported = await input.readAuthentication(signal);
    const route = reported.method === 'external_command' ? 'auth_provider' : reported.method ?? authMode;
    const signedIn = reported.status === 'authenticated' ? true
      : reported.status === 'absent' || reported.status === 'rejected' ? false : 'unknown';
    const rawVersion = grokBuildVersionFromVersionOutput(versionOutput) ?? reported.version;
    const version = rawVersion && (input.native.credentialGuard?.redact(rawVersion) ?? rawVersion) === rawVersion
      ? rawVersion : undefined;
    const compatibilityAdvisory = grokBuildCompatibilityAdvisory(version);
    const diagnostics = {
      authentication: inheritedAuth ? { route: 'harness_login', environmentMethod: authMode === 'api_key' ? 'api_key' : 'external_command' }
        : route !== 'harness_login' ? { route }
        : { route, signedIn, ...(signedIn === false ? { loginFlows: GROK_BUILD_AUTHENTICATION_FLOWS } : {}) },
      ...(compatibilityAdvisory ? { compatibilityAdvisory } : {}),
    };
    if (versionOutput === null && !reported.initialized && !inheritedAuth) {
      return createProviderReadiness({
        status: 'missing_executable', checkedAt, diagnostics, reasonCode: 'grok_build_binary_unusable',
        message: 'The selected command did not start a usable Grok Build process.',
      });
    }
    if (route === 'harness_login' && signedIn === false) return createProviderReadiness({
      status: 'missing_credentials', checkedAt, version, diagnostics,
      reason: {
        code: 'grok_build_login_required', message: 'Sign in with Grok Build before opening a session.',
        category: 'authentication', recovery: { kind: 'none' },
      },
    });
    if (reported.status !== 'authenticated') return createProviderReadiness({
      status: 'unavailable', checkedAt, version, diagnostics, reasonCode: 'grok_build_authentication_unavailable',
      message: 'Grok Build could not authenticate using the configured credential mode.',
    });
    return createProviderReadiness({ status: 'ready', checkedAt, version, diagnostics });
  };
}
