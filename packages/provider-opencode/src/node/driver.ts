// ------------------------------------------------------------------------------------------------
//                driver.ts - The public OpenCode provider driver and one instance's composition
// ------------------------------------------------------------------------------------------------

import { homedir } from 'node:os';

import {
  defineAgentProviderDriver,
  type AgentInstanceInputCapabilityReadInput,
  type AgentInstanceReadInput,
  type AgentProviderAuthenticationSignOutInput,
  type AgentProviderDriver,
  type AgentProviderOperationResult,
  type AgentProviderOutput,
  type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';
import { createCapacityLimiter, createCleanupScope } from '@agen-ai/provider-kit';

import { createOpenCodeCapabilities } from '../capabilities.js';
import type { OpenCodeInstanceConfiguration } from '../options.js';
import { createOpenCodeAccountQuota } from './accountQuota/observation.js';
import { guardOpenCodeAccountQuota } from './accountQuotaGuard.js';
import { createOpenCodeProviderAdapter } from './adapter.js';
import { OPENCODE_APPLICATION_CALLBACK_FAILED } from './applicationCallbacks.js';
import { openCodeCallerWait, OpenCodeWriteCallers } from './joinedCalls.js';
import { openCodeAuthStore } from './authentication/authStore.js';
import type { OpenCodeAccountIdentity } from './authentication/connections.js';
import { createOpenCodeLoginFlow } from './authentication/loginFlow.js';
import { createOpenCodeSignOut } from './authentication/signOut.js';
import { createOpenCodeAuthenticationStatePort } from './authentication/state.js';
import { readOpenCodeAuthenticationView, type OpenCodeAuthenticationView } from './authentication/view.js';
import { createOpenCodeCleanupOwner } from './cleanupOwner.js';
import { createOpenCodeConfigurationCatalog } from './configurationCatalog.js';
import { OPENCODE_LOGIN_POLL_INTERVAL_MS, OPENCODE_LOGIN_TIMEOUT_MS } from './constants.js';
import { createOpenCodeCredentialGuard } from './credentials.js';
import { createOpenCodeFailureReporter, reasonDiagnostic } from './diagnostics.js';
import { createOpenCodeEnvironmentDiscovery } from './environment/discovery.js';
import { createOpenCodeEventPolicy } from './events/eventPolicy.js';
import { createOpenCodeDisplay } from './displayText.js';
import { readOpenCodeEffectiveSettings } from './effectiveSettings.js';
import type { OpenCodeIngressLimits } from './ingressQueue.js';
import { opencodeInstanceInputCapability } from './inputCapability.js';
import { openCodeHoldsFitted, openCodeRecheckBuilt } from './fittedPositions.js';
import { guardOpenCodeInstance, openCodeContentFreeFailure, openCodeDeadlineFailure } from './instanceBoundary.js';
import { parseOpenCodeInstanceConfiguration, type ParsedOpenCodeConfiguration } from './instanceConfiguration.js';
import type { OpenCodeProviderLimits, OpenCodeProviderOptions } from './options.js';
import { republishOpenCodeConfigurationCatalog } from './publication.js';
import { createOpenCodeReadinessCheck } from './readiness.js';
import { createOpenCodeReadBudget, openCodeBudgetedClient } from './readBudget.js';
import { createOpenCodeServerConnection } from './serverConnection.js';
import { OPENCODE_TERMINATION_GRACE_MS, OPENCODE_TERMINATION_KILL_WAIT_MS } from './nativeProcess.js';
import { createOpenCodeServerRegistry, OPENCODE_SERVER_STOP_ATTEMPTS } from './serverRegistry.js';
import { OPENCODE_CLOSE_DEADLINE_MS } from './sessionOwner.js';
import { readOpenCodeSavedAccounts, untilOpenCodeStartAborted } from './serverHandshake.js';
import { createOpenCodeEffectiveSettingsSource } from './settingsSource.js';
import { openCodeHandedOver, openCodeOmissionPublished } from './variantOmissions.js';
import { resolveSessionWorkingDirectory } from './workingDirectory.js';
import { openCodeOwed } from './owedWork.js';

const CONFIGURATION_FIELDS = ['binaryPath', 'homePath', 'credentials', 'env', 'server', 'catalogWorkingDirectory'] as const;

function limit(limits: OpenCodeProviderLimits | undefined, key: keyof OpenCodeProviderLimits, fallback?: number): number | undefined {
  const value = limits?.[key] ?? fallback;
  if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0)) throw new RangeError(`OpenCode limits.${key} must be a positive integer.`);
  return value;
}

