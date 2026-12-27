// ------------------------------------------------------------------------------------------------
//                processProbe.ts - A short-lived Codex app-server for readiness, settings and account reads
// ------------------------------------------------------------------------------------------------

import type { AgentProviderReadiness } from '@agen-ai/agent-runtime';
import { inspectCodexConfigurationProtection } from './configurationCredentials.js';
import { createProviderReadiness } from '@agen-ai/provider-kit';

import { codexAccountSummary, codexRouteSignedIn, type CodexAccountSummary } from './authentication/account.js';
import { discoverCodexBinary } from './binary.js';
import { CodexAppServerClient } from './client.js';
import type { CodexProcessFailureObserver, CodexStderrSink } from './diagnostics.js';
import type { CodexProbeLedger } from './probeLedger.js';
import { CODEX_RAW_DISPLAY, codexDiagnosticsWithoutCredentials, type CodexDisplay } from './displayText.js';
import { codexEffectiveSettings, type CodexEffectiveSettings } from './effectiveSettings.js';
import type { CodexAuthMode } from './homeLayout.js';
import { CodexWorkingDirectoryError, resolveCodexWorkingDirectory } from './permissionProfile.js';
import { readCodexPermissionProfiles } from './permissionProfileList.js';
import {
  CodexAppServerProcessTransportError,
  type CodexAppServerProcessSpawner,
  type CodexAppServerProcessTransportOptions,
} from './processTransport.js';
import { codexHandshakeEnd } from './processTransport/startDeadline.js';
import type { CodexProcessLogin } from './processTransport/contracts.js';
import { prepareCodexManagedProcessTransport } from './processTransport/managedProcess.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

/** A probe runs Codex exactly as a session would, in the instance's catalog working directory. */
export interface CodexAppServerProcessReadinessOptions extends CodexProcessLogin {
  readonly authMode: CodexAuthMode;
  readonly binaryPath?: string;
  readonly workingDirectory: string;
  readonly env: NodeJS.ProcessEnv;
  /** Bounds the handshake; each read after it gets `requestTimeoutMs`, which defaults to it. */
  readonly processStartTimeoutMs: number;
  readonly requestTimeoutMs?: number;
  readonly terminationGracePeriodMs?: number;
  readonly terminationKillWaitMs?: number;
  readonly clientInfo?: Readonly<{ name: string; version: string }>;
  readonly spawner?: CodexAppServerProcessSpawner;
  readonly stderr?: CodexStderrSink;
  readonly onFailure?: CodexProcessFailureObserver;
  readonly display?: CodexDisplay;
  readonly now?: () => Date;
  /** Receives the settings Codex resolves for the working directory from its own configuration. */
  readonly onEffectiveSettings?: (settings: CodexEffectiveSettings) => void;
  /** Receives the account Codex reports, so sign-in state follows readiness. */
  readonly onAccount?: (account: CodexAccountSummary) => void;
  /** The instance's probes, owned from spawn so dispose closes or retries any that outlived their close. */
  readonly probes?: CodexProbeLedger;
}

// ------------------------------------------------------------------------------------------------
//                Readiness Failures
// ------------------------------------------------------------------------------------------------

export function codexReadinessDiagnostics(input: CodexAppServerProcessReadinessOptions): Record<string, unknown> {
  return {
    authMode: input.authMode,
    binaryPathConfigured: Boolean(input.binaryPath),
    codexHomeConfigured: Boolean(input.env.CODEX_HOME),
    ...(input.display?.credentials?.discovery === 'declared-only' ? { maskingMode: 'declared-only' } : {}),
  };
}

