// Mutation points for every release classifying first and the global document's one identity (same shape as points.mjs): a release
// of held stderr has the process's inputs classified before it writes, and the managed login's `primaryApiKey` is read from the
// global config the reader identified, never from a path rebuilt from the ambient environment.
export const REPORT_RELEASE = [
  {
    id: "rep13-release-unclassified",
    file: "src/node/diagnostics.ts",
    old: "      while (inputs && !inputs.current()) {", new: "      while (false) {",
    test: "tests/credentialReleaseClassification.test.ts", pattern: "a native catalog read whose Claude exits during initialization, the inventory",
  },
  {
    id: "rep13-api-key-ambient-path",
    file: "src/node/ambientClaudeLogin.ts",
    old: "ambientJsonSecrets('global.primaryApiKey', global, 'primaryApiKey')",
    new: "ambientJsonSecrets('global.primaryApiKey', await ambientJson(reader, ambientPath(reader, join(env.CLAUDE_CONFIG_DIR ?? home ?? '', '.claude.json'))), 'primaryApiKey')",
    test: "tests/credentialRecordInputs.test.ts", pattern: "a dedicated CLAUDE_CONFIG_DIR",
  },
];
