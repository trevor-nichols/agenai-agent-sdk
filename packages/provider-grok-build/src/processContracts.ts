// ------------------------------------------------------------------------------------------------
//                processContracts.ts - Native process factory and streams supplied by the caller
// ------------------------------------------------------------------------------------------------

import type { CreateAcpClientOptions } from '@agen-ai/acp-transport';
import type { ProviderStderrOption } from '@agen-ai/provider-kit';

export interface GrokBuildProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface GrokBuildProcess {
  readonly pid: number;
  readonly stdin: CreateAcpClientOptions['stdin'];
  readonly stdout: CreateAcpClientOptions['stdout'];
  readonly exited: Promise<GrokBuildProcessExit>;
  readonly assertAlive: () => void;
  /** Bytes Grok has written to stderr. The provider drains the pipe so Grok never blocks on it, and keeps none of it. */
  readonly stderrBytes: () => number;
  readonly terminate: () => Promise<void>;
}

export interface StartGrokBuildProcessInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stderr?: ProviderStderrOption;
  readonly gracefulStdinMs?: number;
  readonly terminationGraceMs?: number;
  readonly terminationKillWaitMs?: number;
}

export type GrokBuildProcessFactory = (input: StartGrokBuildProcessInput) => GrokBuildProcess;

