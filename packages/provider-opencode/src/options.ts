// ------------------------------------------------------------------------------------------------
//                options.ts - OpenCode instance configuration (JSON, per instance) - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * How OpenCode authenticates. `{ providerEnv }` hands OpenCode the variables it documents for its providers
 * (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, ...). `'harness-login'` (the default) adds
 * nothing: OpenCode uses the accounts saved with `opencode auth login` or `/connect` and any provider
 * variable already in its environment.
 */
export type OpenCodeCredentials =
  | Readonly<{ providerEnv: Readonly<Record<string, string>> }>
  | 'harness-login';

/** Spawn one `opencode serve` per session (default), or attach to a server the application runs. */
export type OpenCodeServerMode =
  | Readonly<{ kind: 'spawn' }>
  | Readonly<{ kind: 'attach'; url: string; password?: string; stateDirectory?: string }>;

/** `driverConfiguration`: JSON only, strict, every field optional. */
export interface OpenCodeInstanceConfiguration {
  /** Spawn only: an absolute path; otherwise the first executable `opencode` on the child's `PATH`. */
  readonly binaryPath?: string;
  /** Spawn only: becomes `HOME`, and inherited `XDG_*` directories are dropped so OpenCode derives them. */
  readonly homePath?: string;
  /** Spawn only. */
  readonly credentials?: OpenCodeCredentials;
  /** Spawn only: replaces the inherited environment. */
  readonly env?: Readonly<Record<string, string>>;
  readonly server?: OpenCodeServerMode;
  /** The directory OpenCode reads the instance catalog and logins for; default the user's home directory. */
  readonly catalogWorkingDirectory?: string;
}
