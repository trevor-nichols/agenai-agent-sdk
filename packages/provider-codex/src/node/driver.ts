// ------------------------------------------------------------------------------------------------
//                driver.ts - The public Codex provider driver and per-instance composition
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';

import type { AgentInstanceId } from '@agen-ai/agent-protocol';
import {
  agentCleanupOwed,
  defineAgentProviderDriver,
  enterCleanupAttempt,
  type AgentCleanupAttemptSlot,
  type AgentInstanceAuthenticationStatePort,
  type AgentInstanceConfigurationPort,
  type AgentProviderDriver,
  type AgentProviderReadinessCheckInput,
  type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';
import { createProviderEnvironmentSource, createProviderEnvironmentSources } from '@agen-ai/provider-kit/node';

import { createCodexCapabilities } from '../capabilities.js';
import { CODEX_PROVIDER_KEY } from '../index.js';
import type { CodexVerificationRegistration } from './verification/discovery.js';
import type { CodexProviderOptions } from './options.js';
import { createCodexAccountQuota } from './accountQuota/port.js';
import { createManagedCodexAppServerProviderAdapter } from './adapter.js';
import { codexAccountReadFailure, codexLoginRequired, type CodexAccountSummary } from './authentication/account.js';
import { createCodexAuthenticationHomes } from './authentication/homes.js';
import { createCodexCallWaiters, waitForCodexCaller } from './client/joinedCall.js';
import { CodexAppServerClient } from './client.js';
import { createCodexConfigurationCatalog } from './configurationCatalog.js';
import { createCodexFailureObserver } from './diagnostics.js';
import { codexWithoutComposedCredentials, withCodexDisplay } from './displayText.js';
import { createCodexEffectiveSettingsSource } from './effectiveSettings.js';
import { createCodexInstanceEnvironment } from './environment/instance.js';
import { prepareCodexSkillRoots } from './environment/skillRoots.js';
import { codexAuthMode } from './environmentVariables.js';
import { codexHarnessLogs } from './homeLayout.js';
import { createCodexInstanceConfigurationParser, type ResolvedCodexInstanceConfiguration } from './instanceConfiguration.js';
import { createCodexInstanceOutput } from './instanceOutput.js';
import { readCodexAccount, readCodexAppServerSettings, readCodexConfiguration, type CodexAppServerProcessReadinessOptions } from './processProbe.js';
import { createCodexProbeLedger } from './probeLedger.js';
import { createCodexConfigurationCredentials } from './configurationCredentials.js';
import { createCodexLiveReadinessCheck } from './runtimeConfig.js';
import { createCodexTransportFactory } from './transportFactory.js';
import { codexProviderPackageVersion } from './packageVersion.js';
import { DEFAULT_TERMINATION_GRACE_PERIOD_MS, DEFAULT_TERMINATION_KILL_WAIT_MS } from './processTransport/helpers.js';

const DEFAULT_PROCESS_START_TIMEOUT_MS = 10_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
const DEFAULT_CANCEL_GRACE_MS = 5_000;

/** The Codex account a quota observation belongs to: the provider's login generation and Codex's account kind. */
function accountAuthority(generation: number, account: CodexAccountSummary | undefined) {
  if (account && codexLoginRequired(account)) return null;
  const signedIn = account?.kind === 'signed_in' ? account : undefined;
  const digest = createHash('sha256')
    .update(JSON.stringify([generation, signedIn?.accountType ?? null, signedIn?.planType ?? null])).digest('hex');
  return { device: 0, inode: generation, contentDigest: digest };
}

function createCodexInstance(
  instanceId: AgentInstanceId,
  configuration: ResolvedCodexInstanceConfiguration,
  driverOptions: CodexProviderOptions,
  clientInfo: Readonly<{ name: string; version: string }>,
  verification?: CodexVerificationRegistration,
): MaterializedAgentProviderInstance {
  const { env, login: processLogin, credentials, published, options, reportApplicationCallbackFailure, now, environmentAuthority, display, stderr }
    = createCodexInstanceOutput(configuration, driverOptions, clientInfo, verification?.verifyAuthority);
  const authMode = codexAuthMode(configuration.credentials);
  const catalogWorkingDirectory = configuration.catalogWorkingDirectory ?? env.HOME ?? homedir();
  let account: CodexAccountSummary | undefined;
  let accountGeneration = 0;
  const probes = createCodexProbeLedger();

  const environmentSources = createProviderEnvironmentSources();
  const source = createProviderEnvironmentSource({
    environmentSources, instanceId,
    readAuthority: () => `${accountGeneration}:${environmentAuthority()}`,
  });
  const configurationCredentials = credentials.discovery === 'declared-only' ? undefined : createCodexConfigurationCredentials((scope, signal) =>
    readCodexConfiguration({ ...probeOptions(), env: scope.env, workingDirectory: scope.workingDirectory, signal }));
  const instanceScope = { env, workingDirectory: catalogWorkingDirectory };
  const settings = createCodexEffectiveSettingsSource({
    probe: async (signal) => {
      const read = await readCodexAppServerSettings({ ...probeOptions(), signal });
      configurationCredentials?.learned(instanceScope);
      return read;
    },
    now: () => now().getTime(),
  });
  const onFailure = createCodexFailureObserver({
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
    guardFieldName: verification ? () => '[private]' : display.withoutCredentials,
    harnessLogs: () => verification ? [] : codexHarnessLogs(env, settings.current()?.logDirectory, display.withoutCredentials),
  });
  const processStartTimeoutMs = options.limits?.processStartTimeoutMs ?? DEFAULT_PROCESS_START_TIMEOUT_MS;
  const requestTimeoutMs = options.limits?.requestTimeoutMs ?? processStartTimeoutMs;
  const terminationLimits = {
    ...(options.limits?.terminationGracePeriodMs === undefined ? {} : { terminationGracePeriodMs: options.limits.terminationGracePeriodMs }),
    ...(options.limits?.terminationKillWaitMs === undefined ? {} : { terminationKillWaitMs: options.limits.terminationKillWaitMs }),
  };
  /**
   * An orderly disposal's longest wait: each close to its deadline, then each process's termination, its grace once
   * after its input ends and again after SIGTERM, and the wait after SIGKILL.
   */
  const disposalBudgetMs = requestTimeoutMs + 2 * (options.limits?.terminationGracePeriodMs ?? DEFAULT_TERMINATION_GRACE_PERIOD_MS)
    + (options.limits?.terminationKillWaitMs ?? DEFAULT_TERMINATION_KILL_WAIT_MS);
  const disposalWaiters = createCodexCallWaiters('dispose');
  const disposal: AgentCleanupAttemptSlot = { current: null };
  let disposed = false;
  function probeOptions(): CodexAppServerProcessReadinessOptions {
    const generation = accountGeneration;
    return {
      ...login, authMode, workingDirectory: catalogWorkingDirectory, env, clientInfo, display, now, processStartTimeoutMs, requestTimeoutMs, probes,
      // A login or sign-out in another process can retire this probe without any
      // notification on its own connection or change to the host's revision.
      ...(verification && { verifyAuthority() {
        verification.verifyAuthority();
        if (generation !== accountGeneration) throw new Error('account_changed');
      } }),
      onEffectiveSettings: (observed) => {
        configurationCredentials?.learned(instanceScope);
        if (generation === accountGeneration) settings.observe(observed);
      },
      onAccount: (observed) => { if (generation === accountGeneration) account = observed; },
      ...(configuration.binaryPath === undefined ? {} : { binaryPath: configuration.binaryPath }),
      ...(options.spawn === undefined ? {} : { spawner: options.spawn }),
      ...(stderr === undefined ? {} : { stderr }),
      ...(onFailure === undefined ? {} : { onFailure }),
      ...terminationLimits,
    };
  }
  const readiness = createCodexLiveReadinessCheck({ probeOptions, now });
  const homes = createCodexAuthenticationHomes({
    authMode, env, now, requireInstanceHome: !!verification, credentialDiscovery: credentials.discovery,
    readAccount: (read) => readCodexAccount({ ...probeOptions(), ...read }).catch(codexAccountReadFailure),
    onAccount: (observed) => { account = observed; },
    onChanged: onAuthenticationChanged,
    ...(options.sessionHome === undefined ? {} : { sessionHome: options.sessionHome }),
  });
  const login = verification ? { ...processLogin, verifiedHome: homes.instanceHome } : processLogin;
  verification?.connect({
    home: env.CODEX_HOME!, now,
    protectedValues: [configuration.binaryPath, configuration.homePath, homes.instanceHome].filter((path): path is string => !!path),
    route: authMode, display, publish: published.catalog, probe: probeOptions, timeoutMs: requestTimeoutMs,
    generation() {
      const environment = environmentAuthority();
      const home = homes.verificationGeneration();
      return home && JSON.stringify([environment, home]);
    },
  });
  const transportFactory = createCodexTransportFactory({
    ...login, authMode, env, display, catalogWorkingDirectory, processStartTimeoutMs, requestTimeoutMs,
    turnSelectionEvidence: driverOptions.turnSelectionEvidence ?? false,
    ...(configurationCredentials && { beforeSpawn: configurationCredentials.before }),
    ...(configuration.binaryPath === undefined ? {} : { binaryPath: configuration.binaryPath }),
    ...(options.spawn === undefined ? {} : { spawner: options.spawn }),
    ...(stderr === undefined ? {} : { stderr }),
    ...(onFailure === undefined ? {} : { onFailure }),
    ...(homes.sessionHome === undefined ? {} : { sessionHome: homes.sessionHome }),
    ...terminationLimits,
  });
  const quota = createCodexAccountQuota({
    authMode, now, display, guardLabel: (parts) => withCodexDisplay(display, () => codexWithoutComposedCredentials(parts)),
    readCredentialAuthority: () => accountAuthority(accountGeneration, account),
    transportFactory: (signal) => transportFactory({ operation: 'account_quota', instanceId, signal }),
    requestTimeoutMs,
  });
  /** A login or sign-out: readiness, the catalog, quota and environment snapshots follow Codex's new account. */
  function onAuthenticationChanged(): void {
    accountGeneration += 1;
    account = undefined;
    readiness.invalidate();
    settings.invalidate();
    quota.invalidate();
    source.invalidate();
    source.refresh();
  }
  const managed = createManagedCodexAppServerProviderAdapter({
    identity: { providerKey: CODEX_PROVIDER_KEY, instanceId },
    environment: { source, prepareSkillLoading: (context) => prepareCodexSkillRoots(context, options.additionalSkillRoots) },
    sessionEnvironmentSource: (home) => createProviderEnvironmentSource({
      environmentSources: createProviderEnvironmentSources(), instanceId,
      readAuthority: () => `${home.revision()}:${environmentAuthority()}`,
    }),
    authMode, clientInfo, display, transportFactory, homes, now,
    ...(verification && { claimVerification: verification.claim }),
    readinessCheck: async (signal) => {
      const result = await readiness.check(signal);
      if (result.status === 'ready') source.refresh();
      return result;
    },
    effectiveSettings: settings.current,
    requestTimeoutMs,
    disposalWaiters,
    captureAccountQuotaNotification: quota.captureObservationHandler,
    ...(options.managedContent === undefined ? {} : { managedContent: options.managedContent }),
    ...(onFailure === undefined ? {} : { onFailure }),
    ...(authMode === 'api_key' ? {} : {
      login: {
        loginTimeoutMs: options.limits?.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
        cancelGraceMs: options.limits?.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
        requestTimeoutMs,
        logoutTimeoutMs: requestTimeoutMs,
      },
    }),
  });
  // Discovery takes a fresh lease once a login, sign-out or authority change retired the last one.
  const discoverySource = { ...source, current: () => source.current() ?? source.refresh() };
  const environment = createCodexInstanceEnvironment({
    source: discoverySource, now, display, requestTimeoutMs,
    async openClient(read) {
      if (await realpath(read.workingDirectory) !== read.workingDirectory) throw new Error('codex_environment_working_directory_invalid');
      const transport = await transportFactory({
        operation: 'environment', instanceId, workingDirectory: read.workingDirectory, configuration: read.configuration, signal: read.signal,
      });
      const client = new CodexAppServerClient({ transport, clientName: clientInfo.name, clientVersion: clientInfo.version, display });
      return { client, workingDirectory: read.workingDirectory, close: () => client.close() };
    },
  });
  const configurationPort: AgentInstanceConfigurationPort = {
    async listConfiguration(input = {}) {
      input.signal?.throwIfAborted();
      if (verification) return waitForCodexCaller(verification.list(catalogWorkingDirectory, input.signal), input.signal);
      const effective = await waitForCodexCaller(settings.read(input.signal ?? new AbortController().signal), input.signal);
      return withCodexDisplay(display, () => createCodexConfigurationCatalog({ effective }));
    },
    readInputCapability({ declared, signal }) {
      signal?.throwIfAborted();
      return declared;
    },
  };
  const authenticationState: AgentInstanceAuthenticationStatePort = {
    read: async (input = {}) => {
      input.signal?.throwIfAborted();
      return waitForCodexCaller(homes.state(input.signal ?? new AbortController().signal), input.signal);
    },
  };
  const capabilities = createCodexCapabilities({
    credentials: authMode === 'api_key' ? 'api-key' : 'harness-login',
    ...(options.managedContent === undefined ? {} : { managedContentEntries: options.managedContent.entries.length }),
  });
  /** The parts of the disposal under way that have not ended, by name: what a disposal returning by its deadline owes. */
  const owedParts = new Set<string>();
  const part = (name: string, work: Promise<void>) => {
    owedParts.add(name);
    void work.finally(() => owedParts.delete(name)).catch(() => undefined);
    return work;
  };
  async function disposeOwned(): Promise<void> {
    // Every stop and every join starts now, at once: the adapter's sessions, closes and processes, and the environment
    // discovery's, the quota's and every running probe's processes. A close's reopen refreshes the environment source,
    // so the source goes once they all ended.
    const results = await Promise.allSettled([
      part('codex sessions, closes and processes', managed.dispose()),
      part('codex environment discovery', environment.dispose()),
      part('codex account quota', quota.dispose()),
      part('codex probes', probes.stopRunning()),
    ]);
    // Until every step that owns a process has ended, a session's close is admitted and reaches Codex again; it is joined
    // here, with any registered meanwhile. Its reopen reads the account in a probe and refreshes the environment source.
    const sealing = managed.seal();
    results.push(...await Promise.allSettled([part('codex sessions, closes and processes', sealing.then(() => undefined))]));
    // A failed stop is owed, so admission stays open past the seal: what an admitted close's reopen uses stays for it,
    // and the next disposal ends it once nothing is owed.
    if (await sealing.catch(() => false)) {
      // A login the adapter cancelled, and a close's reopen, read the account in a probe of their own: only now is none admitted.
      results.push(...await Promise.allSettled([
        part('codex probes', probes.dispose()), part('codex session home releases', homes.releaseOutstanding()),
      ]));
      source.dispose();
      // With every process gone nothing more is published, so the passphrase attempts stop after them.
      results.push(...await Promise.allSettled([part('codex passphrase attempts', credentials.dispose())]));
      homes.dispose();
      environmentSources.dispose();
    }
    const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Codex provider instance cleanup failed.');
  }
  return published.instance(Object.freeze({
    instanceId,
    capabilities,
    reportApplicationCallbackFailure,
    adapter: managed.adapter,
    environment: environment.port,
    accountQuota: quota.port,
    checkReadiness: (input?: AgentProviderReadinessCheckInput) => homes.readiness(() => readiness.check(input?.signal), input?.signal),
    configuration: configurationPort,
    authenticationState,
    dispose() {
      verification?.retire();
      // The runtime's one step does every call's timing, its deadline armed before the disposal runs anything: nothing once
      // the disposal completed, or what it still owes, which goes on owned and observed (a teardown that cannot stop
      // Codex is reported). A failed disposal leaves what it could not end owned, and the next call retries it.
      const leave = disposalWaiters.join();
      const cleanup = enterCleanupAttempt(disposal, {
        deadlineMs: disposalBudgetMs,
        expired: () => agentCleanupOwed(owedParts.size > 0 ? [...owedParts] : ['codex instance disposal']),
        run: disposed ? null : () => disposeOwned().then(() => {
          disposed = true;
          verification?.release();
          return undefined;
        }),
      });
      return cleanup.finally(leave);
    },
  }));
}

/** One driver per provider key. Instance JSON holds its settings, and driver options hold code-level hooks. */
export function createCodexProviderDriver(input: CodexProviderOptions = {}): AgentProviderDriver {
  return buildCodexProviderDriver(input);
}

/** Internal construction also used by verified instances. The JSON definition cannot select a policy. */
export function buildCodexProviderDriver(input: CodexProviderOptions, register?: (id: AgentInstanceId) => CodexVerificationRegistration): AgentProviderDriver {
  const { turnSelectionEvidence = !!register } = input;
  if (typeof turnSelectionEvidence !== 'boolean' || (register && !turnSelectionEvidence)) {
    throw new TypeError('Invalid Codex turn selection evidence setting.');
  }
  const { credentialDiscovery = register ? 'declared-only' : 'ambient', apiKeyDelivery = register ? 'stdio-only' : 'environment-and-stdio' } = input;
  if (credentialDiscovery !== 'ambient' && credentialDiscovery !== 'declared-only') {
    throw new TypeError('Invalid Codex credential discovery mode.');
  }
  if (apiKeyDelivery !== 'environment-and-stdio' && apiKeyDelivery !== 'stdio-only') {
    throw new TypeError('Invalid Codex API key delivery mode.');
  }
  if (register && (apiKeyDelivery !== 'stdio-only' || credentialDiscovery !== 'declared-only')) {
    throw new TypeError('Verified Codex requires declared-only discovery and stdio-only key delivery.');
  }
  // Read each hook once, including prototype methods. Launch defaults belong only to the configuration parser.
  const parse = createCodexInstanceConfigurationParser(input);
  const { name, version } = input.clientInfo ?? { name: 'agen_ai_provider_codex', version: codexProviderPackageVersion() };
  if (typeof name !== 'string' || typeof version !== 'string') throw new TypeError('Invalid Codex client identity.');
  const clientInfo = Object.freeze({ name, version });
  const driverOptions: CodexProviderOptions = {
    turnSelectionEvidence, credentialDiscovery, apiKeyDelivery, displayPolicy: input.displayPolicy, extraSecretValues: input.extraSecretValues,
    onDiagnostic: input.onDiagnostic, stderr: input.stderr, limits: input.limits, managedContent: input.managedContent,
    additionalSkillRoots: input.additionalSkillRoots, sessionHome: input.sessionHome, environmentAuthority: input.environmentAuthority,
    spawn: input.spawn, now: input.now,
  };
  return defineAgentProviderDriver<ResolvedCodexInstanceConfiguration>({
    providerKey: CODEX_PROVIDER_KEY,
    supportsMultipleInstances: true,
    parseConfiguration: parse,
    createInstance: ({ instanceId, configuration }) => {
      const verification = register?.(instanceId);
      try {
        return createCodexInstance(instanceId, configuration, driverOptions, clientInfo, verification);
      } catch (error) {
        verification?.release();
        throw error;
      }
    },
  });
}
