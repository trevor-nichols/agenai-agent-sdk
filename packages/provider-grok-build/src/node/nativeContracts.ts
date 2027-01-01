// ------------------------------------------------------------------------------------------------
//                nativeContracts.ts - Grok process and session configuration contracts
// ------------------------------------------------------------------------------------------------

import type { AcpClient } from '@agen-ai/acp-transport';
import type { CapacityLease, ProviderDiagnostic, ProviderStderrOption } from '@agen-ai/provider-kit';
import type { ProviderEnvironmentSourceLease } from '@agen-ai/provider-kit/node';
import type { GrokBuildControlRuntime } from './controls/runtime.js';
import type { GrokBuildProviderLimits } from '../options.js';
import type { createGrokBuildAcpBoundary, GrokBuildModeObservation, GrokBuildSessionState } from './acpBoundary.js';
import type { GrokBuildAcpAttestation } from './acpLifecycle.js';
import type { GrokBuildEffectiveSettings } from './effectiveSettings.js';
import type { GrokBuildAuthMode } from '../authenticationRoute.js';
import type { GrokBuildEnvironmentObservation } from './environment/observation.js';
import type { GrokBuildContextUsageState } from './mapperTypes.js';
import type { GrokBuildProcessFactory } from './nativeProcess.js';
import type { GrokBuildSessionSettings, GrokBuildSessionSettingsMemory, GrokBuildSettingsSelection, GrokBuildUnrestoredSetting } from './sessionSettings.js';
import type { GrokBuildEffortOmission } from './effortOmissions.js';
import type { GrokBuildTurnRoute } from './turnRouter.js';
import type { GrokBuildTokenUsage } from './usage.js';

type GrokBuildPrompt = ReturnType<typeof import('@agen-ai/acp-transport/client').createAcpStandardSessionOperations>['prompt'];

export interface GrokBuildMaterializedSession {
  readonly control?: GrokBuildControlRuntime;
  readonly prompt: GrokBuildPrompt;
  readonly drainOnExit: () => Promise<void>;
  readonly reportFailure: (reasonCode: string) => Promise<void>;
  readonly environment: GrokBuildEnvironmentObservation;
  readonly commands: () => ReturnType<ReturnType<typeof createGrokBuildAcpBoundary>['commands']>;
  readonly providerThreadId: string;
  readonly readBranchPosition?: ReturnType<typeof import('./sessionBranch.js').createGrokBuildBranchPositionReader>;
  readonly resumed: boolean;
  readonly attestation: GrokBuildAcpAttestation;
  readonly client: AcpClient;
  /** Settles only with a failure Grok or the environment caused, never with the provider's own stop of the session. */
  readonly failure: Promise<Error>;
  readonly assertAuthority: () => Promise<void>;
  readonly isIdle: () => boolean;
  readonly cancelActiveOperations: () => Promise<void>;
  readonly workspaceRoot: string;
  readonly contextUsage: GrokBuildContextUsageState;
  readonly tokenUsage?: GrokBuildTokenUsage;
  readonly sessionState: () => GrokBuildSessionState;
  readonly modeObservation: () => GrokBuildModeObservation;
  readonly setMode: (modeId: string, expected: GrokBuildModeObservation, signal?: AbortSignal) => Promise<GrokBuildModeObservation>;
  /** The `--permission-mode` this Grok process was started with; changing it needs a new process. */
  readonly launchPermissionMode: string | undefined;
  /** Applies a model or effort on the running session and resolves once Grok reported it. */
  readonly applySettings: (settings: GrokBuildSessionSettings, signal?: AbortSignal, onProviderExecutionStarted?: () => void,
    selection?: GrokBuildSettingsSelection) => Promise<void>;
  /** Settings Grok default could not restore since the last call, across this provider session's processes. */
  readonly takeUnrestoredSettings: () => readonly GrokBuildUnrestoredSetting[];
  /** Responses this Grok wrote with no pending request since the last call. */
  readonly takeIgnoredResponses: () => number;
  readonly bindTurnRoute: (route: GrokBuildTurnRoute) => () => void;
  readonly dispose: () => Promise<void>;
}

export interface GrokBuildNativeRuntimeInput {
  readonly control?: GrokBuildControlRuntime;
  readonly source: ProviderEnvironmentSourceLease;
  readonly revalidateSource: () => Promise<void>;
  readonly pluginDirs: readonly string[];
  readonly workingDirectory: string;
  readonly onProviderExecutionStarted?: () => void;
  readonly providerThreadId: string | null;
  readonly branchSource?: import('@agen-ai/agent-protocol').AgentSessionBranchSource;
  readonly openingTrust?: import('./nativeRequests.js').GrokBuildNativeRequestSink;
  readonly onProviderThreadCreated?: (providerThreadId: string) => void;
  readonly settings?: GrokBuildSessionSettings;
  readonly settingsMemory?: GrokBuildSessionSettingsMemory;
  readonly effortOmissions?: GrokBuildEffortOmission[];
  readonly signal?: AbortSignal;
}

export interface GrokBuildNativeRuntimeOptions {
  readonly acquireCapacity: () => CapacityLease;
  readonly binaryPath?: string;
  readonly authMode: GrokBuildAuthMode;
  readonly inheritedAuth?: boolean;
  readonly clientInfo: Readonly<{ name: string; version: string }>;
  readonly env: Readonly<Record<string, string>>;
  readonly limits?: GrokBuildProviderLimits;
  readonly stderr?: ProviderStderrOption;
  readonly processFactory?: GrokBuildProcessFactory;
  readonly onDiagnostic?: (diagnostic: ProviderDiagnostic) => void;
  readonly credentialGuard?: import('./credentials.js').GrokBuildCredentialGuard;
  /**
   * Grok reports its own models and image prompts on every connection; the instance catalogs follow them. `sequence`
   * orders the reports of all Grok processes by when the provider received them.
   */
  readonly onModels?: (
    settings: Pick<GrokBuildEffectiveSettings, 'currentModel' | 'models' | 'imageInput'>,
    observationSequence: number,
  ) => void;
}

/** Holds no stderr text: why Grok failed is in Grok's own logs, which the application can inspect. */
export interface GrokBuildProcessFailureDiagnostics {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stderrBytes: number;
  readonly harnessLogs: readonly string[];
}

export class GrokBuildNativeRuntimeError extends Error {
  constructor(
    readonly reasonCode: string,
    options?: ErrorOptions,
    /** Read once Grok exited or a bounded wait for its exit ended. */
    readonly processDiagnostics?: () => Promise<GrokBuildProcessFailureDiagnostics>,
  ) {
    super('Grok Build session runtime could not be materialized.', options);
    this.name = 'GrokBuildNativeRuntimeError';
  }
}

