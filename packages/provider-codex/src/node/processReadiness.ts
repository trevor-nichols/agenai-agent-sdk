// ------------------------------------------------------------------------------------------------
//                processReadiness.ts - Codex app-server process readiness checks
// ------------------------------------------------------------------------------------------------

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';
import { createProviderReadiness } from '@agen-ai/provider-kit';

import {
  codexAuthenticationDiagnostics,
  codexLoginRequired,
  codexRouteRefused,
  codexRouteSignedIn,
  CODEX_LOGIN_FLOWS,
  type CodexAccountSummary,
  readCodexAccountSummary,
} from './authentication/account.js';
import { codexApiKeyLoginUnoffered, codexApiKeyRefused } from './authentication/apiKey.js';
import { isCodexAuthProbeError } from './client/unoffered.js';
import { CodexAppServerClient, CodexAppServerRequestError } from './client.js';
import { CODEX_CONFIGURATION_UNREAD } from './client/ownConfiguration.js';
import { CODEX_RAW_DISPLAY, withCodexDisplay, type CodexDisplay } from './displayText.js';
import { inspectCodexConfigurationProtection } from './configurationCredentials.js';
import { codexEffectiveSettings } from './effectiveSettings.js';
import { readCodexPermissionProfiles } from './permissionProfileList.js';
import { codexCompatibilityAdvisory, codexVersionFromInitializeResult } from './version.js';
import { codexRecord, type CodexJsonValue } from './protocol.js';
import { CodexAppServerProcessTransportError } from './processTransport.js';
import {
  codexProbeWork,
  codexProcessReadinessFailure as processReadinessFailure,
  codexReadinessDiagnostics,
  createCodexProbeClient,
  prepareCodexProbeProcess,
  releaseCodexProbe,
  type CodexAppServerProcessReadinessOptions,
} from './processProbe.js';

export type { CodexAppServerProcessReadinessOptions } from './processProbe.js';

// ------------------------------------------------------------------------------------------------
//                Helpers
// ------------------------------------------------------------------------------------------------

/** A cached result has no live client, but still depends on the same host revision. */
export function codexReadinessAuthorityFailure(
  options: CodexAppServerProcessReadinessOptions, client?: CodexAppServerClient,
): AgentProviderReadiness | undefined {
  try {
    options.verifyAuthority?.();
    client?.assertVerifiedAuthentication(options.authMode);
    return undefined;
  } catch {
    return processReadinessFailure({
      options, reasonCode: 'codex_auth_probe_unavailable',
      message: 'Codex could not confirm a stable account during readiness.',
    });
  }
}

const REDACTED = '[redacted]';
/** The probe transport's start deadline bounds the handshake and reports its own expiry. */
function isStartTimeout(error: unknown): boolean {
  return error instanceof CodexAppServerProcessTransportError && error.reasonCode === 'codex_app_server_start_timeout';
}

function modelCount(value: CodexJsonValue): number | undefined {
  const root = codexRecord(value);
  return Array.isArray(root.data) ? root.data.length : undefined;
}

/** Codex's error text, as the display policy allows it; without a policy it is Codex's own. */
function readinessErrorData(value: CodexJsonValue | undefined, display: CodexDisplay, key?: string): unknown {
  if (value === undefined) return null;
  if (key && display.sensitiveKey(key)) return REDACTED;
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'string') return display.text(value, 'readiness_error') ?? REDACTED;
  if (Array.isArray(value)) return value.map((item) => readinessErrorData(item, display));

  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      readinessErrorData(entryValue, display, entryKey),
    ]),
  );
}

function readinessErrorDetails(error: unknown, display: CodexDisplay): Record<string, unknown> {
  if (error instanceof CodexAppServerProcessTransportError) {
    return {
      reasonCode: error.reasonCode,
      message: error.message,
      ...error.diagnostics,
    };
  }
  if (error instanceof CodexAppServerRequestError) {
    return {
      method: error.method,
      code: error.code ?? null,
      message: display.text(error.message, 'readiness_error') ?? REDACTED,
      data: readinessErrorData(error.data, display),
    };
  }

  return {
    message: display.text(error instanceof Error ? error.message : String(error), 'readiness_error') ?? REDACTED,
  };
}

