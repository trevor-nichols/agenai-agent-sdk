// ------------------------------------------------------------------------------------------------
//                types.ts - Claude Code authentication contracts and the safe status projection
// ------------------------------------------------------------------------------------------------

import type { AgentError } from '@agen-ai/agent-protocol';
import type {
  AgentInstanceAuthenticationStatePort,
  AgentProviderAuthentication,
} from '@agen-ai/agent-runtime';

import type { ClaudeCodeDiagnostic } from '../diagnostics.js';
import type { ClaudeCodeProcessRegistry } from '../session/processRegistry.js';
import type { ClaudeCodeCredentialGuard } from '../credentials.js';
import { claudeCodePublishedValue } from '../credentials.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';

/** The safe projection of `claude auth status --json`: no email, organization, ids, paths or tokens. */
export interface ClaudeCodeAuthStatus {
  readonly state: 'authenticated' | 'unauthenticated' | 'unknown';
  readonly method?: 'api_key' | 'harness_login' | 'cloud_provider' | 'external_command';
  /** Claude's raw `authMethod`, such as `claude.ai`, `api_key`, `oauth_token` or `none`. */
  readonly authMethod?: string;
  /** Claude's raw `apiKeySource`, such as `ANTHROPIC_API_KEY`, `apiKeyHelper` or `/login managed key`. */
  readonly apiKeySource?: string;
  /** `Claude Pro`, `Claude Max`, `Claude for Teams` or `Claude for Enterprise`. */
  readonly planLabel?: ClaudeCodeFitted;
  /** Why the state is not authenticated, such as `claude_code_login_required`. */
  readonly reasonCode?: string;
}

export interface ClaudeCodeAuthenticationInput {
  /** The instance's signal, which its disposal's owner aborts: every status read, sign-in and sign-out ends with it. */
  readonly instance: AbortSignal;
  /** The absolute `claude` binary for CLI commands, or undefined when none was found. */
  readonly commandPath: () => string | undefined;
  /** The harness environment (`environment.ts` `harness`) that sessions, status, login and logout share. */
  readonly env: Readonly<Record<string, string>>;
  /** CLAUDE_CONFIG_DIR when the caller set one. */
  readonly configDir?: string;
  readonly cwd: string;
  readonly onDiagnostic?: (diagnostic: ClaudeCodeDiagnostic) => void;
  readonly guard?: ClaudeCodeCredentialGuard;
  /** Before each `claude auth` command starts: the provider's read of the configuration it loads (learning.ts). */
  readonly beforeStart?: (signal?: AbortSignal) => Promise<void>;
  /** The instance's registry: every `claude auth` command's group, until it is confirmed ended. */
  readonly processes?: ClaudeCodeProcessRegistry;
  readonly owe?: (operation: string, receipt: Promise<unknown>) => unknown;
  readonly harnessLogs: readonly string[];
  readonly now?: () => Date;
  /** Undefined on probe failure. Only a successful help read can report an empty list of known flags. */
  readonly loginMethods: (signal: AbortSignal) => Promise<readonly string[] | undefined>;
  readonly statusTimeoutMs?: number;
  readonly logoutTimeoutMs?: number;
  readonly loginPollMs?: number;
  readonly loginTimeoutMs?: number;
  readonly disposalWrites?: import('../session/callerWait.js').ClaudeCodeWriteOwner;
  /** Refresh account-dependent reads even when a changed account fails the selected method check. */
  readonly onChanged: () => void;
}

export interface ClaudeCodeAuthenticationOwner {
  readonly authentication: Extract<AgentProviderAuthentication, { kind: 'supported' }>;
  readonly authenticationState: AgentInstanceAuthenticationStatePort;
  readonly readStatus: (signal?: AbortSignal) => Promise<ClaudeCodeAuthStatus>;
  readonly loginFlows: readonly ['terminal'];
  /** Waits for its work, which the instance's abort (`instance`) stops. */
  readonly dispose: () => Promise<void>;
}

/** A status read with the internal comparison key over raw native values; the key is never published. */
export interface ClaudeCodeAccountObservation {
  readonly status: ClaudeCodeAuthStatus;
  readonly fingerprint?: string;
  /** First-party account route attested by native status before masking. */
  readonly loginRoute?: 'claudeai' | 'console';
}

/** An error with a provider-written message, published from here on. */
export function claudeCodeAuthenticationError(code: string, message: string): AgentError {
  return claudeCodePublishedValue<AgentError>({ category: 'authentication', code, message: claudeCodeProviderFitted(message), recovery: { kind: 'retry' } });
}