export function codexProcessReadinessFailure(input: {
  readonly options: CodexAppServerProcessReadinessOptions;
  readonly status?: AgentProviderReadiness['status'];
  readonly reasonCode: string;
  readonly message: string;
  readonly diagnostics?: Record<string, unknown>;
}): AgentProviderReadiness {
  const now = input.options.now ?? (() => new Date());
  return createProviderReadiness({
    status: input.status ?? 'unavailable',
    reasonCode: input.reasonCode,
    message: input.message,
    checkedAt: now().toISOString(),
    diagnostics: {
      ...codexReadinessDiagnostics(input.options),
      ...codexDiagnosticsWithoutCredentials(input.diagnostics ?? {}, input.options.display ?? CODEX_RAW_DISPLAY),
    },
  });
}

// ------------------------------------------------------------------------------------------------
//                Probe Process
// ------------------------------------------------------------------------------------------------

export type CodexProbeProcess =
  | Readonly<{ kind: 'unavailable'; readiness: AgentProviderReadiness }>
  | Readonly<{ kind: 'ready'; workingDirectory: string; transport: CodexAppServerProcessTransportOptions }>;

/** Resolves the working directory and binary exactly as a session would; the probe's handshake must finish within the start timeout. */
export async function prepareCodexProbeProcess(options: CodexAppServerProcessReadinessOptions): Promise<CodexProbeProcess> {
  const unavailable = (readiness: AgentProviderReadiness) => ({ kind: 'unavailable', readiness }) as const;
  let workingDirectory: string;
  try {
    workingDirectory = await resolveCodexWorkingDirectory(options.workingDirectory);
  } catch (error) {
    if (!(error instanceof CodexWorkingDirectoryError)) throw error;
    return unavailable(codexProcessReadinessFailure({
      options, status: error.status, reasonCode: error.reasonCode, message: error.message, diagnostics: error.diagnostics,
    }));
  }
  let binaryPath: string;
  try {
    binaryPath = discoverCodexBinary({
      binaryPath: options.binaryPath, env: options.env, workingDirectory,
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
    });
  } catch (error) {
    if (!(error instanceof CodexAppServerProcessTransportError)) throw error;
    return unavailable(codexProcessReadinessFailure({
      options,
      ...(error.reasonCode === 'codex_binary_missing' ? { status: 'missing_executable' as const } : {}),
      reasonCode: error.reasonCode, message: error.message, diagnostics: error.diagnostics,
    }));
  }
  return {
    kind: 'ready',
    workingDirectory,
    transport: {
      authMode: options.authMode,
      apiKey: options.apiKey,
      verifyAuthority: options.verifyAuthority,
      verifiedHome: options.verifiedHome,
      binaryPath,
      workingDirectory,
      env: options.env,
      purpose: 'probe',
      learningTimeoutMs: options.requestTimeoutMs ?? options.processStartTimeoutMs,
      startDeadline: { timeoutMs: options.processStartTimeoutMs, endsWith: codexHandshakeEnd(options.authMode) },
      ...(options.terminationGracePeriodMs === undefined ? {} : { terminationGracePeriodMs: options.terminationGracePeriodMs }),
      ...(options.terminationKillWaitMs === undefined ? {} : { terminationKillWaitMs: options.terminationKillWaitMs }),
      ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
      ...(options.onFailure === undefined ? {} : { onFailure: options.onFailure }),
      ...(options.spawner === undefined ? {} : { spawner: options.spawner }),
    },
  };
}

/** The instance owns the probe from spawn, so a probe that outlives its close is still closed by dispose. */
export async function createCodexProbeClient(
  options: CodexAppServerProcessReadinessOptions,
  transport: CodexAppServerProcessTransportOptions,
  signal?: AbortSignal,
): Promise<CodexAppServerClient> {
  options.probes?.assertOpen();
  const spawn = await prepareCodexManagedProcessTransport(transport, options.display, signal);
  options.probes?.assertOpen();
  const client = new CodexAppServerClient({
    transport: spawn(),
    ...(options.clientInfo === undefined ? {} : { clientName: options.clientInfo.name, clientVersion: options.clientInfo.version }),
    ...(options.display === undefined ? {} : { display: options.display }),
  });
  options.probes?.own(client);
  return client;
}

