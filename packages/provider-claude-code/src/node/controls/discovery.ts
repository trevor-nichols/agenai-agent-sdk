// ------------------------------------------------------------------------------------------------
//                discovery.ts - Workspace-scoped, prompt-free Claude Code control discovery
// ------------------------------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { parseAgentCapabilities } from '@agen-ai/agent-protocol';
import {
  createAgentProviderReadiness, type AgentProviderInstanceDefinition, type MaterializedAgentProviderInstance,
} from '@agen-ai/agent-runtime';
import { awaitSignal, ControlError, createAbortScope } from '@agen-ai/provider-kit';
import { snapshotControlData, type ControlExecution, type ControlSource } from '@agen-ai/provider-kit/node';

import { createClaudeCodeCapabilities } from '../../capabilities.js';
import type { ClaudeCodeControlField, ClaudeCodeControlMenu, ClaudeCodeControlSelection } from '../../controlTypes.js';
import { buildClaudeCodeProviderDriver, parseClaudeCodeConfiguration } from '../driver.js';
import { claudeCodeError } from '../errors.js';
import type { ClaudeCodeExecutable, ClaudeCodeProbeResult } from '../executable.js';
import { isNativeRecord } from '../nativeRecords.js';
import { CLAUDE_CODE_NATIVE_READ_TIMEOUT_MS, type ClaudeCodeNativeQueries } from '../ports/nativeQuery.js';
import type { ClaudeCodeSdkLoader } from '../sdkLoader.js';
import { readClaudeCodeControlMenu } from './catalog.js';
import type { ClaudeCodeControlledProviderOptions } from './index.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';
import { bindClaudeCodeSources } from './registrations.js';
import { emptyClaudeCodePolicy } from './sourcePolicy.js';
import { verifyClaudeCodeSources } from './startup.js';

type Execution = ControlExecution<ClaudeCodeControlSelection, ClaudeCodeControlField, 'claude_code'>;
type Source = Omit<ControlSource<ClaudeCodeControlMenu, ClaudeCodeControlSelection, ClaudeCodeControlField>, 'prepare'>;

interface DiscoveryPorts {
  readonly queries: ClaudeCodeNativeQueries;
  readonly sdk: ClaudeCodeSdkLoader;
  readonly executable: () => ClaudeCodeExecutable;
  readonly redact: (text: string) => string;
  readonly probe: (signal: AbortSignal) => Promise<ClaudeCodeProbeResult>;
}

export interface ClaudeCodeDriverControl {
  readonly workingDirectory: string;
  readonly bind: (ports: DiscoveryPorts) => void;
  readonly checkDiscovery: () => void;
  readonly current: () => ClaudeCodeControlRuntime;
}

/** Keep the executable and both host-selected roots bound to their original filesystem objects.
 * The host rotates its opaque authority when policy or credentials within those roots change. */
function identity(options: ClaudeCodeControlledProviderOptions, executable: string) {
  const directory = (path: string) => {
    const stat = statSync(path, { bigint: true });
    if (!stat.isDirectory()) throw new ControlError('stale', 'discover');
    return `${stat.dev}:${stat.ino}`;
  };
  const file = statSync(executable, { bigint: true });
  if (!file.isFile()) throw new ControlError('unavailable', 'discover');
  return [directory(options.env.HOME!), directory(options.configDir), file.dev, file.ino, file.size, file.ctimeNs].join(':');
}

/** Route and optional account facts are private. Do not put even a login identifier in a receipt. */
function readAccount(value: unknown, route: 'api-key' | 'harness-login', phase: 'discover' | 'open') {
  const record = snapshotControlData(value);
  if (!isNativeRecord(record) || record.apiProvider !== 'firstParty') throw new ControlError('denied', phase);
  const { tokenSource, apiKeySource } = record;
  const allowed = route === 'api-key'
    ? apiKeySource === 'ANTHROPIC_API_KEY' && tokenSource === 'none'
    : tokenSource === 'claude.ai' && (apiKeySource === undefined || apiKeySource === 'none');
  if (!allowed) throw new ControlError('denied', phase);
  return record;
}