function loginRequiredReadiness(
  options: CodexAppServerProcessReadinessOptions,
  diagnostics: Record<string, unknown>,
): AgentProviderReadiness {
  return processReadinessFailure({
    options,
    status: 'missing_credentials',
    reasonCode: 'codex_login_required',
    message: 'Codex is not signed in. Sign in with Codex (codex login) or start its login through the provider.',
    diagnostics: { ...diagnostics, authentication: { route: 'harness_login', loginFlows: [...CODEX_LOGIN_FLOWS] } },
  });
}

// ------------------------------------------------------------------------------------------------
//                Readiness
// ------------------------------------------------------------------------------------------------

/** Any reported Codex version runs; readiness reports the version, the sign-in route and Codex's account kind. */
export async function checkCodexAppServerProcessReadiness(
  options: CodexAppServerProcessReadinessOptions,
  caller?: AbortSignal,
): Promise<AgentProviderReadiness> {
  const now = options.now ?? (() => new Date());
  const display = options.display ?? CODEX_RAW_DISPLAY;
  const prepared = await prepareCodexProbeProcess(options);
  if (prepared.kind === 'unavailable') return prepared.readiness;

  let client: CodexAppServerClient | null = null;
  let ready: AgentProviderReadiness;
  let verifiedAccount: CodexAccountSummary | undefined;
  let verifiedSettings: ReturnType<typeof codexEffectiveSettings> | undefined;
  try {
    const probe = await createCodexProbeClient(options, prepared.transport, caller);
    client = probe;
    const initializeResult = await probe.initialize(caller);
    const work = codexProbeWork(options, probe, caller);
    const version = codexVersionFromInitializeResult(initializeResult);
    const versionDiagnostics = () => {
      const compatibilityAdvisory = withCodexDisplay(display, () => codexCompatibilityAdvisory(version));
      return { reportedVersion: version ?? null,
        ...(compatibilityAdvisory === undefined ? {} : { compatibilityAdvisory }) };
    };

    let authentication: Record<string, unknown>;
    try {
      const account = await work((signal) => readCodexAccountSummary(probe, signal));
      if (options.verifyAuthority && codexRouteSignedIn(options.authMode, account)) verifiedAccount = account;
      else options.onAccount?.(account);
      if (options.authMode === 'chatgpt' && codexLoginRequired(account)) {
        return loginRequiredReadiness(options, versionDiagnostics());
      }
      authentication = codexAuthenticationDiagnostics(options.authMode, account);
      if (codexRouteRefused(options.authMode, account)) {
        const apiKey = options.authMode === 'api_key' && account.kind !== 'unknown';
        return processReadinessFailure({
          options,
          reasonCode: apiKey ? 'codex_api_key_unconfirmed' : 'codex_account_unknown',
          message: apiKey
            ? 'Codex did not report the API key it was given.'
            : 'Codex reported an account this provider cannot verify.',
          diagnostics: { ...versionDiagnostics(), authentication },
        });
      }
    } catch (error) {
      if (isStartTimeout(error)) throw error;
      if (options.authMode === 'chatgpt' && isCodexAuthProbeError(error)) {
        return loginRequiredReadiness(options, { ...versionDiagnostics(), accountProbeError: readinessErrorDetails(error, display) });
      }
      return processReadinessFailure({
        options,
        reasonCode: 'codex_auth_probe_unavailable',
        message: 'Codex could not report its account.',
        diagnostics: { ...versionDiagnostics(), accountProbeError: readinessErrorDetails(error, display) },
      });
    }

    let models: CodexJsonValue;
    try {
      models = await work((signal) => probe.listModels({ limit: 100, includeHidden: false, signal }));
    } catch (error) {
      if (isStartTimeout(error)) throw error;
      const authError = isCodexAuthProbeError(error);
      return processReadinessFailure({
        options,
        status: authError ? 'missing_credentials' : 'unavailable',
        reasonCode: authError ? 'codex_auth_missing' : 'codex_model_probe_unavailable',
        message: authError
          ? 'Codex model listing failed because authentication is missing or invalid.'
          : 'Codex model listing could not be verified.',
        diagnostics: { ...versionDiagnostics(), authentication, modelProbeError: readinessErrorDetails(error, display) },
      });
    }
    let settingsProbeStatus = 'ready';
    let outputProtection: Awaited<ReturnType<typeof inspectCodexConfigurationProtection>>;
    try {
      const config = await work((signal) => probe.readOwnConfig({
        cwd: prepared.workingDirectory,
        signal,
        // Without Codex's configuration, the credentials it names are not known to the guard.
        onUnread: () => { outputProtection = { status: 'partial', reason: CODEX_CONFIGURATION_UNREAD }; },
      }));
      outputProtection = inspectCodexConfigurationProtection(probe, config, options.onFailure);
      const profiles = await work((signal) => readCodexPermissionProfiles(probe, prepared.workingDirectory, signal));
      const settings = codexEffectiveSettings(config, models, profiles, display);
      if (options.verifyAuthority) verifiedSettings = settings;
      else options.onEffectiveSettings?.(settings);
    } catch (error) {
      if (isStartTimeout(error)) throw error;
      settingsProbeStatus = 'unavailable';
      const { refusal, untraced } = probe.managedRequirements();
      if (refusal || outputProtection?.reason === CODEX_CONFIGURATION_UNREAD || (outputProtection === undefined && untraced.length > 0)) {
        outputProtection = { status: 'partial', reason: CODEX_CONFIGURATION_UNREAD,
          ...(untraced.length === 0 ? {} : { sites: untraced }) };
      }
    }

    ready = createProviderReadiness({
      status: 'ready',
      ...(version === undefined ? {} : { version }),
      checkedAt: now().toISOString(),
      diagnostics: {
        ...codexReadinessDiagnostics(options),
        ...versionDiagnostics(),
        authentication,
        modelCount: modelCount(models) ?? null,
        settingsProbeStatus,
        ...(outputProtection === undefined ? {} : { outputProtection }),
      },
    });
  } catch (error) {
    if (isStartTimeout(error)) {
      return processReadinessFailure({
        options,
        reasonCode: 'codex_app_server_handshake_timeout',
        message: 'Codex app-server readiness handshake timed out.',
        diagnostics: readinessErrorDetails(error, display),
      });
    }
    if (options.authMode === 'api_key' && codexApiKeyLoginUnoffered(error)) {
      return processReadinessFailure({
        options,
        reasonCode: 'codex_api_key_login_unsupported',
        message: 'The running Codex does not offer the API-key login through account/login/start.',
        diagnostics: { authentication: { route: 'api_key' } },
      });
    }
    if (options.authMode === 'api_key' && codexApiKeyRefused(error)) {
      return processReadinessFailure({
        options,
        status: 'missing_credentials',
        reasonCode: 'codex_api_key_refused',
        message: 'Codex refused the configured API key.',
        diagnostics: { authentication: { route: 'api_key' } },
      });
    }

    const reasonCode = error instanceof CodexAppServerProcessTransportError
      && error.reasonCode === 'codex_app_server_invalid_stdout'
      ? 'codex_app_server_handshake_failed'
      : 'codex_app_server_startup_failed';
    return processReadinessFailure({
      options,
      reasonCode,
      message: reasonCode === 'codex_app_server_handshake_failed'
        ? 'Codex app-server readiness handshake failed.'
        : 'Codex app-server process could not start.',
      diagnostics: readinessErrorDetails(error, display),
    });
  } finally {
    if (client) await releaseCodexProbe(options, client);
  }

  // The account reply precedes the model and settings reads. Publish successful verified
  // observations only after the last notifications have drained with the probe.
  if (options.verifyAuthority) {
    const failure = codexReadinessAuthorityFailure(options, client);
    if (failure) return failure;
    if (verifiedAccount) options.onAccount?.(verifiedAccount);
    if (verifiedSettings) options.onEffectiveSettings?.(verifiedSettings);
  }
  return ready;
}
