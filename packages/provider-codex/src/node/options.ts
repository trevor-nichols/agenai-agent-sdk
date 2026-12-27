// ------------------------------------------------------------------------------------------------
//                options.ts - Codex driver options: defaults and code-level hooks (types only)
// ------------------------------------------------------------------------------------------------

import type { AgentCollaborationId, AgentManagedContentCatalog } from '@agen-ai/agent-protocol';
import type { ProviderDiagnostic, ProviderDisplayPolicy, ProviderStderrOption } from '@agen-ai/provider-kit';

import type { CodexInstanceConfiguration, CodexProviderLimits, CodexSessionHome, CodexSessionInput } from '../options.js';
import type { CodexAppServerProcessSpawner } from './processTransport.js';

export type { CodexAppServerProcess, CodexAppServerProcessSpawner, CodexAppServerProcessSpawnOptions } from './processTransport.js';

export interface CodexProviderDiagnostic extends ProviderDiagnostic {
  /** Native wire path of an ignored field, with one segment per member or array index. */
  readonly fieldPath?: readonly string[];
  /** For `codex_app_server_held_stderr_truncated`: the held stderr bytes past the budget, never published. */
  readonly droppedBytes?: number;
  /** For `codex_call_*_after_wait` and `codex_call_unanswered_at_exit`: the sent call's native method. */
  readonly operation?: string;
  readonly collaborationId?: AgentCollaborationId;
  readonly field?: 'title' | 'objective' | 'progress' | 'outcome.error.message';
}

/** Driver-wide defaults (instance configuration wins field by field; `env` is replaced, never merged) and hooks. */
export interface CodexProviderOptions extends CodexInstanceConfiguration {
  /** 'declared-only' masks supplied inputs without searching local credential stores. Codex still reads its own files. */
  readonly credentialDiscovery?: 'ambient' | 'declared-only';
  /** For an explicit API key, 'stdio-only' omits the key from the environment and retains native ephemeral login. */
  readonly apiKeyDelivery?: 'environment-and-stdio' | 'stdio-only';
  /** Replace native completion evidence with a turn selection report. Required for verified instances. */
  readonly turnSelectionEvidence?: boolean;
  /** Decides what Codex text may be shown; default, text as Codex wrote it (bounded to protocol limits). */
  readonly displayPolicy?: ProviderDisplayPolicy;
  /** Literal secrets the application supplies to Codex outside a native credential field, such as MCP env values. */
  readonly extraSecretValues?: readonly string[];
  /** Process and publication notices without native output text. */
  readonly onDiagnostic?: (diagnostic: CodexProviderDiagnostic) => void;
  /** Codex's stderr: drained and counted (`ignore`, the default), written to this process's stderr, or passed raw. */
  readonly stderr?: ProviderStderrOption;
  readonly limits?: CodexProviderLimits;
  /** `initialize` client identity; default `{ name: 'agen_ai_provider_codex', version: <package version> }`. */
  readonly clientInfo?: Readonly<{ name: string; version: string }>;
  /** The application's prompt recipes; absent, managed content is unsupported. */
  readonly managedContent?: AgentManagedContentCatalog;
  /** Skill directories Codex adds through its own `skills/extraRoots/set`; off by default. */
  readonly additionalSkillRoots?: (input: CodexSessionInput) => Promise<readonly string[]>;
  /** A per-session `CODEX_HOME`, released when the session's process closes. */
  readonly sessionHome?: (input: CodexSessionInput) => Promise<CodexSessionHome>;
  /** An opaque revision read synchronously; a change invalidates environment snapshots. Without it only a login or sign-out does. */
  readonly environmentAuthority?: () => string | null;
  /** Advanced: custom process creation; receives Node's `spawn` arguments plus the process's purpose. */
  readonly spawn?: CodexAppServerProcessSpawner;
  readonly now?: () => Date;
}
