// ------------------------------------------------------------------------------------------------
//                transportFactory.ts - One Codex app-server process per session, login, quota or environment read
// ------------------------------------------------------------------------------------------------

import { callCodexApplication } from './applicationCallbacks.js';
import type { CodexSessionHome, CodexSessionInput } from '../options.js';
import type { CodexTransportFactoryInput } from './adapter/contracts.js';
import { discoverCodexBinary } from './binary.js';
import type { CodexConfigurationScope } from './configurationCredentials.js';
import type { CodexProcessFailureObserver, CodexStderrSink } from './diagnostics.js';
import type { CodexAuthMode } from './homeLayout.js';
import type { CodexDisplay } from './displayText.js';
import { resolveCodexWorkingDirectory } from './permissionProfile.js';
import {
  type CodexAppServerProcessSpawner,
  type CodexAppServerPurpose,
} from './processTransport.js';
import { codexHandshakeEnd } from './processTransport/startDeadline.js';
import type { CodexProcessLogin } from './processTransport/contracts.js';
import { prepareCodexManagedProcessTransport } from './processTransport/managedProcess.js';
import type { CodexAppServerTransport } from './transport.js';

/** How long a Codex process has to finish its handshake when the driver's `limits.processStartTimeoutMs` is unset. */
export const DEFAULT_CODEX_PROCESS_START_TIMEOUT_MS = 10_000;

export interface CreateCodexTransportFactoryInput extends CodexProcessLogin {
  readonly authMode: CodexAuthMode;
  readonly turnSelectionEvidence?: boolean;
  readonly binaryPath?: string;
  readonly env: NodeJS.ProcessEnv;
  /** Where processes that serve no session run: logins, quota reads. */
  readonly catalogWorkingDirectory: string;
  readonly spawner?: CodexAppServerProcessSpawner;
  readonly stderr?: CodexStderrSink;
  readonly display: CodexDisplay;
  readonly onFailure?: CodexProcessFailureObserver;
  readonly sessionHome?: (input: CodexSessionInput) => Promise<CodexSessionHome>;
  /** Awaited before each process starts, with the environment and directory it starts in. */
  readonly beforeSpawn?: (scope: CodexConfigurationScope, signal?: AbortSignal) => Promise<void>;
  readonly processStartTimeoutMs?: number;
  /** The ordinary request timeout, which bounds each opening read from its send; defaults to the start timeout. */
  readonly requestTimeoutMs?: number;
  readonly terminationGracePeriodMs?: number;
  readonly terminationKillWaitMs?: number;
}

type CodexTransportOperation = NonNullable<CodexTransportFactoryInput['operation']>;

const PURPOSES: Readonly<Record<CodexTransportOperation, CodexAppServerPurpose>> = Object.freeze({
  session: 'session',
  provider_auth: 'login',
  account_quota: 'account_quota',
  environment: 'environment',
});

/** A session's process runs in the session's directory with an optional per-session `CODEX_HOME`, released on close. */
export function createCodexTransportFactory(
  input: CreateCodexTransportFactoryInput,
): (request: CodexTransportFactoryInput) => Promise<CodexAppServerTransport> {
  return async (request) => {
    request.signal?.throwIfAborted();
    const operation = request.operation ?? 'session';
    const workingDirectory = await resolveCodexWorkingDirectory(
      operation === 'session' || operation === 'environment' ? request.workingDirectory : input.catalogWorkingDirectory,
    );
    const binaryPath = discoverCodexBinary({
      binaryPath: input.binaryPath, env: input.env, workingDirectory,
      ...(input.onFailure === undefined ? {} : { onFailure: input.onFailure }),
    });
    let home: CodexSessionHome | undefined;
    if (operation === 'session' && input.sessionHome && request.sessionId) {
      home = await input.sessionHome({
        sessionId: request.sessionId, workingDirectory, signal: request.signal ?? new AbortController().signal,
      });
    }
    const env = home ? { ...input.env, CODEX_HOME: home.path } : input.env;
    let transport: CodexAppServerTransport;
    try {
      await input.beforeSpawn?.({ env, workingDirectory }, request.signal);
      request.signal?.throwIfAborted();
      const spawn = await prepareCodexManagedProcessTransport({
        authMode: input.authMode,
        turnSelectionEvidence: operation === 'session' && input.turnSelectionEvidence === true,
        apiKey: input.apiKey,
        verifyAuthority: input.verifyAuthority,
        verifiedHome: input.verifiedHome,
        binaryPath,
        workingDirectory,
        env,
        purpose: PURPOSES[operation],
        learningTimeoutMs: input.requestTimeoutMs ?? input.processStartTimeoutMs ?? DEFAULT_CODEX_PROCESS_START_TIMEOUT_MS,
        startDeadline: {
          timeoutMs: input.processStartTimeoutMs ?? DEFAULT_CODEX_PROCESS_START_TIMEOUT_MS,
          endsWith: codexHandshakeEnd(input.authMode),
        },
        ...(input.stderr === undefined ? {} : { stderr: input.stderr }),
        ...(input.onFailure === undefined ? {} : { onFailure: input.onFailure }),
        ...(input.spawner === undefined ? {} : { spawner: input.spawner }),
        ...(input.terminationGracePeriodMs === undefined ? {} : { terminationGracePeriodMs: input.terminationGracePeriodMs }),
        ...(input.terminationKillWaitMs === undefined ? {} : { terminationKillWaitMs: input.terminationKillWaitMs }),
      }, input.display, request.signal);
      transport = spawn();
    } catch (error) {
      await callCodexApplication(() => home?.release());
      throw error;
    }
    if (!home) return transport;
    const ownedHome = home;
    const processClosed = Promise.withResolvers<void>();
    let closing: Promise<void> | undefined;
    return Object.freeze<CodexAppServerTransport>({
      ...transport,
      /** The home is released only after Codex's process has closed; a failed close or release can be retried. */
      close() {
        closing ??= (async () => {
          await transport.close();
          processClosed.resolve();
          await callCodexApplication(() => ownedHome.release());
        })().catch((error: unknown) => {
          closing = undefined;
          throw error;
        });
        return closing;
      },
      processClosed: () => processClosed.promise,
    });
  };
}
