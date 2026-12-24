// ------------------------------------------------------------------------------------------------
//                types.ts - OpenCode key selection and preparation contracts
// ------------------------------------------------------------------------------------------------

import type { SandboxApiKeyCredential } from '../credentials/index.js';

/** Existing callers retain the synchronous Anthropic API-key recipe. */
export interface SandboxOpenCodeInput {
  readonly credential: SandboxApiKeyCredential;
  readonly guestExecutable: '/opt/agenai/native/opencode';
  readonly task: string;
  readonly selection?: never;
  readonly preparation?: never;
  readonly signal?: never;
}

export interface SandboxOpenCodeSelection {
  /** Native provider/integration identity, including installed plugins. */
  readonly provider: string;
  /** Full native provider/model identity. */
  readonly model: string;
  /** Explicit HTTPS origins used by this native integration. */
  readonly httpsDestinations: readonly string[];
}

/** Import a provider key into a fresh database for an explicitly selected provider/model. */
export interface SandboxOpenCodeConfiguredInput {
  readonly credential: SandboxApiKeyCredential;
  readonly selection: SandboxOpenCodeSelection;
  readonly preparation: Readonly<{ bootstrapExecutable: string; preparationTimeoutMs: number }>;
  readonly guestExecutable: '/opt/agenai/native/opencode';
  readonly task: string;
  readonly signal?: AbortSignal;
}