export function createClaudeCodeControlSource(
  options: ClaudeCodeControlledProviderOptions, definition: AgentProviderInstanceDefinition, current: () => Execution,
): Source {
  const driverConfiguration = parseClaudeCodeConfiguration(definition.driverConfiguration);
  const route = options.credentials === 'harness-login' ? 'harness-login' : 'api-key';
  const capabilities = createClaudeCodeCapabilities({ credentials: route });
  const unsupported = { kind: 'unsupported' } as const;
  let backend: Promise<MaterializedAgentProviderInstance> | undefined;
  let ports: DiscoveryPorts | undefined;
  let runtime: (() => ClaudeCodeControlRuntime) | undefined;
  let checkIdentity: (() => void) | undefined;
  const guards: (() => void)[] = [];

  // No legacy account, environment, configuration or executable reads before host admission.
  // The shared controlled adapter supplies the read-only configuration after preparation.
  const instance: MaterializedAgentProviderInstance = {
    instanceId: definition.instanceId,
    capabilities: parseAgentCapabilities({
      ...capabilities, authentication: unsupported, environment: { ...capabilities.environment, instance: unsupported },
    }),
    accountQuota: unsupported,
    environment: unsupported,
    adapter: {
      authentication: unsupported, resumption: unsupported, branching: unsupported,
      async createSession(input) {
        if (!backend || !runtime) throw new ControlError('unavailable', 'open');
        return (await backend).adapter.createSession(input);
      },
    },
    checkReadiness(input) {
      input?.signal?.throwIfAborted();
      return createAgentProviderReadiness({
        status: 'unavailable', checkedAt: new Date().toISOString(),
        reason: claudeCodeError('claude_code_control_discovery_required', 'Use discover() with the authorized Claude Code workspace.'),
      });
    },
    async dispose() {
      const owner = await backend?.catch(() => undefined);
      return owner?.dispose();
    },
  };

  async function discover({ workingDirectory, signal: lifetime, check }: Parameters<Source['discover']>[0]) {
    function verify() {
      lifetime.throwIfAborted();
      check();
      checkIdentity?.();
    }
    verify();
    // Probe with no user layers or extensions. Capture approved files first and recheck
    // their identity at every subsequent authority check, including the last native write.
    const { approvedSources, ...driverOptions } = options;
    const checkSources = approvedSources && bindClaudeCodeSources(approvedSources, {
      workingDirectory, configDir: options.configDir, home: options.env.HOME!,
    });
    checkIdentity = checkSources;
    const driver = buildClaudeCodeProviderDriver(driverOptions, {
      workingDirectory, checkDiscovery: verify,
      bind(value) { ports = value; },
      current() {
        if (!runtime) throw new ControlError('unavailable', 'open');
        return runtime();
      },
    });
    backend = Promise.resolve(driver.materialize({ ...definition, driverConfiguration }));
    await backend;
    verify();
    if (!ports) throw new ControlError('unavailable', 'discover');
    const { sdk, queries, probe, executable, redact } = ports;
    const path = executable().commandPath;
    if (!path) throw new ControlError('unavailable', 'discover');
    const observed = identity(options, path);
    const checkPaths = () => {
      checkSources?.();
      try { if (identity(options, path) === observed) return; } catch { /* Missing or inaccessible. */ }
      throw new ControlError('stale', 'discover');
    };
    checkIdentity = checkPaths;
    const { version: executableVersion, permissionModes, launchOptions } = await probe(lifetime);
    verify();
    if (!executableVersion) throw new ControlError('unavailable', 'discover');
    const version = await awaitSignal({ operation: sdk.version(), signal: lifetime });
    verify();
    if (!version) throw new ControlError('unavailable', 'discover');
    const sdkModule = await awaitSignal({ operation: sdk.load(), signal: lifetime });
    const { startup, query } = sdkModule;
    checkIdentity = () => {
      if (startup !== sdkModule.startup || query !== sdkModule.query) throw new ControlError('stale', 'discover');
      checkPaths();
    };
    verify();
    const { sourcePolicy } = options;
    const { menu: choices, account } = await queries.read({
      purpose: 'claude_code_control_discovery', cwd: workingDirectory, signal: lifetime, control: { check: verify, sourcePolicy: emptyClaudeCodePolicy },
    }, async ({ initialization, query: reads }, settings) => {
      verify();
      if (initialization.claudeCodeVersion !== executableVersion) throw new ControlError('mismatch', 'discover');
      const account = readAccount(initialization.raw.account, route, 'discover');
      verifyClaudeCodeSources(settings, 'discover');
      const rows = Object.hasOwn(initialization.raw, 'models') ? initialization.raw.models : await reads.supportedModels();
      verify();
      return { menu: readClaudeCodeControlMenu(rows, permissionModes, sourcePolicy, launchOptions), account };
    });
    verify();
    // The prompt-free probe has its own ID. Expose a fresh, non-overridable reservation
    // for the one launch tied to this discovery, before the host commits its lease.
    const reservationId = randomUUID();
    const menu = Object.freeze({ ...choices, reservationId });
    const evidence = { version, route, executableVersion, platform: process.platform };
    const publication = JSON.stringify({ menu, evidence });
    if (redact(publication) !== publication) throw new ControlError('denied', 'discover');
    runtime = () => ({
      // Startup compares only the native choices. The UUID is checked on the wire.
      ...current(), workingDirectory, menu: choices, executableVersion, nativeSessionId: reservationId,
      ...(approvedSources && checkSources && { approvedSources, matchesLayer: checkSources.matchesLayer }),
      checkAccount(value) {
        if (!isDeepStrictEqual(readAccount(value, route, 'open'), account)) throw new ControlError('stale', 'open');
      },
      guard(fn) { guards.push(fn); },
    });
    return { menu, runtime: evidence };
  }

  return {
    instance,
    check() {
      if (!runtime || !checkIdentity) throw new ControlError('stale', 'open');
      checkIdentity();
      for (const guard of guards) guard();
    },
    async discover(input) {
      const scope = createAbortScope({
        callerSignal: input.signal, deadline: new Date(Date.now() + CLAUDE_CODE_NATIVE_READ_TIMEOUT_MS),
      });
      try { return await discover({ ...input, signal: scope.signal }); }
      finally { scope.dispose(); }
    },
  };
}
