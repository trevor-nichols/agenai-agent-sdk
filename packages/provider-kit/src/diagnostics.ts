// ------------------------------------------------------------------------------------------------
//                diagnostics.ts - Harness diagnostics and stderr routing (D34)
// ------------------------------------------------------------------------------------------------

export interface ProviderDiagnostic {
  readonly reasonCode: string;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stderrBytes: number;
  readonly harnessLogs?: readonly string[];
}

export type ProviderStderrOption = 'ignore' | 'inherit' | ((chunk: Uint8Array) => void);
