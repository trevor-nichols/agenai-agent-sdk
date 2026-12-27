// ------------------------------------------------------------------------------------------------
//                contracts.ts - Codex app-server process, spawner options and transport errors - Dependencies: diagnostics, homeLayout
// ------------------------------------------------------------------------------------------------

import type { Readable, Writable } from 'node:stream';
import type { CodexAuthMode } from '../homeLayout.js';
import type { CodexProcessFailureObserver, CodexStderrSink } from '../diagnostics.js';
import type { CodexStartupProtection } from './startupOutput.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

/**
 * A Codex process; `kill` must reach everything it started. The default spawner gives Codex a process group
 * of its own and signals the whole group; a custom spawner owns its process's descendants.
 */
export interface CodexAppServerProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly pid?: number;
  readonly killed?: boolean;
  kill(signal?: NodeJS.Signals): boolean;
  /** Whether anything in the process's group still runs; without it, the process's own exit is the end. */
  readonly groupAlive?: () => boolean;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  off(event: 'error', listener: (error: Error) => void): this;
}

/** Why the provider starts this Codex process; Node's `spawn` ignores it. */
export type CodexAppServerPurpose = 'session' | 'probe' | 'login' | 'account_quota' | 'environment';

export interface CodexAppServerProcessSpawnOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly stdio: 'pipe';
  readonly windowsHide: boolean;
  readonly purpose: CodexAppServerPurpose;
}

export type CodexAppServerProcessSpawner = (
  binaryPath: string,
  args: readonly string[],
  options: CodexAppServerProcessSpawnOptions,
) => CodexAppServerProcess;

/** Codex fails with `codex_app_server_start_timeout` unless it answers one of `endsWith` in time; without them the deadline lasts until close. */
export interface CodexAppServerStartDeadline {
  readonly timeoutMs: number;
  /** Ordinary handshake endings. Verified key login keeps the deadline through account and destination confirmation. */
  readonly endsWith?: readonly string[];
}

/** Private process inputs. Never spread these into the options given to a spawner. */
export interface CodexProcessLogin {
  readonly apiKey?: () => string;
  readonly verifyAuthority?: () => void;
  readonly verifiedHome?: string;
}

export interface CodexAppServerProcessTransportOptions extends CodexProcessLogin {
  readonly binaryPath: string;
  readonly workingDirectory: string;
  readonly authMode: CodexAuthMode;
  readonly turnSelectionEvidence?: boolean;
  /** The complete child environment (`createCodexChildEnvironment`); passed to Codex unchanged. */
  readonly env: NodeJS.ProcessEnv;
  readonly purpose?: CodexAppServerPurpose;
  readonly stderr?: CodexStderrSink;
  readonly onFailure?: CodexProcessFailureObserver;
  readonly awaitOwnConfiguration?: CodexStartupProtection;
  /** The opening read's bound from its send: the request timeout, the learning budget. */
  readonly learningTimeoutMs?: number;
  readonly startDeadline?: CodexAppServerStartDeadline;
  readonly terminationGracePeriodMs?: number;
  readonly terminationKillWaitMs?: number;
  readonly spawner?: CodexAppServerProcessSpawner;
}

export class CodexAppServerProcessTransportError extends Error {
  constructor(
    readonly reasonCode: string,
    message: string,
    readonly diagnostics: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'CodexAppServerProcessTransportError';
  }
}

export class CodexAppServerProcessExitError extends CodexAppServerProcessTransportError {
  constructor(input: {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stderrBytes: number;
  }) {
    super(
      'codex_app_server_process_exited',
      'Codex app-server process exited before the transport closed.',
      {
        exitCode: input.exitCode,
        signal: input.signal,
        stderrBytes: input.stderrBytes,
      },
    );
  }
}
