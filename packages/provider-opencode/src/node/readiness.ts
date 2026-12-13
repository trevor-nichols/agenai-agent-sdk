// ------------------------------------------------------------------------------------------------
//                readiness.ts - Installed or attached OpenCode, its version, and how it authenticates
// ------------------------------------------------------------------------------------------------

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';
import { createProviderReadiness } from '@agen-ai/provider-kit';

import { openCodeSettleDraft } from './fittedPositions.js';
import type { OpenCodeAuthenticationView } from './authentication/view.js';
import { resolveOpenCodeBinaryPath } from './binary.js';
import { guardError, guardTextFields } from './credentialFields.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { OPENCODE_BACKGROUND_SERVICE_PROTECTION, OpenCodeServerError, type OpenCodeFailureReporter } from './diagnostics.js';
import { createOpenCodeProbeEnvironment } from './environmentVariables.js';
import type { ParsedOpenCodeConfiguration } from './instanceConfiguration.js';
import { createOpenCodeHttpClient } from './transport/client.js';
import { openCodeCompatibilityAdvisory, openCodeVersionFromOutput } from './version.js';
import { probeOpenCodeVersion } from './versionProbe.js';

export interface CreateOpenCodeReadinessOptions {
  readonly configuration: ParsedOpenCodeConfiguration;
  /** Each check reports its failed discovery, inconclusive version probe or unanswered attached server once. */
  readonly failures: OpenCodeFailureReporter;
  /** Replaced in the version, advisory and diagnostics before the readiness is built, so its byte accounting holds. */
  readonly credentials: OpenCodeCredentialGuard;
  /** The latest connections a catalog probe or login read from OpenCode; readiness never starts a server. */
  readonly authentication: () => OpenCodeAuthenticationView | undefined;
  readonly fetch?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly now?: () => Date;
}

function authenticationReport(configuration: ParsedOpenCodeConfiguration, view: OpenCodeAuthenticationView | undefined) {
  const route = configuration.credentials === 'harness-login' ? 'harness_login' as const : 'provider_env' as const;
  return {
    route,
    ...(configuration.credentials === 'harness-login' ? {} : { variables: Object.keys(configuration.credentials.providerEnv).sort() }),
    connections: view === undefined ? 'unknown' as const : view.connections.map(({ credentialId: _credentialId, ...connection }) => connection),
    ...(view === undefined ? {} : { loginMethodIds: view.methods.map((method) => method.methodId) }),
    ...(view?.modelProvider ? { modelProvider: view.modelProvider } : {}),
  };
}

/** Attach mode: the server must answer OpenCode 2's `/api/info` with a record; an API probe, not a version gate. */
async function attachedVersion(options: CreateOpenCodeReadinessOptions, url: string, password: string | undefined,
  signal?: AbortSignal): Promise<string | undefined> {
  const client = createOpenCodeHttpClient({ origin: url, directory: '/', loopbackOnly: false, failures: options.failures,
    ...(password === undefined ? {} : { password }), ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}) });
  try {
    const info = await client.request<unknown>({ operation: 'server.info', method: 'GET', path: '/api/info', ...(signal ? { signal } : {}) });
    if (!info || typeof info !== 'object' || Array.isArray(info)) throw new OpenCodeServerError('opencode_api_unavailable');
    const { version } = info as Record<string, unknown>;
    return typeof version === 'string' ? openCodeVersionFromOutput(version) : undefined;
  } finally {
    client.dispose();
  }
}

/**
 * Any OpenCode version runs; readiness reports it and, past recorded evidence, an advisory. A `--version` that fails,
 * times out or prints no version leaves the version unknown: only `opencode serve` decides whether a session opens.
 */
/** `signal` (an opening's) ends the check: nothing more reaches OpenCode, and it rejects with the signal's reason. */
export function createOpenCodeReadinessCheck(options: CreateOpenCodeReadinessOptions): (signal?: AbortSignal) => Promise<AgentProviderReadiness> {
  const now = options.now ?? (() => new Date());
  const { configuration } = options;
  const { credentials } = options;
  // Its status, reason code and timestamp are the protocol's; its version, message, reason and diagnostics are text.
  const readinessOf = (input: Parameters<typeof createProviderReadiness>[0]) => createProviderReadiness({
    ...guardTextFields(credentials, input, ['version', 'message']), ...(input.reason === undefined ? {} : { reason: guardError(credentials, input.reason) }),
    ...(input.diagnostics === undefined ? {} : { diagnostics: guardedDiagnostics(input.diagnostics) }) });
  /** Readiness data the provider built, fitted labels in it held by position, the rest OpenCode's raw text. */
  function guardedDiagnostics(diagnostics: unknown) {
    const settled = openCodeSettleDraft<typeof diagnostics>(diagnostics);
    return credentials.redactValue(settled.value, settled.fitted) as NonNullable<Parameters<typeof createProviderReadiness>[0]['diagnostics']>;
  }

  return async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const checkedAt = now().toISOString();
    const outputProtection = () => ({ ...credentials.protection(), ...OPENCODE_BACKGROUND_SERVICE_PROTECTION });
    let version: string | undefined;
    if (configuration.server.kind === 'attach') {
      try { version = await attachedVersion(options, configuration.server.url, configuration.server.password, signal); } catch {
        signal?.throwIfAborted();
        options.failures.report(new OpenCodeServerError('opencode_api_unavailable'));
        return readinessOf({ status: 'unavailable', reasonCode: 'opencode_api_unavailable',
          message: 'The attached server did not answer OpenCode 2\'s /api/info.', checkedAt, diagnostics: { outputProtection: outputProtection() } });
      }
    } else {
      const env = createOpenCodeProbeEnvironment(configuration.environment);
      const binaryPath = resolveOpenCodeBinaryPath({ ...(configuration.binaryPath ? { binaryPath: configuration.binaryPath } : {}), env });
      if (!binaryPath) {
        options.failures.report(new OpenCodeServerError('opencode_binary_not_found'));
        return readinessOf({ status: 'missing_executable', reasonCode: 'opencode_binary_not_found',
          message: 'OpenCode was not found; configure binaryPath or install opencode on the PATH.', checkedAt, diagnostics: { outputProtection: outputProtection() } });
      }
      const probe = await probeOpenCodeVersion({ binaryPath, env, ...(signal ? { signal } : {}) });
      signal?.throwIfAborted();
      if ('failure' in probe) options.failures.report(probe.failure);
      else version = probe.version;
    }
    const advisory = openCodeCompatibilityAdvisory(version);
    const view = options.authentication();
    const authentication = authenticationReport(configuration, view);
    const diagnostics = {
      server: configuration.server.kind,
      binaryConfigured: configuration.binaryPath !== undefined,
      homeConfigured: configuration.environment.homePath !== undefined,
      authentication,
      outputProtection: outputProtection(),
      ...(advisory === undefined ? {} : { compatibilityAdvisory: advisory }),
    };
    // OpenCode serves some models with no account (its free `opencode` models): it lists their provider as active.
    if (authentication.route === 'harness_login' && view !== undefined && view.connections.length === 0 && !view.modelProvider?.active) {
      return readinessOf({ status: 'missing_credentials', reasonCode: 'opencode_login_required',
        message: 'OpenCode has no saved account or provider variable; start one of its logins or set a provider variable.',
        checkedAt, ...(version === undefined ? {} : { version }), diagnostics });
    }
    return readinessOf({ status: 'ready', ...(version === undefined ? {} : { version }), checkedAt, diagnostics });
  };
}
