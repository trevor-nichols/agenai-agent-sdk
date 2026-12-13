// Mutation points for one reader run on every arrival (same shape as points.mjs): each reply read the moment it settles with no file
// read, names only the settings reply settles, a reference to any other waiting rather than expanded with a partial environment, the
// files read once the settings reply settles, a settings value waiting for its file spelling, and what waits reported as the hold
// is released.
const ARRIVAL = "tests/credentialArrivalReader.test.ts";
const WAITS = "tests/credentialReportWaits.test.ts";
const FIELDS = "tests/credentialReportFields.test.ts";
const AT_ONCE = "read the moment it arrives";

export const REPORT_ARRIVALS = [
  {
    id: "rep9-unsettled-expanded",
    file: "src/node/expansion.ts",
    old: "    if (env[settledNames] && !env[settledNames].names.has(entry.name) && !entry.fixed) throw new ClaudeCodeUnsettled(entry.name);\n", new: "",
    test: ARRIVAL, pattern: "a hook header naming a variable no settings set",
  },
  {
    id: "rep9-arrival-launch-environment",
    file: "src/node/configuredCredentials.ts",
    old: "  const base = settled ? claudeCodeConfiguredEnvironment(context.env, globalEnv) : claudeCodeUnsettledEnvironment(", new: "  const base = true ? claudeCodeConfiguredEnvironment(context.env, globalEnv) : claudeCodeUnsettledEnvironment(",
    test: "tests/credentialArrivalOrders.test.ts", pattern: "T S F, released after T:",
  },
  {
    id: "rep9-arrival-reads-files",
    file: "src/node/processInputs.ts",
    old: "=> record.replay(() => claudeCodeReportedCredentials(", new: "=> record.record(() => claudeCodeReportedCredentials(",
    test: ARRIVAL, pattern: AT_ONCE,
  },
  {
    id: "rep9-files-after-status",
    file: "src/node/reportLearning.ts",
    old: "        // The settings reply settles every name Claude expands with, and which stores it names: the files are read with it.\n        pass();\n", new: "",
    test: "tests/credentialReportWaits.test.ts", pattern: "hold released after that file is read",
  },
  {
    id: "rep9-files-waits-kept",
    file: "src/node/processInputs.ts",
    old: "          observer?.(state);\n", new: "",
    test: "tests/credentialReportWaits.test.ts", pattern: "an empty Authorization alone: nothing waits",
  },
  {
    id: "rep9-hook-undecided",
    file: "src/node/expansionSites.ts",
    old: "      const filled = claudeCodeDecided(env, () => claudeCodeHookHeader(value, allowed, new Set(policy ?? []), env, credentialFieldSpelling(headers, key)), undefined);",
    new: "      const filled = claudeCodeHookHeader(value, allowed, new Set(policy ?? []), env, credentialFieldSpelling(headers, key));",
    test: ARRIVAL, pattern: AT_ONCE,
  },
  {
    id: "rep9-connection-undecided",
    file: "src/node/serverSecrets.ts",
    old: "    const sent = claudeCodeDecided(env, () => claudeCodeExpand(value, env, { remoteSink: true, syntax, origins }), undefined);",
    new: "    const sent = claudeCodeExpand(value, env, { remoteSink: true, syntax, origins });",
    test: ARRIVAL, pattern: AT_ONCE,
  },
  {
    id: "rep9-ambient-arrival-reads",
    file: "src/node/ambient.ts",
    old: "    read: async (path) => { const text = await claudeCodeReadText(path, unreadable); if (text === undefined) awaited(path); return text; },",
    new: "    read: (path) => claudeCodeReadText(path, unreadable),",
    test: "tests/credentialReportWaits.test.ts", pattern: "hold released before that file is read",
  },
  {
    id: "rep9-arrival-identity-provider",
    file: "src/node/ambient.ts",
    old: "  const documents = await settingsDocuments(place, effective);",
    new: "  const documents = await settingsDocuments(place, undefined);",
    test: ARRIVAL, pattern: AT_ONCE,
  },
  {
    id: "rep9-empty-header-waits",
    file: "src/node/reportedServers.ts",
    old: "typeof value === 'string' && value !== '' && !Object.hasOwn(nativeRecord(decided.headers), name));",
    new: "typeof value === 'string' && !Object.hasOwn(nativeRecord(decided.headers), name));",
    test: "tests/credentialReportWaits.test.ts", pattern: "before any file read, an empty Authorization beside an empty ordinary header",
  },
  {
    id: "rep9-omitted-header-unseen",
    file: "src/node/reportedServers.ts",
    old: "typeof value === 'string' && value !== '' && !Object.hasOwn(nativeRecord(decided.headers), name));",
    new: "typeof value === 'string' && value !== '' && false);",
    test: WAITS, pattern: "beside a non-empty header",
  },
  {
    id: "rep9-arrival-stdio-env",
    file: "src/node/reportedServers.ts",
    old: "      if (definable && (!server.config || server.projected?.length || reported === 'stdio')) context.onWaiting?.('fields');",
    new: "      if (definable && (!server.config || server.projected?.length)) context.onWaiting?.('fields');",
    test: "tests/credentialReportWaits.test.ts", pattern: "before any file read, a stdio server whose env Claude never reports",
  },
  {
    id: "rep9-projected-unsupplied",
    file: "src/node/reportedServers.ts",
    old: "    if (report.servers && definable && (found ? !templates.every((template) => supplies(server, template))",
    new: "    if (report.servers && definable && (found ? false",
    test: FIELDS, pattern: "its only same-transport definition does not supply",
  },
  {
    id: "rep9-settings-spelling-unmarked",
    file: "src/node/configuredCredentials.ts",
    old: "  if (spellingsPending && report.settingsEnv && settingsValues.length) context.onWaiting?.('value');\n", new: "",
    test: ARRIVAL, pattern: "an env value from the settings reply, the hold released before",
  },
  {
    id: "rep9-hook-spelling-unmarked",
    file: "src/node/configuredCredentials.ts",
    old: "    if ((spellingsPending && report.hooks || context.settingsPending) && found.length) context.onWaiting?.('value');\n", new: "",
    test: ARRIVAL, pattern: "an HTTP hook header from the settings reply, the hold released before",
  },
  {
    id: "rep9-managed-spelling-unmarked",
    file: "src/node/reportedServers.ts",
    old: "      if (phase.spellingsPending && template?.literal && learned.length) context.onWaiting?.('value');\n", new: "",
    test: ARRIVAL, pattern: "a managed server header from the settings reply, the hold released before",
  },
  {
    id: "rep9-same-file-twice",
    file: "src/node/configuredCredentials.ts",
    old: "  const files = [...new Map(documents.map((file) => [file.identity, claudeCodeStringFields(file.document.env)] as const)).values()];",
    new: "  const files = documents.map((file) => claudeCodeStringFields(file.document.env));",
    test: "tests/credentialArrivalReader.test.ts", pattern: "settings a link to the user",
  },
];
