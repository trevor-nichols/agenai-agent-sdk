// ------------------------------------------------------------------------------------------------
//                options.ts - Code and defaults an application gives the OpenCode driver - provider kit
// ------------------------------------------------------------------------------------------------

import type { AgentManagedContentCatalog } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy, ProviderLimits, ProviderStderrOption } from '@agen-ai/provider-kit';

import type { OpenCodeInstanceConfiguration } from '../options.js';
import type { OpenCodeDiagnosticSink } from './diagnostics.js';
import type { OpenCodeSessionMarker } from './materializationRuntime.js';
import type { OpenCodeProcessSpawner } from './nativeServer.js';

export interface OpenCodeProviderLimits extends ProviderLimits {
  /** Default 30,000 ms; `processStartTimeoutMs` is the same limit. */
  readonly serverStartTimeoutMs?: number;
  /** Default 30,000 ms per HTTP request to OpenCode. */
  readonly requestTimeoutMs?: number;
  /** Default 45,000 ms: OpenCode sends a heartbeat every 10 to 15 seconds. */
  readonly eventSilenceMs?: number;
  /** Spawn only: at most this many `opencode serve` processes at once (sessions, catalog probes, logins). */
  readonly maxLiveProcesses?: number;
  /** Default 300,000 ms when `start` gives no `deadlineAt`. */
  readonly loginTimeoutMs?: number;
  /** Default 1,000 ms between reads of OpenCode's OAuth attempt status. */
  readonly loginPollIntervalMs?: number;
  /** Each session's close deadline; default twice `serverStartTimeoutMs`, since close may start two servers to reach its session. */
  readonly closeTimeoutMs?: number;
  /** The instance's disposal deadline; default close's, plus for a spawned OpenCode each of its three stops' grace and kill wait. */
  readonly disposeTimeoutMs?: number;
}

/** Instance configuration fields here are defaults; each instance's `driverConfiguration` overrides them. */
export interface OpenCodeProviderOptions extends OpenCodeInstanceConfiguration {
  /** Applied once to OpenCode's text, after the instance's credentials are replaced and before bounds; without one, OpenCode's text is published as written. */
  readonly displayPolicy?: ProviderDisplayPolicy;
  /**
   * Literal secrets the application hands OpenCode where the provider cannot tell a credential from an ordinary value,
   * such as an MCP server's `environment` or a request header written as a literal: each instance, on every route,
   * replaces them like its own credentials, and readiness counts them as traced.
   */
  readonly extraSecretValues?: readonly string[];
  /**
   * Called once per OpenCode failure (discovery, `--version` probes, every server's start, exit, event stream and stop)
   * once per unknown event type, and once per event position holding a value the provider does not know, with exit facts
   * and OpenCode's log directory, never its output, event data or values; the instance's credentials are replaced.
   */
  readonly onDiagnostic?: OpenCodeDiagnosticSink;
  /** OpenCode's stderr: drained and counted (default), written to the application's stderr, or passed to a callback; credentials replaced. */
  readonly stderr?: ProviderStderrOption;
  readonly limits?: OpenCodeProviderLimits;
  /** Prompt recipes the application offers in sessions; none by default. */
  readonly managedContent?: AgentManagedContentCatalog;
  /** An optional resume check: metadata written into new OpenCode sessions, and a check that refuses a resume. */
  readonly sessionMarker?: OpenCodeSessionMarker;
  /** Advanced: custom process creation for `opencode serve`. */
  readonly spawn?: OpenCodeProcessSpawner;
  /** HTTP to `opencode serve` and the OpenCode Go usage route. */
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
}
