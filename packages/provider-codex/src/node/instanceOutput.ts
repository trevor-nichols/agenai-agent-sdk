// ------------------------------------------------------------------------------------------------
//                instanceOutput.ts - Instance credentials and guarded application output
// ------------------------------------------------------------------------------------------------

import { callCodexApplication, discardCodexCallbackResult, notifyCodexObserver, readCodexCallback } from './applicationCallbacks.js';
import { createCodexCredentialSet } from './credentials.js';
import { codexFailureWithoutExit, createCodexStderrSink } from './diagnostics.js';
import { codexSuppliedCredentials, createCodexDisplay } from './displayText.js';
import { checkCodexKeyLaunch, checkCodexNativeLoginEnvironment, createCodexChildEnvironment } from './environmentVariables.js';
import type { ResolvedCodexInstanceConfiguration } from './instanceConfiguration.js';
import { CODEX_DECRYPTED_KEY_FORMS_UNTRACED } from './keyDecryption.js';
import type { CodexProviderOptions } from './options.js';
import { createCodexInstanceBoundary } from './publication.js';

export function createCodexInstanceOutput(configuration: ResolvedCodexInstanceConfiguration, driverOptions: CodexProviderOptions,
  clientInfo: Readonly<{ name: string; version: string }>, verifyAuthority?: () => void) {
  const explicit = configuration.credentials;
  const privateKey = driverOptions.apiKeyDelivery === 'stdio-only' && explicit !== 'harness-login' ? explicit.apiKey : undefined;
  if (verifyAuthority && (!configuration.homePath || !configuration.binaryPath || !configuration.env || !configuration.catalogWorkingDirectory)) {
    throw new TypeError('Verified login requires an explicit Codex binary, home, environment and catalog directory.');
  }
  const env = createCodexChildEnvironment(configuration, privateKey !== undefined);
  if (verifyAuthority && privateKey === undefined) checkCodexNativeLoginEnvironment(env);
  if (privateKey !== undefined) checkCodexKeyLaunch(privateKey, env,
    [configuration.binaryPath, configuration.homePath, configuration.catalogWorkingDirectory, clientInfo.name, clientInfo.version], !!verifyAuthority);
  const login = {
    ...(privateKey !== undefined && { apiKey: () => privateKey }),
    ...(verifyAuthority && { verifyAuthority }),
  };
  const discovery = driverOptions.credentialDiscovery ?? 'ambient';
  // Mask the same key spellings even when the process receives no environment copy.
  const declared = discovery === 'ambient' || configuration.env !== undefined ? env : {};
  const credentials = createCodexCredentialSet({
    discovery,
    values: codexSuppliedCredentials(configuration.credentials),
    extraSecretValues: driverOptions.extraSecretValues,
    env: explicit === 'harness-login' ? declared : { ...declared, OPENAI_API_KEY: explicit.apiKey },
    ...(driverOptions.limits?.keyDecryptionTimeoutMs === undefined ? {} : { keyDecryptionTimeoutMs: driverOptions.limits.keyDecryptionTimeoutMs }),
  });
  const published = createCodexInstanceBoundary(credentials, driverOptions.onDiagnostic);
  const options = published.options(driverOptions);
  const reportApplicationCallbackFailure = (operation: string): void => {
    notifyCodexObserver(() => options.onDiagnostic?.({ ...codexFailureWithoutExit('codex_application_callback_failed'), operation }));
  };
  const applicationClock = options.now;
  const applicationEnvironmentAuthority = options.environmentAuthority;
  const now = (): Date => (applicationClock && readCodexCallback(applicationClock,
    (value): value is Date => value instanceof Date && Number.isFinite(value.getTime()), () => reportApplicationCallbackFailure('now'))) ?? new Date();
  const environmentAuthority = (): string => {
    const authority = callCodexApplication(() => applicationEnvironmentAuthority?.());
    if (authority === undefined || authority === null) return '';
    if (typeof authority === 'string') return authority;
    discardCodexCallbackResult(authority);
    throw new TypeError('The Codex environment authority must be returned synchronously.');
  };
  const display = createCodexDisplay(options.displayPolicy, credentials, published.bytes, (reasonCode) =>
    notifyCodexObserver(() => options.onDiagnostic?.(codexFailureWithoutExit(reasonCode))));
  credentials.onDecryptionUntraced(() =>
    notifyCodexObserver(() => options.onDiagnostic?.(codexFailureWithoutExit(CODEX_DECRYPTED_KEY_FORMS_UNTRACED))));
  const stderr = published.stderr(createCodexStderrSink(options.stderr, () => reportApplicationCallbackFailure('stderr')));
  return { env, login, credentials, published, options, reportApplicationCallbackFailure, now, environmentAuthority, display, stderr };
}