function declaredSecrets(values: unknown): readonly string[] {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.some((value) => typeof value !== 'string')) throw new TypeError('OpenCode extraSecretValues must be a list of strings.');
  return Object.freeze([...values as string[]]);
}

/** The directory OpenCode reads the instance catalog and logins for; OpenCode leaves no project state in a home. */
const OUTPUT_MEMBERS: Readonly<Record<string, string>> = { event: 'event', artifact: 'candidate', lifecycle: 'lifecycle', authentication: 'progress' };

/** A provider output (an event, an artifact, a lifecycle notice, a login's progress), as a stream step carries one. */
function providerOutput(value: unknown): value is AgentProviderOutput {
  const kind = value !== null && typeof value === 'object' ? (value as { kind?: unknown }).kind : undefined;
  return typeof kind === 'string' && Object.hasOwn(OUTPUT_MEMBERS, kind) && OUTPUT_MEMBERS[kind]! in (value as object);
}

/** An operation's result carrying outputs (a selection's warnings): each leaves republished, as a stream's outputs do. */
function resultOutputs(value: unknown): value is AgentProviderOperationResult & Readonly<{ outputs: readonly AgentProviderOutput[] }> {
  const outputs = value !== null && typeof value === 'object' && 'status' in value ? (value as { outputs?: unknown }).outputs : undefined;
  return Array.isArray(outputs) && outputs.every(providerOutput);
}

function catalogDirectory(configuration: ParsedOpenCodeConfiguration): () => Promise<string> {
  const directory = configuration.catalogWorkingDirectory ?? configuration.environment.homePath
    ?? configuration.environment.env?.HOME ?? process.env.HOME ?? homedir();
  return () => resolveSessionWorkingDirectory(directory);
}

/** One driver per application; each instance runs OpenCode as its project ships it, spawned or attached. */
export function createOpenCodeProviderDriver(options?: OpenCodeProviderOptions): AgentProviderDriver {
  return createOpenCodeDriver(options);
}

