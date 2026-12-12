// ------------------------------------------------------------------------------------------------
//                options.ts - Public options of the Claude Code provider driver and their validation
// ------------------------------------------------------------------------------------------------

import { isAbsolute } from 'node:path';

import type { ProviderDisplayPolicy, ProviderLimits, ProviderStderrOption } from '@agen-ai/provider-kit';

import type { ClaudeCodeDiagnostic } from './diagnostics.js';
import type { ClaudeCodeCredentials } from './environment.js';
import type { ClaudeAgentSdkModule, ClaudeCodeExecutionLimits, ClaudeCodeMcpServerConfig, ClaudeCodeProcessHost } from './publicTypes.js';

export interface ClaudeCodeProviderOptions {
  /** Absolute path, or 'bundled'; default: `claude` on the PATH, else the SDK's bundled binary. */
  readonly pathToClaudeCodeExecutable?: string;
  /** Default 'harness-login': Claude uses its own login, cloud variables or apiKeyHelper. */
  readonly credentials?: ClaudeCodeCredentials;
  /** Absolute; Claude's documented CLAUDE_CONFIG_DIR for sessions, status, login and logout alike. */
  readonly configDir?: string;
  /** Replaces the inherited environment; the API key and configDir are added on top. */
  readonly env?: Readonly<Record<string, string>>;
  /** Additive, caller-supplied MCP servers. */
  readonly mcpServers?: Readonly<Record<string, ClaudeCodeMcpServerConfig>>;
  /**
   * Values the application declares secret, such as literal MCP `env` or header values the provider cannot
   * classify itself. They are replaced like the provider's own credentials in every output and diagnostic.
   */
  readonly extraSecretValues?: readonly string[];
  /** Native SDK limits, passed only when the caller sets them. */
  readonly executionLimits?: ClaudeCodeExecutionLimits;
  /** CLAUDE_AGENT_SDK_CLIENT_APP, identifying the application to Anthropic. */
  readonly clientApp?: string;
  /** Default import('@anthropic-ai/claude-agent-sdk'); ./testing passes the scripted SDK. */
  readonly sdk?: () => Promise<ClaudeAgentSdkModule>;
  /** Default the operating system: how a session starts Claude Code and ends its process group; tests pass their own. */
  readonly processHost?: ClaudeCodeProcessHost;
  readonly displayPolicy?: ProviderDisplayPolicy;
  /** Content-free diagnostics; an additive-field diagnostic (`claude_code_additive_field`) names the field's path in `fieldPath`. */
  readonly onDiagnostic?: (diagnostic: ClaudeCodeDiagnostic) => void;
  /** Default 'ignore': bytes are counted, nothing is kept. */
  readonly stderr?: ProviderStderrOption;
  /**
   * `outputCapacity` (default 20,000) is how many outputs a turn holds unread, and `idleCapacity` (default 512)
   * how many frames are held between turns, before the provider stops reading Claude Code's stream until the
   * application reads; nothing is ever dropped. `credentialReadMs` (default 3,000) is how long starting Claude Code,
   * or writing a turn's prompt, waits for the provider's read of Claude Code's configuration; past it, the step goes on
   * with the credentials known so far and a content-free warning. `contextUsageReadMs` (default 5,000) is how long a turn's end
   * waits for Claude Code's context usage; past it, the turn completes without that sample and a content-free diagnostic.
   * `probeTimeoutMs` (default 10,000) is how long each of Claude Code's short commands (`--version`, `--help`,
   * `auth help login`, `auth status`) may run; past it, that command counts as failed, with its content-free diagnostic.
   * `disposeTimeoutMs` (default the interrupt grace, Claude Code's whole end of 7 s and a second) is how long `dispose` may take
   * before it returns, owing what goes on past it.
   * Every timer limit (these four, `interruptGraceMs` and `loginTimeoutMs`) is a whole number of milliseconds up to
   * 2,147,483,647, Node's largest delay.
   */
  readonly limits?: ProviderLimits & Readonly<{ interruptGraceMs?: number; loginTimeoutMs?: number; outputCapacity?: number; idleCapacity?: number;
    credentialReadMs?: number; contextUsageReadMs?: number; probeTimeoutMs?: number; disposeTimeoutMs?: number }>;
  readonly now?: () => Date;
}

export type { ClaudeAgentSdkModule, ClaudeCodeExecutionLimits, ClaudeCodeMcpServerConfig } from './publicTypes.js';

const TIMER_MAX_MS = 2_147_483_647;

export function validateClaudeCodeProviderOptions(options: ClaudeCodeProviderOptions): void {
  const executable = options.pathToClaudeCodeExecutable;
  if (executable !== undefined && executable !== 'bundled' && !isAbsolute(executable)) {
    throw new TypeError('pathToClaudeCodeExecutable must be an absolute path or "bundled".');
  }
  if (options.configDir !== undefined && !isAbsolute(options.configDir)) throw new TypeError('configDir must be an absolute path.');
  const credentials = options.credentials;
  if (credentials !== undefined && credentials !== 'harness-login'
    && (typeof credentials !== 'object' || typeof credentials.apiKey !== 'string' || credentials.apiKey.length === 0)) {
    throw new TypeError('credentials must be { apiKey } or "harness-login".');
  }
  if (options.extraSecretValues !== undefined && (!Array.isArray(options.extraSecretValues)
    || options.extraSecretValues.some((value) => typeof value !== 'string'))) {
    throw new TypeError('extraSecretValues must be a list of strings.');
  }
  for (const key of ['outputCapacity', 'idleCapacity'] as const) {
    const value = options.limits?.[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new TypeError(`limits.${key} must be a positive integer.`);
  }
  // A timer beyond Node's maximum delay fires at once.
  for (const key of ['credentialReadMs', 'contextUsageReadMs', 'probeTimeoutMs', 'interruptGraceMs', 'loginTimeoutMs', 'disposeTimeoutMs'] as const) {
    const value = options.limits?.[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1 || value > TIMER_MAX_MS)) {
      throw new TypeError(`limits.${key} must be a positive integer of at most ${TIMER_MAX_MS} ms.`);
    }
  }
  for (const value of Object.values(options.env ?? {})) {
    if (typeof value !== 'string') throw new TypeError('env values must be strings.');
  }
}
