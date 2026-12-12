// ------------------------------------------------------------------------------------------------
//                environment.ts - Native child environment and credential overlays (D32)
// ------------------------------------------------------------------------------------------------

export function createHarnessEnvironment(input: {
  readonly env?: NodeJS.ProcessEnv;
  readonly credentials?: Readonly<Record<string, string>>;
} = {}): NodeJS.ProcessEnv {
  return { ...(input.env ?? process.env), ...input.credentials };
}
