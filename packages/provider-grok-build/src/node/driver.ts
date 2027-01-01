// ------------------------------------------------------------------------------------------------
//                driver.ts - Native Grok instance and lifetime composition
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId } from '@agen-ai/agent-protocol';
import { createHash } from 'node:crypto';
import { createAgentAuthenticationState, defineAgentProviderDriver, type AgentProviderDriver } from '@agen-ai/agent-runtime';
import { createCapacityLimiter, createCleanupScope, createProviderStartupCleanupOwner } from '@agen-ai/provider-kit';
import { createAccountQuotaObservation } from '@agen-ai/provider-kit/node';

import { createGrokBuildCapabilities } from '../capabilities.js';
import { GROK_BUILD_PROVIDER_KEY } from '../identity.js';
import type { GrokBuildProviderOptions } from '../options.js';
import { readGrokBuildHarnessAccountQuota } from './accountQuota/harness.js';
import { readGrokBuildAccountQuota } from './accountQuota/control.js';
import { createGrokBuildAccountQuotaNormalizer } from './accountQuota/normalizer.js';
import { createGrokBuildManagedAdapter } from './adapter.js';
import { createGrokBuildAuthentication } from './authentication/index.js';
import { resolveGrokBuildBinaryPath } from './binary.js';
import { openGrokBuildConnection } from './connection.js';
import { createGrokBuildCredentialGuard } from './credentials.js';
import { createGrokBuildDisplayPolicy, withGrokBuildDisplayPolicy } from './displayText.js';
import { createGrokBuildInstanceEnvironment } from './environment/instance.js';
import { createGrokBuildEnvironmentRuntime } from './environment/runtime.js';
import { createGrokBuildChildEnvironment, grokBuildLogPaths } from './environmentVariables.js';
import { grokBuildAuthMode } from '../authenticationRoute.js';
import { createGrokBuildInstanceConfiguration } from './instanceConfiguration.js';
import { withGrokBuildWarningHandoff } from './instanceBoundary.js';
import { grokBuildInstanceOptions, parseGrokBuildInstanceConfiguration } from './instanceOptions.js';
import type { GrokBuildNativeRuntimeOptions } from './nativeContracts.js';
import { confirmGrokBuildAuthentication } from './processProbe.js';
import { GROK_BUILD_ACCOUNT_LABEL } from './authentication/state.js';
import { createGrokBuildReadinessCheck } from './readiness.js';
import { createGrokBuildSessionMaterializer } from './sessionMaterializer.js';

