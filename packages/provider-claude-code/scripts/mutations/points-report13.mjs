// Mutation points for the fourteenth round (same shape as points.mjs): a relative CLAUDE_CONFIG_DIR opened from the working
// directory's real path, every report read's replies kept beside a later read's, values pending heard once, and the launch's own
// copy of the application's MCP servers.

export const REPORT_LAUNCH = [
  {
    id: "rep15-logical-cwd",
    file: "src/node/configurationReads.ts",
    old: "resolve(place.startingDirectory ?? place.cwd ?? process.cwd(), path);", new: "resolve(place.cwd ?? process.cwd(), path);",
    test: "tests/credentialGlobalDocument.test.ts", pattern: "a session opened at a symlinked folder",
  },
  {
    id: "rep15-earlier-report-dropped",
    file: "src/node/processInputs.ts",
    old: "    reports = [...reports.filter((each) => each.key !== replies.key), replies];", new: "    reports = [replies];",
    test: "tests/credentialReportEvidence.test.ts", pattern: "a later report read of the same process",
  },
  {
    id: "rep15-pending-twice",
    file: "src/node/diagnostics.ts",
    old: "    if (valuesTold) return;\n", new: "",
    test: "tests/stderrOrderedDelivery.test.ts", pattern: "the report read says a value waits",
  },
  {
    id: "rep15-live-servers",
    file: "src/node/session/open.ts",
    old: "  const mcpServers = options.mcpServers && claudeCodeLaunchServers(options.mcpServers);", new: "  const mcpServers = options.mcpServers;",
    test: "tests/credentialLaunchServers.test.ts", pattern: "changes its MCP server dictionary",
  },
];
