// ------------------------------------------------------------------------------------------------
//                driver.ts - Native Claude Code instance composition - Dependencies: runtime, kit
// ------------------------------------------------------------------------------------------------

import {
  defineAgentProviderDriver, type AgentProviderDriver, type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';

import { claudeCodeRouteCapabilities } from '../capabilities.js';
import { claudeCodeInputCapability } from '../capabilityValues.js';
import { CLAUDE_CODE_PROVIDER_KEY } from '../index.js';
import { createClaudeCodeAuthentication } from './authentication/index.js';
import { claudeCodeConfigurationCatalog, claudeCodeNativeConfiguration, claudeCodeNativeOptions } from './configuration.js';
import type { ClaudeCodeConfigurationQuery } from './configurationReport.js';
import { claudeCodeReportedCredentials } from './configuredCredentials.js';
import type { ClaudeCodeDriverControl } from './controls/discovery.js';
import { protectClaudeCodePorts } from './credentialPorts.js';
import { createClaudeCodeCredentialGuard } from './credentials.js';
import { claudeCodeCallbackFailure, emitClaudeCodeDiagnostic, invokeClaudeCodeCallback } from './diagnostics.js';
import { createClaudeCodeDisplayPolicy, withClaudeCodeDisplayPolicy } from './displayText.js';
import { ClaudeCodeProviderError } from './errors.js';
import { claudeCodeCredentialValues, claudeCodeLogLocations, createClaudeCodeEnvironments } from './environment.js';
import { probeClaudeCode, probeClaudeCodeLoginMethods, resolveClaudeCodeExecutable, type ClaudeCodeExecutable, type ClaudeCodeProbeResult } from './executable.js';
import { claudeCodeFileRecord } from './fileAccess.js';
import { createClaudeCodeKeyUnlocker } from './keyUnlocking.js';
import { createClaudeCodeLearning, type ClaudeCodeLearningBudget, type ClaudeCodeLearningRead } from './learning.js';
import { validateClaudeCodeProviderOptions, type ClaudeCodeProviderOptions } from './options.js';
import { ClaudeCodeParsedJson } from './parsedJson.js';
import { createClaudeCodeAccountQuota } from './ports/accountQuota.js';
import { createClaudeCodeInstanceEnvironment } from './ports/environment.js';
import { createClaudeCodeModelCatalog } from './ports/modelCatalog.js';
import { createClaudeCodeNativeQueries } from './ports/nativeQuery.js';
import { ClaudeCodeSecureStores, createClaudeCodeProcessInputs, type ClaudeCodeProcessInputs } from './processInputs.js';
import { createClaudeCodeReadinessCheck } from './readiness.js';
import {
  CLAUDE_CODE_MCP_FIELDS_UNREPORTED, CLAUDE_CODE_MCP_STATUS_UNREPORTED, CLAUDE_CODE_MCP_VALUES_PENDING, CLAUDE_CODE_STDERR_HOLD_EXCEEDED,
  claudeCodeReportRead, type ClaudeCodeReportHooks,
} from './reportLearning.js';
import { createClaudeCodeSdkLoader } from './sdkLoader.js';
import { createClaudeCodeWriteOwner, waitForClaudeCodeCaller } from './session/callerWait.js';
import { claudeCodeCleanupResult } from './session/core.js';
import { openClaudeCodeSession, type ClaudeCodeOpeningOptions } from './session/open.js';
import { CLAUDE_CODE_SHUTDOWN_MS } from './session/process.js';
import { createClaudeCodeDisposer } from './session/disposal.js';
import { createClaudeCodeLedger } from './session/ledger.js';
import { createClaudeCodeProcessRegistry } from './session/processRegistry.js';
import { CLAUDE_CODE_INTERRUPT_GRACE_MS } from './session/teardown.js';

/** Beyond a session close's deadline and one Claude Code's whole end: the close's own slack and the steps around them. */
const DISPOSE_SLACK_MS = 1_000;

export function parseClaudeCodeConfiguration(input: unknown): Readonly<Record<string, never>> {
  if (input !== undefined && input !== null && (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length > 0)) {
    throw new TypeError('Claude Code instances take their settings from the driver options.');
  }
  return {};
}

export function buildClaudeCodeProviderDriver(options: ClaudeCodeProviderOptions, control?: ClaudeCodeDriverControl): AgentProviderDriver {
  validateClaudeCodeProviderOptions(options);
  return defineAgentProviderDriver({
    providerKey: CLAUDE_CODE_PROVIDER_KEY,
    supportsMultipleInstances: true,
    parseConfiguration: parseClaudeCodeConfiguration,
    createInstance({ instanceId }): MaterializedAgentProviderInstance {
      const credentials = options.credentials ?? 'harness-login';
      const environments = createClaudeCodeEnvironments({
        ...(options.env ? { env: options.env } : {}), credentials,
        ...(options.configDir ? { configDir: options.configDir } : {}), ...(options.clientApp ? { clientApp: options.clientApp } : {}),
      });
      // Always a guard: Claude Code's configuration files may name credentials for any session's working directory.
      const declaredLocked: [string, readonly string[]][] = [];
      const guard = createClaudeCodeCredentialGuard([...claudeCodeCredentialValues({
        environments, credentials, ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
        ...(options.extraSecretValues ? { extraSecretValues: options.extraSecretValues } : {}),
        locked: (block, passphrases) => { declaredLocked.push([block, passphrases]); },
      })], {
        always: true,
        // A raw string at a published text field is a gap in construction: reported once per field, by name only.
        onUnfitted: (field) => emitClaudeCodeDiagnostic(diagnostics, {
          reasonCode: 'claude_code_text_unfitted', exitCode: null, signal: null, stderrBytes: 0, harnessLogs, fieldPath: field }),
      });
      const harnessLogs = claudeCodeLogLocations(environments);
      const diagnostics = { ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}), ...(guard ? { guard } : {}), harnessLogs };
      const callbackFailed = claudeCodeCallbackFailure(diagnostics);
      const displayPolicy = createClaudeCodeDisplayPolicy(options.displayPolicy, guard, callbackFailed);
      const disposalWrites = createClaudeCodeWriteOwner();
      const now = () => {
        const observed = invokeClaudeCodeCallback(callbackFailed, options.now);
        return observed instanceof Date ? observed : new Date();
      };
      // Dispose ends every wait before a start, and nothing starts after it.
      const owner = new AbortController();
      // Encrypted keys are opened in the background, once their values are learned (keyUnlocking.ts): the declared ones at once.
      const unlocker = createClaudeCodeKeyUnlocker({ learn: (values) => guard?.learn(values), expired: () => emitClaudeCodeDiagnostic(diagnostics, {
        reasonCode: 'claude_code_key_forms_pending', exitCode: null, signal: null, stderrBytes: 0, harnessLogs }) });
      for (const [block, passphrases] of declaredLocked) unlocker.offer(block, passphrases);
      unlocker.run();
      const learning = createClaudeCodeLearning(guard, options.limits?.credentialReadMs, unlocker);
      const unsettled = () => emitClaudeCodeDiagnostic(diagnostics, {
        reasonCode: 'claude_code_credentials_unsettled', exitCode: null, signal: null, stderrBytes: 0, harnessLogs });
      // What leaves output protection incomplete for the instance, in the order it happened, which readiness lists: an untraced
      // plugin option and a field Claude's report hides, each with one diagnostic; a process's missing report (with why) and its held
      // stderr past the bound, with one diagnostic for each process.
      const incomplete: string[] = [];
      const recorded = (reasonCode: string) => !incomplete.includes(reasonCode) && incomplete.push(reasonCode) > 0;
      // A configuration warning can arrive before the guard has learned the credentials in these paths.
      const diagnose = (reasonCode: string, outcome?: string) => emitClaudeCodeDiagnostic(diagnostics, {
        reasonCode, exitCode: null, signal: null, stderrBytes: 0,
        harnessLogs: reasonCode === 'claude_code_configuration_untraced' ? [] : harnessLogs, ...(outcome ? { outcome } : {}) });
      const protectionLost = (reasonCode: string) => { if (recorded(reasonCode)) diagnose(reasonCode); };
      const processProtectionLost = (reasonCode: string, outcome?: string) => { recorded(reasonCode); diagnose(reasonCode, outcome); };
      const traceLost = () => protectionLost('claude_code_configuration_untraced');
      const fieldsHidden = () => protectionLost(CLAUDE_CODE_MCP_FIELDS_UNREPORTED);
      // Claude's secure storage as the latest read found it: a status reply's client IDs pair with it at once (reportLearning.ts).
      const stores = new ClaudeCodeSecureStores(control !== undefined);
      // Every read of the instance parses a JSON text once, whichever process or replay reads it (parsedJson.ts).
      const parsed = new ClaudeCodeParsedJson();
      /** The configuration files Claude Code will read when it starts in `directory` (learning.ts), kept in its process's `record`. */
      const readFiles = (directory: string, inputs?: ClaudeCodeProcessInputs, dynamic = options.mcpServers): ClaudeCodeLearningRead =>
        (unreadable, locked) => {
          const record = inputs?.record ?? claudeCodeFileRecord();
          return record.record(() => claudeCodeReportedCredentials({}, {
            ...(inputs ? inputs.startupSettings(unreadable) : { onUnreadable: unreadable }),
            env: environments.harness, cwd: directory, ...(environments.configDir ? { configDir: environments.configDir } : {}),
            ...(dynamic ? { dynamic } : {}), onUntraced: traceLost, beforeStart: true, locked, stores, parsed }));
        };
      /** Before a probe, `claude auth` command or native read starts in `directory`: its own read, under its own budget. */
      const beforeStart = async (directory: string, signal?: AbortSignal, inputs?: ClaudeCodeProcessInputs, dynamic = options.mcpServers) => {
        if (await learning.budget().wait(readFiles(directory, inputs, dynamic), signal ? AbortSignal.any([owner.signal, signal]) : owner.signal) === 'unfinished') unsettled();
        owner.signal.throwIfAborted();
      };
      /** A native read's inputs in `directory` (processInputs.ts): every release of its held stderr classifies them first. */
      const processInputs = (directory: string, dynamic = options.mcpServers) => createClaudeCodeProcessInputs({ env: environments.harness, cwd: directory,
        ...(environments.configDir ? { configDir: environments.configDir } : {}), ...(dynamic ? { dynamic } : {}),
        onUntraced: traceLost, onFieldsHidden: fieldsHidden, stores, parsed, onDiverged: () => diagnose('claude_code_configuration_mirror_diverged') }, (values) => guard?.learn(values));
      /** Once a native read's Claude Code has answered its handshake in `directory`: its own report, under its own budget. */
      const afterStart = async (query: ClaudeCodeConfigurationQuery, directory: string, signal: AbortSignal, hooks: ClaudeCodeReportHooks, inputs = processInputs(directory)) => {
        if (await learning.budget().wait(claudeCodeReportRead(() => query, inputs, hooks), AbortSignal.any([owner.signal, signal])) === 'unfinished') unsettled();
      };
      const sdk = createClaudeCodeSdkLoader(options.sdk);
      let executable: ClaudeCodeExecutable | undefined;
      const resolveExecutable = () => executable ??= resolveClaudeCodeExecutable({
        option: options.pathToClaudeCodeExecutable, env: environments.harness, sdkEntry: sdk.entry(),
      });
      const sessionExecutable = () => control ? resolveExecutable().commandPath : resolveExecutable().sessionPath;
      const cwd = control?.workingDirectory ?? environments.harness.HOME ?? process.cwd();
      const root = typeof process.getuid === 'function' && process.getuid() === 0;
      const probeTimeoutMs = options.limits?.probeTimeoutMs;
      // Disposal joins probes, openings, reads, and every process the instance still owns.
      const processes = createClaudeCodeProcessRegistry();
      const ledger = createClaudeCodeLedger(processes);
      const probeInput = (signal: AbortSignal) => ({
        ...(control && { checkDiscovery: control.checkDiscovery }),
        commandPath: resolveExecutable().commandPath, env: environments.probe, cwd, signal, registry: processes, ...(probeTimeoutMs ? { timeoutMs: probeTimeoutMs } : {}),
        onFailure: (reasonCode: string) => emitClaudeCodeDiagnostic(diagnostics, { reasonCode, exitCode: null, signal: null, stderrBytes: 0, harnessLogs }),
      });
      const runProbe = (signal: AbortSignal) => probeClaudeCode(probeInput(signal));
      let probed: { promise: Promise<ClaudeCodeProbeResult>; callers: number; finished: boolean; controller: AbortController } | undefined;
      const probe = (signal?: AbortSignal) => {
        owner.signal.throwIfAborted();
        signal?.throwIfAborted();
        if (!probed) {
          const controller = new AbortController();
          const lifetime = AbortSignal.any([owner.signal, controller.signal]);
          const promise = beforeStart(cwd, lifetime).then(() => {
            lifetime.throwIfAborted();
            return runProbe(lifetime);
          });
          const started = { promise, controller, callers: 0, finished: false };
          probed = started;
          const failed = () => { if (probed === started) probed = undefined; };
          const tracked = promise.then((result) => { if (!result.version) failed(); }, failed)
            .finally(() => { started.finished = true; });
          void ledger.owe('probe', tracked);
        }
        const pending = probed;
        pending.callers += 1;
        return waitForClaudeCodeCaller(pending.promise, signal, undefined, (departure) => {
          pending.callers -= 1;
          if (departure !== true || pending.callers !== 0 || pending.finished) return;
          if (probed === pending) probed = undefined;
          pending.controller.abort(signal?.reason);
        });
      };
      const sessions = new Set<() => Promise<unknown>>();
      const exits = new Map<string, Promise<void>>();
      const disposeMs = options.limits?.disposeTimeoutMs
        ?? (options.limits?.interruptGraceMs ?? CLAUDE_CODE_INTERRUPT_GRACE_MS) + CLAUDE_CODE_SHUTDOWN_MS + DISPOSE_SLACK_MS;
      const queries = createClaudeCodeNativeQueries({
        loadSdk: sdk.load, env: environments.harness, diagnostics, pathToClaudeCodeExecutable: sessionExecutable, beforeStart, afterStart, processInputs,
        onHoldExceeded: () => processProtectionLost(CLAUDE_CODE_STDERR_HOLD_EXCEEDED),
        onReportMissing: (why: string) => processProtectionLost(CLAUDE_CODE_MCP_STATUS_UNREPORTED, why),
        onValuesPending: () => processProtectionLost(CLAUDE_CODE_MCP_VALUES_PENDING), onFieldsPending: fieldsHidden,
        ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}), ...(options.stderr ? { stderr: options.stderr } : {}), processes,
        ...(options.processHost ? { processHost: options.processHost } : {}), instance: owner.signal,
      });
      const models = createClaudeCodeModelCatalog({ queries, cwd });
      const route = credentials === 'harness-login' ? 'harness_login' as const : 'api_key' as const;
      const auth = createClaudeCodeAuthentication({
        commandPath: () => resolveExecutable().commandPath, env: environments.harness, instance: owner.signal,
        ...(environments.configDir ? { configDir: environments.configDir } : {}), cwd, harnessLogs, disposalWrites,
        ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}), ...(guard ? { guard } : {}), now,
        beforeStart: (signal) => beforeStart(cwd, signal), processes, owe: ledger.owe,
        async loginMethods(signal) {
          await beforeStart(cwd, signal);
          return probeClaudeCodeLoginMethods(probeInput(signal));
        },
        ...(options.limits?.loginTimeoutMs ? { loginTimeoutMs: options.limits.loginTimeoutMs } : {}),
        ...(probeTimeoutMs ? { statusTimeoutMs: probeTimeoutMs } : {}),
        onChanged: () => { models.invalidate(); quota.invalidate(); probed = undefined; },
      });
      const quota = createClaudeCodeAccountQuota({ route, queries, cwd, readStatus: auth.readStatus, now });
      let cachedModes: readonly string[] = [];
      const opening: ClaudeCodeOpeningOptions = {
        loadSdk: sdk.load, env: environments.harness, diagnostics, now, learning, readFiles, instance: owner.signal, disposalWrites, onUntraced: traceLost,
        incomplete: () => incomplete, onIncomplete: processProtectionLost, onFieldsHidden: fieldsHidden, stores, parsed,
        ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
        ...(options.executionLimits ? { executionLimits: options.executionLimits } : {}),
        ...(displayPolicy ? { displayPolicy } : {}), ...(options.stderr ? { stderr: options.stderr } : {}),
        ...(options.limits?.interruptGraceMs ? { interruptGraceMs: options.limits.interruptGraceMs } : {}),
        ...(options.limits?.contextUsageReadMs ? { contextUsageReadMs: options.limits.contextUsageReadMs } : {}),
        flowLimits: {
          ...(options.limits?.outputCapacity ? { outputCapacity: options.limits.outputCapacity } : {}),
          ...(options.limits?.idleCapacity ? { idleCapacity: options.limits.idleCapacity } : {}),
        },
        get pathToClaudeCodeExecutable() { return sessionExecutable(); },
        permissionModes: () => cachedModes,
        models: models.models,
        onModels: models.observe,
        processes, sessions, exits, owe: ledger.owe, ...(options.processHost ? { processHost: options.processHost } : {}),
      };
      let modesKnown = false;
      if (control) {
        control.bind({
          queries, sdk, executable: resolveExecutable, redact: (text) => guard?.redact(text) ?? text,
          async probe(signal) {
            const result = await probe(signal);
            cachedModes = result.permissionModes;
            return result;
          },
        });
      } else {
        void probe().then((result) => { cachedModes = result.permissionModes; modesKnown = result.version !== undefined; }, () => undefined);
      }
      /**
       * Option ids the application hands back name the raw native values Claude Code receives. On a cold instance the opening runs its
       * own probe, never joining the instance's: its read is under the opening's own budget, and the opening's abort ends it.
       */
      async function native<Request extends Parameters<typeof openClaudeCodeSession>[1]>(request: Request, budget: ClaudeCodeLearningBudget): Promise<Request> {
        const { context } = request;
        context.signal?.throwIfAborted();
        if (!modesKnown) {
          const signal = context.signal ? AbortSignal.any([owner.signal, context.signal]) : owner.signal;
          await budget.wait(readFiles(cwd), signal);
          signal.throwIfAborted();
          const result = await runProbe(signal);
          cachedModes = result.permissionModes;
          modesKnown ||= result.version !== undefined;
        }
        const natives = claudeCodeNativeOptions({ models: models.models(), permissionModes: cachedModes, root, selections: {}, effective: {} });
        return { ...request, context: { ...context, configuration: claudeCodeNativeConfiguration(context.configuration, natives) } };
      }
      /** Set at disposal's seal, which ends admission: an opening after it starts nothing. */
      let sealed = false;
      // Every opening is registered in the ledger before its first await, so dispose joins it as it does every other piece of owed work.
      const open = (request: Parameters<typeof openClaudeCodeSession>[1]) => {
        if (sealed) return Promise.reject(new ClaudeCodeProviderError('claude_code_instance_disposed', 'The Claude Code instance was disposed.'));
        const opened = (async () => {
          const budget = learning.budget();
          if (control) {
            const runtime = control.current();
            runtime.check();
            return openClaudeCodeSession({ ...opening, control: runtime }, { ...request, budget });
          }
          return openClaudeCodeSession(opening, { ...await native(request, budget), budget });
        })();
        void ledger.owe('opening', opened.catch(() => undefined));
        return waitForClaudeCodeCaller(opened);
      };
      const dispose = createClaudeCodeDisposer({
        ledger, sessions, deadlineMs: disposeMs, sealed: () => { sealed = true; },
        begin: () => {
          owner.abort(new ClaudeCodeProviderError('claude_code_instance_disposed', 'The Claude Code instance was disposed.'));
          unlocker.dispose();
        },
        // Each read is waited for whichever fails first; a failure is owed work, never the end of the wait.
        reads: () => Promise.allSettled([() => auth.dispose(), () => quota.dispose(), () => queries.dispose()]
          .map((end) => new Promise((resolve) => { resolve(end()); }))).then((ended) => {
          if (ended.some((read) => read.status === 'rejected')) throw new ClaudeCodeProviderError('claude_code_instance_disposed', 'A read did not end.');
        }),
        unconfirmed: () => emitClaudeCodeDiagnostic(diagnostics, {
          reasonCode: 'claude_code_process_group_termination_unconfirmed', exitCode: null, signal: null, stderrBytes: 0, harnessLogs }),
      });
      const instance: MaterializedAgentProviderInstance = {
        instanceId,
        capabilities: claudeCodeRouteCapabilities(route),
        reportApplicationCallbackFailure: callbackFailed,
        adapter: {
          createSession: (context) => open({ kind: 'create', context }),
          resumption: { kind: 'supported', resumeSession: (context) => open({ kind: 'resume', context }) },
          branching: { kind: 'through_turn', branchSession: (context) => open({ kind: 'branch', context }) },
          authentication: route === 'harness_login' ? auth.authentication : { kind: 'unsupported' },
        },
        accountQuota: quota.port,
        environment: createClaudeCodeInstanceEnvironment({ queries, now }),
        checkReadiness: (input) => createClaudeCodeReadinessCheck({
          executable: resolveExecutable, probe, readStatus: auth.readStatus, sdkVersion: sdk.version, route, now, incomplete: () => incomplete,
        })(input),
        configuration: {
          async listConfiguration(input) {
            owner.signal.throwIfAborted();
            const signal = input?.signal;
            signal?.throwIfAborted();
            const pending = Promise.allSettled([models.read(signal), probe(signal)]);
            void ledger.owe('catalog', pending);
            const [read, probed] = await waitForClaudeCodeCaller(pending, signal);
            if (read.status === 'rejected') throw read.reason;
            if (probed.status === 'rejected') throw probed.reason;
            const [listed, probedModes] = [read.value, probed.value];
            return claudeCodeConfigurationCatalog({ models: listed, permissionModes: probedModes.permissionModes, root,
              revision: models.revision(), selections: {}, effective: {} });
          },
          readInputCapability: () => claudeCodeInputCapability(),
        },
        authenticationState: auth.authenticationState,
        dispose: () => {
          const leave = disposalWrites.enter();
          return claudeCodeCleanupResult(waitForClaudeCodeCaller(dispose(), undefined, undefined, leave, (outcome) => outcome.cleanup === 'owed' ? 'owed' : false));
        },
      };
      return protectClaudeCodePorts(guard, instance, (operation) => withClaudeCodeDisplayPolicy(displayPolicy, operation));
    },
  });
}