/** One read after the probe's handshake, under the probe's request timeout. */
export type CodexProbeWork = <T>(work: (signal: AbortSignal) => Promise<T>) => Promise<T>;

export function codexProbeWork(options: CodexAppServerProcessReadinessOptions, client: CodexAppServerClient, signal?: AbortSignal): CodexProbeWork {
  return (work) => client.withinRequestTimeout(options.requestTimeoutMs ?? options.processStartTimeoutMs, signal, work);
}

/** A close that fails leaves the probe to the instance, whose dispose closes it again. */
export async function releaseCodexProbe(options: CodexAppServerProcessReadinessOptions, client: CodexAppServerClient): Promise<void> {
  const closed = options.probes ? options.probes.release(client) : client.close();
  if (options.verifyAuthority) await closed;
  else await closed.catch(() => undefined);
}

export async function withProbeClient<T>(
  options: CodexAppServerProcessReadinessOptions & Readonly<{ signal: AbortSignal }>,
  read: (client: CodexAppServerClient, work: CodexProbeWork, workingDirectory: string) => Promise<T>,
): Promise<T> {
  options.signal.throwIfAborted();
  const prepared = await prepareCodexProbeProcess(options);
  if (prepared.kind === 'unavailable') {
    throw new Error(prepared.readiness.reason?.code ?? `codex_readiness_${prepared.readiness.status}`);
  }
  const client = await createCodexProbeClient(options, prepared.transport, options.signal);
  try {
    await client.initialize(options.signal);
    return await read(client, codexProbeWork(options, client, options.signal), prepared.workingDirectory);
  } finally {
    await releaseCodexProbe(options, client);
  }
}

// ------------------------------------------------------------------------------------------------
//                Settings And Account Probes
// ------------------------------------------------------------------------------------------------

/**
 * Reads only what the configuration catalog needs (`model/list`, `config/read` and
 * `permissionProfile/list`), without the account probe readiness performs. It honors the caller's
 * signal as well as the start and request timeouts.
 */
export async function readCodexAppServerSettings(
  options: CodexAppServerProcessReadinessOptions & Readonly<{ signal: AbortSignal }>,
): Promise<CodexEffectiveSettings> {
  return withProbeClient(options, async (client, work, workingDirectory) => {
    const models = await work((signal) => client.listModels({ limit: 100, includeHidden: false, signal }));
    const config = await work((signal) => client.readOwnConfig({ cwd: workingDirectory, signal }));
    inspectCodexConfigurationProtection(client, config, options.onFailure);
    const profiles = await work((signal) => readCodexPermissionProfiles(client, workingDirectory, signal));
    return codexEffectiveSettings(config, models, profiles, options.display);
  });
}

/** Codex's own `config/read` for the working directory; reading it is what adds the credentials it names to the set. */
export async function readCodexConfiguration(
  options: CodexAppServerProcessReadinessOptions & Readonly<{ signal: AbortSignal }>,
): Promise<void> {
  await withProbeClient(options, async (client, work, workingDirectory) => {
    const config = await work((signal) => client.readOwnConfig({ cwd: workingDirectory, signal }));
    inspectCodexConfigurationProtection(client, config, options.onFailure);
  });
}

/** Codex's own `account/read`, in a process of its own so it never waits on a login in progress. */
export async function readCodexAccount(
  options: CodexAppServerProcessReadinessOptions & Readonly<{ signal: AbortSignal }>,
): Promise<CodexAccountSummary> {
  const { client, account } = await withProbeClient(options, async (probe, work) => ({
    client: probe,
    account: codexAccountSummary(await work((signal) => probe.readAccount({ refreshToken: false, signal }))),
  }));
  // Shutdown drains native notifications. A signed-in reply can become stale during that drain.
  if (options.verifyAuthority && codexRouteSignedIn(options.authMode, account)) {
    options.verifyAuthority();
    client.assertVerifiedAuthentication(options.authMode);
  }
  return account;
}
