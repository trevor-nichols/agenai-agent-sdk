// ------------------------------------------------------------------------------------------------
//                connection.ts - A sessionless Grok connection for discovery and settings reads
// ------------------------------------------------------------------------------------------------

import { realpath } from 'node:fs/promises';

import { AcpClientError, type AcpClient } from '@agen-ai/acp-transport';

import { createCleanupScope } from '@agen-ai/provider-kit';
import { ProviderStartupCleanupError } from '@agen-ai/provider-kit';
import { createGrokBuildAcpExtensionRegistry } from './acpExtensions.js';
import { initializeGrokBuildAcpConnection, type GrokBuildAcpAttestation } from './acpLifecycle.js';
import { GROK_BUILD_ACP_LIMITS } from './constants.js';
import { createGrokBuildProcessReporter } from './diagnostics.js';
import { grokBuildLogPaths } from './environmentVariables.js';
import { createGrokBuildAcpClient } from './unknownMessages.js';
import { createGrokBuildLaunch } from './launch.js';
import type { GrokBuildNativeRuntimeOptions } from './nativeContracts.js';

export interface GrokBuildConnection {
  readonly client: AcpClient;
  readonly attestation: GrokBuildAcpAttestation;
  readonly workspaceRoot: string;
  readonly assertAuthority: () => Promise<void>;
  readonly dispose: () => Promise<void>;
  readonly reportFailure: (reasonCode: string) => Promise<void>;
}

/** Initializes without creating or loading a session, so no session state or session hooks run. */
export async function openGrokBuildConnection(
  options: GrokBuildNativeRuntimeOptions,
  cwd: string,
  signal: AbortSignal,
  authenticate: boolean | 'if_available' = false,
): Promise<GrokBuildConnection> {
  const cleanup = createCleanupScope();
  let closing = false;
  const process = createGrokBuildProcessReporter({ ...options, harnessLogs: grokBuildLogPaths(options.env) });
  let startedProcess = false;
  const reportFailure = (code: string) => {
    if (startedProcess && !closing && (!signal.aborted || signal.reason?.name === 'TimeoutError')) void process.failure(code);
  };
  const dispose = async () => { closing = true; await cleanup.dispose(); };
  try {
    signal.throwIfAborted();
    const workspaceRoot = await realpath(cwd);
    const launch = createGrokBuildLaunch(options, undefined, workspaceRoot);
    signal.throwIfAborted();
    const capacity = options.acquireCapacity();
    let child;
    try {
      child = process.start(launch, options.processFactory);
      startedProcess = true;
    } catch (error) {
      capacity.release();
      await process.failure('grok_build_process_spawn_failed');
      throw error;
    }
    void child.exited.then(
      ({ code }) => reportFailure(code === 0 ? 'grok_build_process_exited' : 'grok_build_process_failed'),
      () => reportFailure('grok_build_process_exited'),
    );
    cleanup.defer(async () => {
      await process.terminate();
      capacity.release();
    });
    const client = createGrokBuildAcpClient(options, {
      stdout: child.stdout,
      stdin: child.stdin,
      schemaProfile: 'v0.11.4',
      schemaChannel: 'unstable',
      unmatchedResponses: 'ignore',
      limits: GROK_BUILD_ACP_LIMITS,
      outboundRequestIdPrefix: 'agenai-grok-read-',
      extensions: createGrokBuildAcpExtensionRegistry(),
      onFatalError: () => reportFailure('grok_build_acp_protocol_failed'),
      notificationHandlers: Object.fromEntries(
        ['session/update', '_x.ai/session/update', '_x.ai/session_notification', '_x.ai/session/prompt_complete', '_x.ai/models/update']
          .map((method) => [method, () => undefined]),
      ),
    });
    void client.closed.then(({ kind }) => {
      if (kind !== 'disposed') reportFailure('grok_build_acp_transport_failed');
    });
    cleanup.defer(() => client.dispose());
    const attestation = await initializeGrokBuildAcpConnection({
      client,
      clientInfo: options.clientInfo,
      authMode: options.authMode,
      authenticate,
      signal,
      requestTimeoutMs: options.limits?.requestTimeoutMs,
    });
    return Object.freeze({
      client,
      attestation,
      workspaceRoot,
      reportFailure: process.failure,
      async assertAuthority() { child.assertAlive(); },
      dispose,
    });
  } catch (error) {
    const transportClosed = error instanceof AcpClientError
      && (error.reasonCode === 'acp_peer_closed' || error.reasonCode === 'acp_client_closed');
    reportFailure(signal.reason?.name === 'TimeoutError' ? 'grok_build_discovery_timeout'
      : transportClosed ? 'grok_build_acp_transport_failed' : 'grok_build_discovery_failed');
    try {
      await dispose();
    } catch (cleanupError) {
      throw new ProviderStartupCleanupError([error, cleanupError], dispose);
    }
    throw error;
  }
}
