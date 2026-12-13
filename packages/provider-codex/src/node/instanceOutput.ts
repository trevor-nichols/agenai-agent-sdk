// ------------------------------------------------------------------------------------------------
//                instanceOutput.ts - Instance credentials and guarded application output
// ------------------------------------------------------------------------------------------------

import { callCodexApplication, discardCodexCallbackResult, notifyCodexObserver, readCodexCallback } from './applicationCallbacks.js';
import { createCodexCredentialSet } from './credentials.js';
import { codexFailureWithoutExit, createCodexStderrSink } from './diagnostics.js';
import { codexSuppliedCredentials, createCodexDisplay } from './displayText.js';
import { createCodexChildEnvironment } from './environmentVariables.js';
import type { ResolvedCodexInstanceConfiguration } from './instanceConfiguration.js';
import { CODEX_DECRYPTED_KEY_FORMS_UNTRACED } from './keyDecryption.js';
import type { CodexProviderOptions } from './options.js';
import { createCodexInstanceBoundary } from './publication.js';

export function createCodexInstanceOutput(configuration: ResolvedCodexInstanceConfiguration, driverOptions: CodexProviderOptions) {
  const env = createCodexChildEnvironment(configuration);
  const credentials = createCodexCredentialSet({
    values: codexSuppliedCredentials(configuration.credentials),
    extraSecretValues: driverOptions.extraSecretValues,
    env,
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
  return { env, credentials, published, options, reportApplicationCallbackFailure, now, environmentAuthority, display, stderr };
}