/** Internal composition of a driver with its connection limits. */
export function createOpenCodeDriver(options: OpenCodeProviderOptions = {}, ingressLimits?: OpenCodeIngressLimits): AgentProviderDriver {
  const capabilities = createOpenCodeCapabilities(options.managedContent ? { managedContent: options.managedContent } : {});
  const defaults: OpenCodeInstanceConfiguration = Object.fromEntries(CONFIGURATION_FIELDS
    .filter((field) => options[field] !== undefined).map((field) => [field, options[field]]));
  const now = options.now ?? (() => new Date());
  const declared = declaredSecrets(options.extraSecretValues);
  const limits = {
    serverStartTimeoutMs: limit(options.limits, 'serverStartTimeoutMs', options.limits?.processStartTimeoutMs),
    requestTimeoutMs: limit(options.limits, 'requestTimeoutMs'),
    eventSilenceMs: limit(options.limits, 'eventSilenceMs'),
    maxLiveProcesses: limit(options.limits, 'maxLiveProcesses'),
    terminationGraceMs: limit(options.limits, 'terminationGraceMs'),
    loginTimeoutMs: limit(options.limits, 'loginTimeoutMs', OPENCODE_LOGIN_TIMEOUT_MS)!,
    loginPollIntervalMs: limit(options.limits, 'loginPollIntervalMs', OPENCODE_LOGIN_POLL_INTERVAL_MS)!,
    closeTimeoutMs: limit(options.limits, 'closeTimeoutMs'),
    disposeTimeoutMs: limit(options.limits, 'disposeTimeoutMs'),
  };

  return defineAgentProviderDriver<ParsedOpenCodeConfiguration>({
    providerKey: capabilities.providerKey,
    supportsMultipleInstances: true,
    parseConfiguration: (input) => parseOpenCodeInstanceConfiguration(input, defaults),
    createInstance: ({ instanceId, configuration }): MaterializedAgentProviderInstance => {
      // One credential set per instance; every string the instance returns passes it.
      const credentials = createOpenCodeCredentialGuard(configuration, declared,
        limits.requestTimeoutMs ? { refreshWaitMs: limits.requestTimeoutMs, keyOpeningMs: limits.requestTimeoutMs } : {});
      const display = createOpenCodeDisplay(credentials, options.displayPolicy);
      const transport = {
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(limits.requestTimeoutMs ? { requestTimeoutMs: limits.requestTimeoutMs } : {}),
        ...(limits.eventSilenceMs ? { eventSilenceMs: limits.eventSilenceMs } : {}),
      };
      const failures = createOpenCodeFailureReporter(options.onDiagnostic, credentials);
      credentials.whenRefreshLate(() => failures.report({ reasonCode: 'opencode_credential_read_late',
        diagnostics: async () => reasonDiagnostic('opencode_credential_read_late') }));
      // Every server the instance spawns or attaches, from then until its exit is observed (`serverRegistry.ts`).
      const servers = createOpenCodeServerRegistry();
      const connection = createOpenCodeServerConnection({
        configuration, ...transport, failures, credentials, events: createOpenCodeEventPolicy(failures), register: servers.register,
        ...(options.stderr ? { stderr: options.stderr } : {}), ...(options.spawn ? { spawn: options.spawn } : {}),
        ...(limits.serverStartTimeoutMs ? { startTimeoutMs: limits.serverStartTimeoutMs } : {}),
        ...(limits.terminationGraceMs ? { terminationGraceMs: limits.terminationGraceMs } : {}),
        ...(limits.maxLiveProcesses ? { capacity: createCapacityLimiter<string>(limits.maxLiveProcesses) } : {}),
      });
      const directory = catalogDirectory(configuration);
      const quota = createOpenCodeAccountQuota({ configuration, options, connection, directory, credentials, failures });
      let selectedAccount: OpenCodeAccountIdentity | undefined;
      const selected = () => selectedAccount;
      const store = openCodeAuthStore(connection.authStore);
      let authentication: Readonly<{ view: OpenCodeAuthenticationView; checkedAt: number; revision: number }> | undefined;
      const currentAuthentication = () => authentication?.revision === store.revision() ? authentication : undefined;
      const observeAuthentication = (view: OpenCodeAuthenticationView | undefined, revision: number) => {
        if (revision === store.revision()) authentication = view ? { view, checkedAt: now().getTime(), revision } : undefined;
      };
      const accountsChanged = (view?: OpenCodeAuthenticationView) => {
        store.accountsChanged();
        const revision = store.revision();
        observeAuthentication(view, revision);
        quota.signInChanged();
        return revision;
      };
      let probes = 0;
      /** Disposal ends every probe and waits for its server to stop: nothing more of it reaches OpenCode. */
      const lifetime = new AbortController();
      const probing = new Set<Promise<unknown>>();
      const catalogLate = () => failures.report({ reasonCode: 'opencode_catalog_read_late',
        diagnostics: async () => reasonDiagnostic('opencode_catalog_read_late') });
      const settings = createOpenCodeEffectiveSettingsSource({
        revision: store.revision,
        probe(signal, revision) {
          probes += 1;
          const scoped = AbortSignal.any([signal, lifetime.signal]);
          const run = (async () => {
            const server = await connection.launcher(await directory(), `catalog:${probes}`)({ onEvent: () => undefined, signal: scoped });
            try {
              // Like opening a session: its reads share one budget, and it returns once its own configuration is learned.
              const reads = openCodeBudgetedClient(server.client, server.budget);
              const [view, read] = await untilOpenCodeStartAborted(Promise.all([
                readOpenCodeAuthenticationView(reads, display, scoped, selectedAccount).catch(() => undefined),
                readOpenCodeEffectiveSettings({ client: reads, display, budget: server.budget, signal: scoped,
                  ...(server.version ? { version: server.version } : {}), ...(server.stateDirectory ? { stateDirectory: server.stateDirectory } : {}) }),
                server.learned,
              ]), [scoped]);
              observeAuthentication(view, revision);
              if (!view || read.unread) catalogLate();
              return read;
            } finally {
              await server.stop().catch(() => undefined);
            }
          })();
          probing.add(run);
          servers.acquiring(run);
          void run.catch(() => undefined).finally(() => probing.delete(run));
          return run;
        },
      });
      const readiness = createOpenCodeReadinessCheck({ configuration, failures, credentials, authentication: () => currentAuthentication()?.view, now, ...transport });
      const login = createOpenCodeLoginFlow({
        connection, directory, display, now, failures,
        loginTimeoutMs: limits.loginTimeoutMs, pollIntervalMs: limits.loginPollIntervalMs,
        async listMethods(signal, refresh) {
          signal?.throwIfAborted();
          const prior = currentAuthentication();
          if (refresh || !prior) await settings.refresh(signal ?? AbortSignal.timeout(60_000));
          const current = currentAuthentication();
          if (!current || (refresh && current === prior) || current.view.methodsTruncated) throw new Error('opencode_login_methods_unavailable');
          return current.view.methods;
        },
        settleAccounts(account) {
          if (account) selectedAccount = account;
          return accountsChanged();
        },
        async refreshAfterLogin(server, { account, revision }) {
          // Even a superseded login must learn the credentials needed to mask its receipt.
          const [view] = await Promise.all([
            revision === store.revision() ? readOpenCodeAuthenticationView(server.client, display, undefined, account).catch(() => undefined) : undefined,
            readOpenCodeSavedAccounts(openCodeBudgetedClient(server.client, createOpenCodeReadBudget(server.requestTimeoutMs)), credentials, server.closed)]);
          if (view) observeAuthentication(view, revision);
        },
      });
      const signingOut = createOpenCodeSignOut({ connection, directory, display, credentials, selected, onListed: accountsChanged });
      // Each sign-out is in disposal's ledger as a probe is (Cursor's review 42 C): it may start a server until it settles.
      const signOuts = new Set<Promise<unknown>>();
      const signOutDisposal = new OpenCodeWriteCallers();
      const signOut = async (request: AgentProviderAuthenticationSignOutInput = {}) => {
        // Disposal waits for the shared sign-out itself, never a caller's wait for it.
        request.signal?.throwIfAborted();
        const { work: run, receipt, onAbort, received } = signingOut(request.signal, signOutDisposal);
        signOuts.add(run);
        servers.acquiring(run);
        void run.catch(() => undefined).finally(() => signOuts.delete(run));
        const result = await openCodeCallerWait(receipt, request.signal, onAbort);
        received(result);
        return result;
      };
      // Close may need two server starts to reach its session (`closeReach.ts`).
      const closeMs = limits.closeTimeoutMs ?? (limits.serverStartTimeoutMs ? 2 * limits.serverStartTimeoutMs : undefined);
      const live = createOpenCodeProviderAdapter({
        identity: { providerKey: capabilities.providerKey, instanceId }, connection, display,
        readinessCheck: readiness, effectiveSettings: settings.current, beginSettingsRead: settings.beginObservation,
        warn: (reasonCode) => failures.report({ reasonCode, diagnostics: async () => reasonDiagnostic(reasonCode) }),
        ...(ingressLimits ? { ingressLimits } : {}),
        ...(closeMs ? { closeDeadlineMs: closeMs } : {}),
        acquiring: servers.acquiring,
        // A providerEnv key belongs to the application; only accounts OpenCode saved can be signed out of.
        authentication: configuration.credentials === 'harness-login' ? { ...login.authentication, signOut } : login.authentication,
        ...(options.sessionMarker ? { sessionMarker: options.sessionMarker } : {}),
        ...(options.managedContent ? { managedContent: options.managedContent } : {}),
        now,
      });
      const cleanup = createCleanupScope();
      // Disposal's own deadline: its sessions' closes end within close's, and each stop the registry tries of an OpenCode the
      // instance spawned within its shutdown grace and kill.
      const disposalMs = limits.disposeTimeoutMs ?? (closeMs ?? OPENCODE_CLOSE_DEADLINE_MS) + (connection.mode === 'spawn'
        ? OPENCODE_SERVER_STOP_ATTEMPTS * ((limits.terminationGraceMs ?? OPENCODE_TERMINATION_GRACE_MS) + OPENCODE_TERMINATION_KILL_WAIT_MS) : 0);
      // Last, the credentials every output passed. Before them, every owed stop, join and receipt at once: the sessions'
      // closes, the logins, quota and probes ending, and the registry stopping each server on its own: one its owner holds
      // once the owner lets it go or every close and login ended (a login's cancel goes through its own server), one kept
      // for a receipt once that settled. The registry ends only once none of them can still start a server, each server
      // waited for until it exited.
      cleanup.defer(() => credentials.dispose());
      cleanup.defer(async () => {
        // Bounded by the attempt's own deadline, the one its owner armed.
        const closed = live.dispose(disposer.deadline());
        const logins = login.dispose();
        const ending = [logins, quota.observation.dispose(), Promise.allSettled([...probing]), Promise.allSettled([...signOuts])];
        for (const work of ending) servers.acquiring(work);
        const results = await Promise.allSettled([closed, ...ending, servers.drain(Promise.allSettled([closed, logins]), [closed, ...ending])]);
        const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
        if (failures.length > 0) throw failures.length === 1 ? failures[0] : new AggregateError(failures, 'OpenCode instance cleanup failed.');
      });
      // The instance's lifetime ends as disposal's attempt is published: a call its listeners make joins that attempt.
      const disposer = createOpenCodeCleanupOwner({
        join: 'work', retry: true, deadlineMs: () => disposalMs,
        observe(signal) {
          const leaveSessions = live.observeDisposal(signal);
          const leaveLogins = login.observeDisposal(signal);
          const leaveSignOuts = signOutDisposal.observation();
          return () => { leaveSessions(); leaveLogins(); leaveSignOuts(); };
        },
        announce: () => {
          if (!lifetime.signal.aborted) lifetime.abort();
        },
        start: () => ({ done: cleanup.dispose() }),
        timeout: () => {
          return openCodeOwed(openCodeContentFreeFailure(new Error('opencode_instance_dispose_deadline_exceeded')), [...servers.owed(), ...live.owed()]);
        },
        classify: ({ error, timedOut, bound }) => (timedOut ? error : openCodeDeadlineFailure(new Error('opencode_instance_cleanup_failed', { cause: error }), bound)),
      });
      const current = async (signal?: AbortSignal) => settings.read(signal ?? AbortSignal.timeout(60_000)).catch(() => settings.current());
      // A probe still owns its shutdown after the public read has left.
      const readWithin = async <T>(signal: AbortSignal | undefined, read: () => T | Promise<T>): Promise<T> => {
        signal?.throwIfAborted();
        return openCodeCallerWait(Promise.resolve(read()), signal);
      };
      const republished = (output: AgentProviderOutput) => openCodeOmissionPublished(output, display.republishOutput(output));
      return guardOpenCodeInstance(Object.freeze({
        instanceId,
        capabilities,
        adapter: live.adapter,
        // Through the registry an application callback's failure reaches this, never the provider's delivery.
        reportApplicationCallbackFailure: () => failures.report({ reasonCode: OPENCODE_APPLICATION_CALLBACK_FAILED,
          diagnostics: async () => reasonDiagnostic(OPENCODE_APPLICATION_CALLBACK_FAILED) }),
        environment: createOpenCodeEnvironmentDiscovery({ connection, display, now,
          warn: (reasonCode) => failures.report({ reasonCode, diagnostics: async () => reasonDiagnostic(reasonCode) }) }),
        accountQuota: guardOpenCodeAccountQuota(quota.observation.port, credentials),
        checkReadiness(input?: AgentInstanceReadInput) {
          return readWithin(input?.signal, async () => {
            const result = await readiness(input?.signal);
            quota.observation.revalidateCredentialAuthority();
            return result;
          });
        },
        configuration: Object.freeze({
          listConfiguration: (input?: AgentInstanceReadInput) => readWithin(input?.signal, async () =>
            createOpenCodeConfigurationCatalog({ display, effective: await current(input?.signal) })),
          readInputCapability: (input: AgentInstanceInputCapabilityReadInput) => readWithin(input.signal, async () =>
            opencodeInstanceInputCapability(input.declared, (await current(input.signal))?.defaultModel?.imageInput)),
        }),
        authenticationState: createOpenCodeAuthenticationStatePort({
          credentials: configuration.credentials, guard: credentials, now, selected,
          cache: { current: currentAuthentication, refresh: async (signal) => { await settings.refresh(signal ?? AbortSignal.timeout(60_000)); } },
        }),
        /**
         * Returns by disposal's deadline whatever a read or callback waits on; past it the cleanup goes on, observed, a server
         * still stopping the registry's until its exit (one its kill did not stop is reported). Disposing again joins the
         * cleanup still running, and runs it once more if that fails, all within its own deadline (`cleanupOwner.ts`).
         */
        dispose: () => disposer.attempt(),
      }), credentials, (value, name) => (providerOutput(value) ? republished(value)
        : resultOutputs(value) ? { ...value, outputs: value.outputs.map(republished) }
          : name === 'listConfiguration' ? republishOpenCodeConfigurationCatalog(credentials, value)
            : name === 'checkReadiness' ? openCodeRecheckBuilt(value, credentials.recheck) : value),
      (value) => providerOutput(value) || openCodeHoldsFitted(value), openCodeHandedOver);
    },
  });
}