export function createGrokBuildProviderDriver(options: GrokBuildProviderOptions = {}): AgentProviderDriver {
  const materializeOptions = grokBuildInstanceOptions(options);
  return defineAgentProviderDriver({
    providerKey: GROK_BUILD_PROVIDER_KEY,
    supportsMultipleInstances: true,
    parseConfiguration: parseGrokBuildInstanceConfiguration,
    createInstance({ instanceId, configuration: config }) {
      const resolved = materializeOptions(config);
      const { cwd, env, credentials, displayPolicy, authMode, probeEnv, acquireCapacity, startup, source, native: base } =
        createGrokBuildInstanceRuntime(instanceId, resolved);
      const native: GrokBuildNativeRuntimeOptions = {
        ...base, onModels: (models, sequence) => configuration.onModels(models, sequence),
      };
      const configuration = createGrokBuildInstanceConfiguration({
        native, startup, cwd, probeEnv, displayPolicy,
      });

      let authGeneration = 0;
      const token = resolved.accountQuotaToken;
      const quota = createAccountQuotaObservation({
        connection: authMode === 'api_key' ? { kind: 'inapplicable' }
          : !token && authMode !== 'harness_login' ? { kind: 'unsupported' }
          : {
              kind: 'credential_bound',
              readCredentialAuthority: () => ({
                device: 0, inode: 0, contentDigest: createHash('sha256').update(String(authGeneration)).digest('hex'),
              }),
              readNative: (signal) => token
                ? readGrokBuildAccountQuota({
                  async accountQuotaToken(tokenSignal) {
                    const value = await token(tokenSignal);
                    if (value !== null) credentials?.register(value);
                    return value;
                  },
                  fetch: resolved.fetch,
                }, signal)
                : startup.run(() => readGrokBuildHarnessAccountQuota(native, cwd, signal)),
            },
        createNormalizer: createGrokBuildAccountQuotaNormalizer,
        applyObservation: () => ({ snapshot: null, refreshRequired: false }),
        now: resolved.now,
      });
      const login = authMode === 'harness_login' ? createGrokBuildAuthentication({
        binaryPath: () => resolveGrokBuildBinaryPath(native),
        cwd,
        env: probeEnv,
        loginTimeoutMs: resolved.limits?.loginTimeoutMs,
        cancelGraceMs: resolved.limits?.cancelGraceMs,
        acquireCapacity,
        onDiagnostic: resolved.onDiagnostic,
        credentialGuard: credentials,
        harnessLogs: grokBuildLogPaths(env),
        now: resolved.now,
        onChanged() {
          authGeneration += 1;
          configuration.invalidate();
          source.invalidate();
          quota.invalidate();
        },
      }) : undefined;
      const readAuthentication = (signal?: AbortSignal) => withGrokBuildDisplayPolicy(displayPolicy, () =>
        confirmGrokBuildAuthentication({ native, startup, cwd, signal }));
      const checkReadiness = createGrokBuildReadinessCheck({ native, startup, cwd, probeEnv, readAuthentication, now: resolved.now });
      const materialize = createGrokBuildSessionMaterializer({
        ...native, environment: source, additionalPluginDirectories: resolved.additionalPluginDirectories,
      });
      const adapter = createGrokBuildManagedAdapter({
        identity: { providerKey: GROK_BUILD_PROVIDER_KEY, instanceId },
        materialize: (input) => startup.run(() => materialize(input)),
        authentication: login?.authentication ?? { kind: 'unsupported' },
        displayPolicy,
        managedContent: resolved.managedContent,
        effectiveSettings: configuration.current,
        now: resolved.now,
        cancelGraceMs: resolved.limits?.cancelGraceMs,
      });
      const environment = createGrokBuildInstanceEnvironment({
        source, startupCleanup: startup, now: resolved.now,
        openControl(read) {
          read.signal.throwIfAborted();
          read.onProviderExecutionStarted?.();
          return openGrokBuildConnection(native, read.workingDirectory, read.signal, authMode !== 'harness_login');
        },
      });
      const cleanup = createCleanupScope();
      cleanup.defer(source.dispose);
      cleanup.defer(quota.dispose);
      cleanup.defer(startup.dispose);
      cleanup.defer(environment.dispose);
      if (login) cleanup.defer(login.dispose);
      const capabilities = createGrokBuildCapabilities({ ...resolved, env });

      const ports = {
        instanceId, capabilities, adapter, checkReadiness,
        configuration: configuration.port,
        authenticationState: {
          async read(input) {
            // Grok's CLI can renew its cached sign-in before ACP advertises the usable method.
            const account = await login?.authenticationState.read(input);
            const evidence = await readAuthentication(input?.signal);
            const checkedAt = (resolved.now?.() ?? new Date()).toISOString();
            if (evidence.status === 'authenticated' && evidence.method) return createAgentAuthenticationState({
              checkedAt, status: 'authenticated',
              method: evidence.method,
              ...(evidence.method === 'harness_login' ? { accountLabel: GROK_BUILD_ACCOUNT_LABEL } : {}),
            });
            return createAgentAuthenticationState({ checkedAt,
              status: evidence.status === 'rejected' || (evidence.status === 'absent' && account?.status !== 'unknown')
                ? 'unauthenticated' : 'unknown',
            });
          },
        },
        environment: environment.port.kind === 'read' ? {
          ...environment.port,
          readEnvironment: (read) => withGrokBuildDisplayPolicy(displayPolicy, () => environment.port.kind === 'read'
            ? environment.port.readEnvironment(read) : Promise.reject(new Error('Grok environment discovery unavailable.'))),
        } : environment.port,
        accountQuota: quota.port,
        dispose: cleanup.dispose,
      } satisfies import('@agen-ai/agent-runtime').MaterializedAgentProviderInstance;
      const published = credentials?.protectPorts(ports) ?? ports;
      return { ...published, adapter: withGrokBuildWarningHandoff(published.adapter) };
    },
  });
}

export function createGrokBuildInstanceRuntime(
  instanceId: AgentInstanceId, resolved: ReturnType<ReturnType<typeof grokBuildInstanceOptions>>,
) {
  const cwd = resolved.catalogWorkingDirectory;
  const env = createGrokBuildChildEnvironment(resolved);
  const credentials = createGrokBuildCredentialGuard(env, resolved.credentialEnvKeys, resolved.accountQuotaToken !== undefined);
  const displayPolicy = createGrokBuildDisplayPolicy(resolved.displayPolicy, credentials);
  const authMode = grokBuildAuthMode(resolved.credentials, env);
  const probeEnv = createGrokBuildChildEnvironment(resolved, true);
  const maximum = resolved.limits?.maxLiveProcesses ?? Number.MAX_SAFE_INTEGER;
  const capacity = createCapacityLimiter<symbol>(maximum);
  const acquireCapacity = () => capacity.acquire(Symbol());
  const startup = createProviderStartupCleanupOwner(maximum);
  const source = createGrokBuildEnvironmentRuntime(instanceId, resolved.environmentAuthority);
  const native: GrokBuildNativeRuntimeOptions = {
    authMode, env, acquireCapacity, onDiagnostic: resolved.onDiagnostic, credentialGuard: credentials,
    inheritedAuth: authMode !== 'harness_login' && resolved.credentials === 'harness-login',
    binaryPath: resolved.binaryPath,
    clientInfo: resolved.clientInfo,
    limits: resolved.limits,
    stderr: resolved.stderr,
    processFactory: resolved.processFactory,
  };
  return { cwd, env, credentials, displayPolicy, authMode, probeEnv, acquireCapacity, startup, source, native };
}
