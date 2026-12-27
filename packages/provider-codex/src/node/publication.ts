// ------------------------------------------------------------------------------------------------
//                publication.ts - The credential boundary for the Codex instance
// ------------------------------------------------------------------------------------------------

import { parseAgentConfigurationCatalog, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import type { MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { createCodexCredentialBoundary } from './credentialBoundary.js';
import type { CodexCredentialSet } from './credentials.js';
import { createCodexCredentialStderr } from './credentialStderr.js';
import type { CodexStderrSink } from './diagnostics.js';
import type { CodexProviderOptions } from './options.js';

/**
 * The one boundary everything an instance returns leaves through: every port and its results, streams and
 * thrown errors, the values the instance hands the application's callbacks, and Codex's stderr.
 */
export interface CodexInstanceBoundary {
  readonly catalog: (value: AgentConfigurationCatalog) => AgentConfigurationCatalog;
  readonly instance: (instance: MaterializedAgentProviderInstance) => MaterializedAgentProviderInstance;
  /** Measure the outgoing JSON with the instance's actual credential replacements. */
  readonly bytes: (value: object) => number;
  /** Every callback in the driver's options receives published values, except the launcher, which must pass Codex its environment. */
  readonly options: (options: CodexProviderOptions) => CodexProviderOptions;
  readonly stderr: (sink: CodexStderrSink | undefined) => CodexStderrSink | undefined;
}

export function createCodexInstanceBoundary(credentials: CodexCredentialSet, onDiagnostic?: CodexProviderOptions['onDiagnostic']): CodexInstanceBoundary {
  const boundary = createCodexCredentialBoundary(credentials, onDiagnostic);
  return Object.freeze({
    catalog: (value: AgentConfigurationCatalog) => parseAgentConfigurationCatalog(boundary.outbound(value)),
    instance: (instance: MaterializedAgentProviderInstance) => boundary.outbound(instance),
    bytes: (value: object) => Buffer.byteLength(JSON.stringify(boundary.outbound(value))),
    options: ({ spawn, displayPolicy, ...callbacks }: CodexProviderOptions) => ({
      ...boundary.inbound(callbacks),
      ...(displayPolicy === undefined ? {} : { displayPolicy }),
      ...(spawn === undefined ? {} : { spawn }),
    }),
    stderr: (sink: CodexStderrSink | undefined) => createCodexCredentialStderr(sink, credentials),
  });
}

