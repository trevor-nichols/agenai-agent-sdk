// ------------------------------------------------------------------------------------------------
//                serverConnection.ts - Spawn `opencode serve` or attach to one (MS009-D5) - provider kit
// ------------------------------------------------------------------------------------------------

import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import type { CapacityLimiter, ProviderStderrOption } from '@agen-ai/provider-kit';

import { connectOpenCodeServer } from './attachedServer.js';
import { resolveOpenCodeBinaryPath } from './binary.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { OpenCodeServerError } from './diagnostics.js';
import {
  createOpenCodeServerEnvironment,
  createOpenCodeServerPassword,
  openCodeStateDirectory,
} from './environmentVariables.js';
import type { OpenCodeEventSink } from './events/stream.js';
import type { ParsedOpenCodeConfiguration } from './instanceConfiguration.js';
import type { OpenCodeHoldScope } from './outputHolds.js';
import {
  startOpenCodeServer,
  type OpenCodeProcessSpawner,
  type OpenCodeServer,
  type OpenCodeServerReporting,
  type OpenCodeServerTransport,
} from './nativeServer.js';

/** Where OpenCode keeps its accounts for this environment: its data directory. */
function openCodeAuthStore(env: Readonly<Record<string, string | undefined>>): string {
  return resolve(env.XDG_DATA_HOME ?? join(env.HOME ?? homedir(), '.local', 'share'), 'opencode');
}

/** Starts (or connects to) the server one session, probe or login uses, in an already resolved directory. */
export type OpenCodeServerLauncher = (input: {
  readonly onEvent: OpenCodeEventSink;
  /** Whose waits the server's reads make (`credentialRefresh.ts`); the server's own when absent. */
  readonly holdScope?: OpenCodeHoldScope;
  readonly signal?: AbortSignal;
}) => Promise<OpenCodeServer>;

export interface OpenCodeServerConnection {
  /**
   * The OpenCode auth store this instance's logins and sign-outs act on: the data directory a spawned OpenCode derives
   * (`$XDG_DATA_HOME/opencode`, else `$HOME/.local/share/opencode`), or the attached server.
   */
  readonly authStore: string;
  /** `spawn` servers belong to their session alone; `attach` servers serve other clients too. */
  readonly mode: 'spawn' | 'attach';
  readonly launcher: (directory: string, owner: string) => OpenCodeServerLauncher;
}

/** Every server a launcher starts or attaches to reports through `failures`, so no launch path can bypass it. */
export interface OpenCodeServerConnectionOptions extends OpenCodeServerTransport, OpenCodeServerReporting {
  readonly configuration: ParsedOpenCodeConfiguration;
  /** Every server's client, stderr and password go through the instance's one credential set, which keeps each password. */
  readonly credentials: OpenCodeCredentialGuard;
  readonly stderr?: ProviderStderrOption;
  readonly spawn?: OpenCodeProcessSpawner;
  readonly startTimeoutMs?: number;
  readonly terminationGraceMs?: number;
  /** `limits.maxLiveProcesses`: one slot per spawned server (sessions, catalog probes, logins). */
  readonly capacity?: CapacityLimiter<string>;
}

function transport(options: OpenCodeServerConnectionOptions): OpenCodeServerTransport & OpenCodeServerReporting {
  return {
    failures: options.failures, events: options.events, credentials: options.credentials,
    ...(options.register ? { register: options.register } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: options.requestTimeoutMs }),
    ...(options.eventSilenceMs === undefined ? {} : { eventSilenceMs: options.eventSilenceMs }),
  };
}

/**
 * Spawn: `opencode serve --hostname 127.0.0.1 --port 0` in the directory, with a server password only the provider
 * knows and the instance's credentials; nothing else configures OpenCode. Attach: the application's server, with
 * `location[directory]` on every request and HTTP Basic auth only when a password is given.
 */
export function createOpenCodeServerConnection(options: OpenCodeServerConnectionOptions): OpenCodeServerConnection {
  const { configuration } = options;
  if (configuration.server.kind === 'attach') {
    const attach = configuration.server;
    return Object.freeze({
      mode: 'attach' as const,
      authStore: `attach:${new URL(attach.url).href}`,
      launcher: (directory: string): OpenCodeServerLauncher => ({ onEvent, holdScope, signal }) => connectOpenCodeServer({
        ...transport(options), url: attach.url, directory, onEvent, ...(holdScope ? { holdScope } : {}),
        ...(attach.password === undefined ? {} : { password: attach.password }),
        ...(attach.stateDirectory === undefined ? {} : { stateDirectory: attach.stateDirectory }),
        ...(signal ? { signal } : {}),
      }),
    });
  }
  const refuse = (reasonCode: string): never => {
    const failure = new OpenCodeServerError(reasonCode);
    options.failures.report(failure);
    throw failure;
  };
  return Object.freeze({
    mode: 'spawn' as const,
    authStore: `home:${openCodeAuthStore(createOpenCodeServerEnvironment({ ...configuration.environment, password: '' }))}`,
    launcher: (directory: string, owner: string): OpenCodeServerLauncher => async ({ onEvent, holdScope, signal }) => {
      const password = createOpenCodeServerPassword();
      const env = createOpenCodeServerEnvironment({ ...configuration.environment, password });
      const binaryPath = resolveOpenCodeBinaryPath({ ...(configuration.binaryPath ? { binaryPath: configuration.binaryPath } : {}), env })
        ?? refuse('opencode_binary_not_found');
      let lease: Readonly<{ release: () => void }> | undefined;
      try { lease = options.capacity?.acquire(owner); } catch { refuse('opencode_process_capacity_exhausted'); }
      // OpenCode and its output can carry the password after the server stopped (stderr, diagnostics, a later echo).
      options.credentials.addServerPassword(password);
      let spawned = false;
      const release = () => lease?.release();
      try {
        return await startOpenCodeServer({
          ...transport(options), binaryPath, cwd: directory, env, password, onEvent, ...(holdScope ? { holdScope } : {}), stateDirectory: openCodeStateDirectory(env),
          ...(signal ? { signal } : {}),
          ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
          ...(options.stderr === undefined ? {} : { stderr: options.stderr }),
          ...(options.spawn ? { spawner: options.spawn } : {}),
          ...(options.terminationGraceMs === undefined ? {} : { terminationGraceMs: options.terminationGraceMs }),
          // A server holds its slot until its exit is observed, a failed stop included.
          register(record) {
            spawned = true;
            void record.exited.then(release, release);
            return options.register?.(record);
          },
        });
      } catch (error) {
        if (!spawned) release();
        throw error;
      }
    },
  });
}
