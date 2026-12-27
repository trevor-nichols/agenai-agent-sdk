import type { CodexCallWaiters } from '../client/joinedCall.js';
// ------------------------------------------------------------------------------------------------
//                contracts.ts - What the managed Codex adapter is composed from
// ------------------------------------------------------------------------------------------------

import type { AgentInstanceId, AgentManagedContentCatalog, AgentSessionConfiguration } from '@agen-ai/agent-protocol';
import type {
  AgentProviderAdapter,
  AgentProviderReadiness,
  AgentProviderSessionContext,
  MaybePromise,
} from '@agen-ai/agent-runtime';

import type { ProviderIdentity } from '@agen-ai/provider-kit';
import type { ProviderEnvironmentSource } from '@agen-ai/provider-kit/node';
import type { CodexAuthenticationHomes, CodexSessionHomeBinding } from '../authentication/homes.js';
import type { CreateCodexLoginFlowInput } from '../authentication/loginFlow.js';
import type { CodexProcessFailureObserver } from '../diagnostics.js';
import type { CodexDisplay } from '../displayText.js';
import type { CodexEffectiveSettings } from '../effectiveSettings.js';
import type { CodexEnvironmentRuntime } from '../environment/runtime.js';
import type { CodexAppServerTransport } from '../transport.js';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexVerificationRegistration } from '../verification/discovery.js';

export interface CodexProviderAdapterOptions {
  readonly identity: ProviderIdentity;
  readonly environment: CodexEnvironmentRuntime;
  /** A source for one session in a session home: it follows that home's account, not the instance home's. */
  readonly sessionEnvironmentSource: (home: CodexSessionHomeBinding) => ProviderEnvironmentSource;
  readonly authMode: CodexAuthMode;
  readonly clientInfo: Readonly<{ name: string; version: string }>;
  readonly transportFactory: (
    input: CodexTransportFactoryInput,
  ) => Promise<CodexAppServerTransport>;
  readonly readinessCheck: (signal?: AbortSignal) => MaybePromise<AgentProviderReadiness>;
  /** Consume one host approval for a new logical session. Replacements use its retained verification. */
  readonly claimVerification?: CodexVerificationRegistration['claim'];
  /** The instance's Codex homes: opening, login and sign-out each act on the home they use. */
  readonly homes: CodexAuthenticationHomes;
  /** The logged-in route's login flow; absent for API-key instances, whose authentication is unsupported. */
  readonly login?: Omit<CreateCodexLoginFlowInput, 'createLoginClient' | 'closeClient' | 'now' | 'homes'>;
  readonly now?: () => Date;
  /** Bounds a request Codex must answer before a turn's end or a session's close; the process start bound by default. */
  readonly requestTimeoutMs?: number;
  readonly disposalWaiters?: CodexCallWaiters;
  readonly captureAccountQuotaNotification?: () => (params: unknown) => void;
  /** The installed Codex's settings and models; absent, every field offers only Codex default and the session's choices. */
  readonly effectiveSettings?: () => CodexEffectiveSettings | undefined;
  readonly display: CodexDisplay;
  readonly managedContent?: AgentManagedContentCatalog;
  /** `onDiagnostic` for what a session's close reports when no Codex process reached the thread. */
  readonly onFailure?: CodexProcessFailureObserver;
}

export interface ManagedCodexProviderAdapter {
  readonly adapter: AgentProviderAdapter;
  /** Joins every session close under way, those that begin meanwhile included, before it ends anything. */
  readonly dispose: () => Promise<void>;
  /**
   * Ends admission to registered closes, once every close registered until now has ended and its processes stopped, and
   * nothing is owed: a stop that failed keeps admission open. Resolves to whether admission ended.
   */
  readonly seal: () => Promise<boolean>;
}

export interface CodexTransportFactoryInput {
  readonly operation?: "session" | "provider_auth" | "account_quota" | "environment";
  readonly workingDirectory?: string;
  readonly signal?: AbortSignal;
  readonly sessionId?: AgentProviderSessionContext['sessionId'];
  readonly attemptId?: string;
  readonly instanceId: AgentInstanceId;
  readonly configuration?: AgentSessionConfiguration;
}
