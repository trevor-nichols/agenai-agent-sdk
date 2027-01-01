// ------------------------------------------------------------------------------------------------
//                driver.ts - Lazy Cursor SDK materialization and exact opening cleanup
// ------------------------------------------------------------------------------------------------

import {
  createAgentProviderSessionCleanupError, createAgentProviderReadiness, defineAgentProviderDriver,
  type AgentProviderDriver, type AgentProviderInstanceDefinition, type AgentProviderSession, type AgentProviderSessionContext,
  type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';
import { awaitSignal, ControlError, createAbortScope, createProviderSessionBinding, harnessCompatibilityAdvisory, parseHarnessVersion } from '@agen-ai/provider-kit';
import { buildCursorCapabilities } from '../capabilities.js';
import { CURSOR_PROVIDER_KEY, CURSOR_RECORDED_SDK_RELEASE } from '../harness.js';
import { cursorKeyEnvironment, cursorKeyReport, cursorKeyRule } from './apiKeys.js';
import { createCursorAuthentication } from './authentication.js';
import { createCursorConfiguration, cursorModelRequired, readSelections } from './configuration.js';
import type { CursorControlBinding } from './controls.js';
import { admitCursorCreate, bindCursorAgent, cursorLocalAgentId } from './controlWire.js';
import { createCursorCredentialGuard, cursorStartupCredentials } from './credentials.js';
import { createCursorDisplay } from './display.js';
import { ownCursorInitialRun } from './initialRun.js';
import { createCursorJoinedWrite, type CursorJoinedWrite } from './joinedWrite.js';
import { createCursorNative, CursorFailure, cursorError, installedCursorVersion, type CursorNative } from './native.js';
import {
  credentialRoute, cursorAgentOptions, parseCursorConfiguration,
  type CursorAgent, type CursorProviderOptions, type CursorSdkModule,
} from './options.js';
import { cursorCleanupLimit } from './cleanup.js';
import { createCursorDisposal } from './disposal.js';
import { createCursorSession } from './session.js';
import { cursorShellSource } from './shellOutput.js';

const unsupported = { kind: 'unsupported' } as const;

function nativeVersionRange(raw: string) {
  const version = parseHarnessVersion(raw);
  if (version === undefined) return undefined;
  for (let from = raw.indexOf(version); from >= 0; from = raw.indexOf(version, from + version.length)) {
    const to = from + version.length;
    if (/(?:^|\s|\/|%2[fF])v?$/u.test(raw.slice(0, from))
      && /^(?:$|[\s(),\[\]])/u.test(raw.slice(to))) return { from, to };
  }
  return undefined;
}

// A Local SDK can clear its executor reference before release settles. After rejection, a
// second disposal can resolve without releasing anything. Keep the first result for controls.
function cursorAgentDisposal(agent: CursorAgent, native: CursorNative, controlled?: { canRelease: boolean }) {
  let disposal: Promise<void> | undefined;
  try {
    const dispose = agent[Symbol.asyncDispose];
    if (typeof dispose === 'function') {
      if (controlled) controlled.canRelease = true;
      return (write = createCursorJoinedWrite()) => {
        disposal ??= native.dispatch('close agent', 'agent.[Symbol.asyncDispose]', () => dispose.call(agent), write)
          .catch((cause: unknown) => { if (!controlled) disposal = undefined; throw cause; });
        return disposal;
      };
    }
  } catch { /* A broken handle still owes a stop attempt. */ }
  return (write = createCursorJoinedWrite()) => {
    disposal ??= native.dispatch('close agent', 'agent.close', () => agent.close(), write)
      .catch((cause: unknown) => { if (!controlled) disposal = undefined; throw cause; });
    return disposal;
  };
}

export interface CursorProviderDriver extends AgentProviderDriver {
  readonly materialize: (definition: AgentProviderInstanceDefinition & { readonly signal?: AbortSignal }) =>
    MaterializedAgentProviderInstance | Promise<MaterializedAgentProviderInstance>;
}

// Keep the private control binding out of the ordinary public factory, including calls from JavaScript.
export { ordinaryCursorDriver as createCursorProviderDriver, createCursorProviderDriver as buildCursorProviderDriver };

function ordinaryCursorDriver(options: CursorProviderOptions = {}): CursorProviderDriver {
  return createCursorProviderDriver(options);
}

function createCursorProviderDriver(options: CursorProviderOptions, bindingControls?: CursorControlBinding): CursorProviderDriver {
  const { credentialDiscovery = 'ambient' } = options;
  if (credentialDiscovery !== 'ambient' && credentialDiscovery !== 'declared-only') {
    throw new TypeError('Invalid Cursor credential discovery mode.');
  }
  const driver = defineAgentProviderDriver({
    providerKey: CURSOR_PROVIDER_KEY,
    supportsMultipleInstances: true,
    parseConfiguration: parseCursorConfiguration,
    async createInstance({ instanceId }) {
      const startup = [cursorStartupCredentials(credentialDiscovery)];
      const credentialGuard = createCursorCredentialGuard(credentialRoute(options), options, (warning) => native.diagnostic(warning), credentialDiscovery);
      const display = createCursorDisplay(credentialGuard, options, () => native.applicationFailure('displayPolicy'));
      const native = createCursorNative(options, display);
      let sdk: CursorSdkModule | undefined;
      let loadError: CursorFailure | undefined;
      let reportedVersion: string | undefined;
      try {
        await credentialGuard.refreshMcpCredentials();
        // Inputs may rotate during each asynchronous startup step. Defer error display
        // until the guard has learned every applicable value observed at those boundaries.
        startup.push(cursorStartupCredentials(credentialDiscovery));
        let startupFailure: { cause: unknown } | undefined;
        try {
          sdk = await native.invoke(options.sdk ?? (() => import('@cursor/sdk')));
          if (sdk) {
            startup.push(cursorStartupCredentials(credentialDiscovery));
            reportedVersion = await native.invoke(() => installedCursorVersion(sdk!, options.sdk !== undefined));
          }
        } catch (cause) {
          startupFailure = { cause };
        }
        // The installed release decides which environment keys Cursor resolves and its shell output's source.
        native.shellSource = cursorShellSource(reportedVersion);
        const keys = cursorKeyEnvironment(cursorKeyRule(reportedVersion, credentialDiscovery));
        const route = credentialRoute(options, keys);
        const keyReport = route.kind === 'api_key_option' ? { authSource: route.kind } : cursorKeyReport(reportedVersion, keys);
        credentialGuard.adoptRoute(route, startup);
        if (startupFailure) {
          try {
            const failure = native.failure(startupFailure.cause, sdk ? 'read SDK version' : 'load SDK');
            if (!sdk) loadError = failure;
          } catch {
            // If the SDK error itself cannot be inspected, keep the fixed missing-SDK
            // fallback for session open. Version diagnostics are always advisory.
          }
        }
        const auth = createCursorAuthentication({ route, native, display, credentialGuard, ...(sdk ? { sdk } : {}),
          ...(options.loginKeyName === undefined ? {} : { loginKeyName: options.loginKeyName }) });
        let versionIssue: string | undefined;
        function visibleVersion() {
          if (reportedVersion === undefined) return undefined;
          if (display.isProtectedIdentifier(reportedVersion)) {
            if (versionIssue) return undefined;
            versionIssue = 'cursor_sdk_version_private';
            native.diagnostic(versionIssue);
            return undefined;
          }
          const hasControls = /[\u0000-\u001F\u007F-\u009F]/u.test(reportedVersion);
          const range = hasControls ? nativeVersionRange(reportedVersion) : undefined;
          if (hasControls && range === undefined) return undefined;
          return display.nativeField(reportedVersion, { limit: 160, trim: true }, range)?.text || undefined;
        }
        const configuration = createCursorConfiguration({ route, native, display, auth, ...(sdk ? { sdk } : {}) });
        bindingControls?.bind({
          route, native, display, auth, sdk, version: visibleVersion(),
          async refresh(cwd, signal) { await credentialGuard.refreshMcpCredentials([cwd], signal); },
        });
        const sessions = new Map<() => Promise<void>, string>();
        const openings = new Map<Promise<AgentProviderSession>, string>();
        const unclaimedCreations = new Set<symbol>();
        const orphaned = new Set<() => Promise<void>>();
        const settleClose = async (close: () => Promise<void>) => { try { await close(); } catch { orphaned.add(close); } };
        const reconfiguring = new Set<Promise<unknown>>();
        // Each session's close attempt while it runs, a user's retry included, which disposal joins.
        const closing = new Set<Promise<unknown>>();
        const resume = sdk?.Agent.resume;
        const lifetime = new AbortController();
        const closeTimeoutMs = cursorCleanupLimit(options.limits?.closeTimeoutMs);
        const dispose = createCursorDisposal({ deadlineMs: cursorCleanupLimit(options.limits?.disposeTimeoutMs),
          abort: () => lifetime.abort(), auth, sessions, orphaned, unclaimedCreations, native, credentialGuard,
          pending: () => [...openings.keys(), ...reconfiguring, ...closing] });

        async function withInstance<T>(callerSignal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
          if (!callerSignal) return run(lifetime.signal);
          const scope = createAbortScope({ ownerSignal: lifetime.signal, callerSignal });
          try { return await run(scope.signal); }
          finally { scope.dispose(); }
        }

        function refreshProbeCredentials(signal?: AbortSignal) {
          return credentialGuard.refreshMcpCredentials([...sessions.values(), ...openings.values()], signal);
        }

        function open(context: AgentProviderSessionContext, nativeId?: string,
          onBindingCreated?: Parameters<import('@agen-ai/agent-runtime').AgentProviderAdapter['createSession']>[0]['onBindingCreated']) {
          let disposeOpening: (() => Promise<void>) | undefined;
          return withInstance(context.signal, (signal) => {
            signal.throwIfAborted();
            const write = createCursorJoinedWrite();
            const operation = Promise.resolve().then(() => openAgent(signal, write));
            openings.set(operation, context.workingDirectory);
            const release = () => openings.delete(operation);
            void operation.then(release, release);
            return write.observe(operation, signal, () => {
              if (disposeOpening) void disposeOpening().catch(() => undefined);
              if (!write.dispatched) signal.throwIfAborted();
              throw new CursorFailure(cursorError('cursor_operation_aborted', 'The Cursor operation was aborted.'));
            });
          });

          async function openAgent(signal: AbortSignal, write: CursorJoinedWrite) {
            signal.throwIfAborted();
            if (!sdk) throw loadError ?? new CursorFailure(cursorError('cursor_sdk_unavailable', 'The Cursor SDK is unavailable.'));
            auth.assertRoute();
            const refreshCredentials = (signal?: AbortSignal, report?: boolean) =>
              credentialGuard.refreshMcpCredentials([context.workingDirectory], signal, report);
            await refreshCredentials(signal);
            const selections = readSelections(context.configuration);
            const controls = bindingControls?.current();
            if (controls) {
              if (nativeId !== undefined || controls.sessionId !== context.sessionId) throw new ControlError('denied', 'open');
              await controls.verify(signal);
            } else await configuration.validateSelection(selections, signal);
            const manualConnection: { observe?: (value: unknown) => void } = {};
            const onConnectionStateChange = (value: unknown) => manualConnection.observe?.(value);
            const args = cursorAgentOptions({ route, options, cwd: context.workingDirectory, selections, controls, onConnectionStateChange,
              onMcpAuthFailure: () => native.applicationFailure('onMcpAuthRequest') });
            if (nativeId?.startsWith('bc-')) {
              throw new CursorFailure(cursorError('cursor_binding_invalid', 'The Cursor binding does not identify a local conversation.'));
            }
            if (nativeId && !resume) throw new CursorFailure(cursorError('cursor_resume_unavailable', 'The installed Cursor SDK cannot resume agents.'));
            if (controls) admitCursorCreate(controls, args, route, options, signal);
            signal.throwIfAborted();
            // Local can persist the first run before the create promise rejects. No handle means
            // no trustworthy identity for a cleanup attempt, even for an apparent setup error.
            const creation = controls ? Symbol() : undefined;
            const agent = await native.dispatch(nativeId ? 'resume agent' : 'create agent', nativeId ? 'Agent.resume' : 'Agent.create', () => {
              if (creation) unclaimedCreations.add(creation);
              return nativeId && resume ? resume.call(sdk!.Agent, nativeId, args) : sdk!.Agent.create(args);
            }, write);
            const store = options.agentStore, cwd = context.workingDirectory;
            const local = { cwd, ...(store ? { store } : {}) };
            let initialRun: ReturnType<typeof ownCursorInitialRun> | undefined;
            const release = controls ? { canRelease: false } : undefined;
            const disposeAgent = cursorAgentDisposal(agent, native, release);
            const closeAgent = async (write?: CursorJoinedWrite) => {
              // Do not spend the single disposal on an empty handle. In this race a
              // rejected send can still acquire an executor after asyncDispose returns.
              if (initialRun?.awaitingStartup) await initialRun.release(write);
              // The executor lease and the reserved first run are independent cleanup obligations.
              try {
                await disposeAgent(write);
              } finally {
                if (initialRun?.pending) await initialRun.release(write);
              }
              if (release && (!release.canRelease || !initialRun)) throw new ControlError('incomplete', 'cleanup');
            };
            try {
              // This opening now owns closeAgent until it closes or transfers to sessions or orphaned.
              if (creation) unclaimedCreations.delete(creation);
              const createdAgentId = controls ? cursorLocalAgentId(agent) : undefined;
              if (nativeId === undefined) initialRun = ownCursorInitialRun({ agent, sdk, native, ...local, createdAgentId });
              if (release && !release.canRelease) throw new ControlError('unsupported', 'open');
              if (nativeId && nativeId !== agent.agentId) {
                throw new CursorFailure(cursorError('cursor_binding_invalid', 'Cursor did not return the same conversation after resume.'));
              }
              if (signal.aborted) {
                throw new CursorFailure(cursorError('cursor_open_aborted', 'The Cursor session opening was aborted.'));
              }
              const binding = createProviderSessionBinding({ conversationId: createdAgentId ?? agent.agentId });
              if (controls) bindCursorAgent(controls, agent, binding.conversationId, display);
              native.acknowledge('onBindingCreated', () => onBindingCreated?.(binding));
              signal.throwIfAborted();
              const { session, disposeSession } = createCursorSession({
                agent, binding, sessionId: context.sessionId, cwd, selections, auth, controls,
                catalog: async (signal, selections) => {
                  await refreshCredentials(signal);
                  return configuration.listConfiguration(signal, selections);
                },
                options, display, native, closeAgent, manualConnection, refreshCredentials,
                ...credentialGuard.publicationRefresh,
                unlocking: credentialGuard.unlocking,
                onUnheldAttempts: credentialGuard.onUnheldAttempts,
                ...(initialRun ? { initialRun } : {}),
                management: {
                  ...Object.fromEntries((['archive', 'unarchive', 'delete'] as const).flatMap((action) => {
                    const method = sdk!.Agent[action];
                    return typeof method === 'function'
                      ? [[action, (write: CursorJoinedWrite) => native.dispatch(action, `Agent.${action}`, () => method.call(sdk!.Agent, agent.agentId, local), write)]] : [];
                  })),
                },
                closeTimeoutMs, onClosed: () => { sessions.delete(disposeSession); },
                onCloseAttempt: (attempt) => { closing.add(attempt); void attempt.finally(() => closing.delete(attempt)).catch(() => undefined); },
                onReconfiguration(work) {
                  const settled = () => { reconfiguring.delete(work); };
                  reconfiguring.add(work);
                  void work.then(settled, settled);
                },
                ...(resume ? { async reconfigure(selections, write, signal) {
                  auth.assertRoute();
                  await refreshCredentials(signal);
                  await configuration.validateSelection(selections, signal);
                  const args = cursorAgentOptions({ route, options, cwd: context.workingDirectory, selections, onConnectionStateChange,
              onMcpAuthFailure: () => native.applicationFailure('onMcpAuthRequest') });
                  signal.throwIfAborted();
                  const candidate = await native.dispatch('apply native configuration', 'Agent.resume',
                    () => resume.call(sdk!.Agent, agent.agentId, args), write, { uncertainOnTransportFailure: true });
                  const close = cursorAgentDisposal(candidate, native);
                  const abandon = () => settleClose(close);
                  if (candidate.agentId === agent.agentId) return { agent: candidate, close, abandon };
                  await abandon();
                  throw new CursorFailure(cursorError('cursor_binding_invalid', 'Cursor did not return the same conversation after configuration.'));
                } } : {}),
              });
              sessions.set(disposeSession, cwd);
              disposeOpening = disposeSession;
              return session;
            } catch (cause) {
              const failure = controls && cause instanceof ControlError ? cause : native.failure(cause, 'open agent');
              try { await closeAgent(); }
              catch (cleanup) {
                orphaned.add(closeAgent);
                throw createAgentProviderSessionCleanupError({
                  openingInput: context, providerKey: CURSOR_PROVIDER_KEY, errors: [failure, cleanup],
                  retryCleanup: async () => { await closeAgent(); orphaned.delete(closeAgent); },
                });
              }
              throw failure;
            }
          }
        }

        return {
          instanceId, reportApplicationCallbackFailure: native.applicationFailure,
          capabilities: buildCursorCapabilities({ authentication: auth.authentication.kind === 'supported',
            resume: !!resume, loaded: !!sdk, structuredTurn: bindingControls?.supportsStructuredTurn() ?? false }),
          adapter: {
            createSession: (context) => open(context, undefined, context.onBindingCreated),
            resumption: resume ? { kind: 'supported', resumeSession: (context) => open(context, context.binding.conversationId) } : unsupported,
            branching: unsupported,
            authentication: auth.authentication,
          },
          accountQuota: unsupported, environment: unsupported,
          checkReadiness: (input) => withInstance(input?.signal, async (signal) => {
            await refreshProbeCredentials(signal);
            signal.throwIfAborted();
            const state = sdk ? await auth.read(signal) : undefined;
            const catalog = state?.status === 'authenticated'
              ? await configuration.modelsRequiringSelection(signal).then(
                (modelOptions) => ({ modelOptions }),
                (cause: unknown) => ({ cause }),
              ) : undefined;
            signal.throwIfAborted();
            const checkedAt = new Date().toISOString(), version = visibleVersion();
            const diagnostics = { ...keyReport, ...(versionIssue ? { versionIssue } : {}),
              ...(credentialDiscovery === 'declared-only' ? { maskingMode: credentialDiscovery } : {}),
              ...harnessCompatibilityAdvisory(parseHarnessVersion(reportedVersion), CURSOR_RECORDED_SDK_RELEASE) };
            const info = { checkedAt, diagnostics, ...(version === undefined ? {} : { version }) };
            if (!sdk) return createAgentProviderReadiness({ ...info, status: 'missing_executable',
              reason: cursorError('cursor_sdk_not_installed', 'Install the Cursor SDK to use this provider.') });
            if (catalog) {
              if ('modelOptions' in catalog) {
                const { modelOptions } = catalog;
                if (modelOptions) return createAgentProviderReadiness({ ...info, status: 'unavailable',
                  diagnostics: { ...diagnostics, modelOptions: modelOptions.slice(0, 100).map(({ optionId }) => optionId) },
                  reason: cursorModelRequired() });
                return createAgentProviderReadiness({ ...info, status: 'ready' });
              }
              return createAgentProviderReadiness({ ...info, status: 'unavailable', reason: native.failure(catalog.cause, 'model catalog').error });
            }
            return createAgentProviderReadiness({ ...info, status: state?.status === 'unauthenticated' ? 'missing_credentials' : 'unavailable',
              reason: cursorError('cursor_credentials_unavailable', 'Cursor did not report an available credential.', 'authentication') });
          }),
          authenticationState: { read: (input) => withInstance(input?.signal, async (signal) => {
            await refreshProbeCredentials(signal);
            return auth.read(signal);
          }) },
          configuration: { listConfiguration: (input) => withInstance(input?.signal, async (signal) => {
            await refreshProbeCredentials(signal);
            return configuration.listConfiguration(signal);
          }) },
          dispose,
        };
      } catch (cause) {
        credentialGuard.release();
        native.release();
        throw native.failure(cause, 'materialize SDK');
      }
    },
  });
  return Object.freeze({
    ...driver,
    materialize(definition: AgentProviderInstanceDefinition & { readonly signal?: AbortSignal }) {
      const { signal } = definition;
      signal?.throwIfAborted();
      const operation = driver.materialize(definition);
      return signal ? awaitSignal({
        operation: Promise.resolve(operation), signal,
        onLateResolution(instance) { void Promise.resolve().then(() => instance.dispose()).catch(() => undefined); },
      }) : operation;
    },
  } satisfies CursorProviderDriver);
}
