// ------------------------------------------------------------------------------------------------
//                limits.ts - Provider operation time limits
// ------------------------------------------------------------------------------------------------

export interface ProviderLimits {
  readonly processStartTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  readonly cancelGraceMs?: number;
  readonly terminationGraceMs?: number;
}
