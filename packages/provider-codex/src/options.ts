// ------------------------------------------------------------------------------------------------
//                options.ts - Codex per-instance configuration and session hook inputs (types only)
// ------------------------------------------------------------------------------------------------

import type { AgentSessionId } from '@agen-ai/agent-protocol';
import type { ProviderLimits } from '@agen-ai/provider-kit';

/**
 * How Codex signs in. `harness-login` (the default) uses whatever login Codex's home holds, such as
 * the user's ChatGPT account. `{ apiKey }` logs Codex in with the key in memory only, so the user's
 * stored login is never replaced.
 */
export type CodexCredentials = Readonly<{ apiKey: string }> | 'harness-login';

/** `AgentProviderInstanceDefinition.driverConfiguration`: JSON only, strict, every field optional. */
export interface CodexInstanceConfiguration {
  /** Absolute path to the Codex executable; else the first executable `codex` on the child `PATH`. */
  readonly binaryPath?: string;
  /** Absolute path that becomes `CODEX_HOME`; else Codex's own default home. */
  readonly homePath?: string;
  readonly credentials?: CodexCredentials;
  /** Replaces the inherited environment when given; it is never merged with `process.env`. */
  readonly env?: Readonly<Record<string, string>>;
  /** Directory whose Codex configuration layers the instance catalog reads; default the user's home. */
  readonly catalogWorkingDirectory?: string;
}

export interface CodexSessionInput {
  readonly sessionId: AgentSessionId;
  readonly workingDirectory: string;
  readonly signal: AbortSignal;
}

export interface CodexSessionHome {
  readonly path: string;
  readonly release: () => Promise<void>;
}

export interface CodexProviderLimits extends ProviderLimits {
  /** Default 10,000. */
  readonly processStartTimeoutMs?: number;
  /** Default 5,000. */
  readonly terminationGracePeriodMs?: number;
  /** Default 2,000. */
  readonly terminationKillWaitMs?: number;
  /** Default 300,000; used when a login start gives no `deadlineAt`. */
  readonly loginTimeoutMs?: number;
  /** Default 10,000; one background run of passphrase attempts on an encrypted key the provider protects. */
  readonly keyDecryptionTimeoutMs?: number;
}
