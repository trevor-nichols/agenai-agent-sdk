// ------------------------------------------------------------------------------------------------
//                conformanceError.ts - Conformance failure contract - Dependencies: none
// ------------------------------------------------------------------------------------------------

export class AgentProviderConformanceError extends Error {
  constructor(
    readonly check: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentProviderConformanceError";
  }
}

export function requireCheck(
  condition: unknown,
  check: string,
  message: string,
): asserts condition {
  if (!condition) throw new AgentProviderConformanceError(check, message);
}
