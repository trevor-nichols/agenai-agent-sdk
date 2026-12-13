// Mutation points for the reader's cumulative inputs (same shape as points.mjs): every input that has arrived stays available to
// every later run (a file pass kept in the process's record, replayed with no I/O), managed policy's servers read whatever the status
// list holds, a run after every arrival, a file pass as the read starts, and which file a read found taken from its own handle.
const ORDERS = "tests/credentialArrivalOrders.test.ts";
const WAITS = "tests/credentialReportWaits.test.ts";

export const REPORT_CUMULATIVE = [
  {
    id: "rep10-unchosen-managed",
    file: "src/node/reportedServers.ts",
    old: "    if (scope !== 'managed' || chosen.has(found.definition)) continue;\n", new: "    if (true) continue;\n",
    test: "tests/credentialArrivalOrders.test.ts", pattern: "managed header .S then T.",
  },
  {
    id: "rep10-arrivals-forget-files",
    file: "src/node/processInputs.ts",
    old: "=> record.replay(() => claudeCodeReportedCredentials(", new: "=> claudeCodeFileRecord().replay(() => claudeCodeReportedCredentials(",
    test: ORDERS, pattern: "the settings reply, its file read, then the status reply",
  },
  {
    id: "rep10-pass-unannounced",
    file: "src/node/fileAccess.ts",
    old: "  for (const listener of [...kept.listeners]) listener();\n", new: "",
    test: "tests/credentialRecordInputs.test.ts", pattern: "the global configuration's env literal read once the report read starts",
  },
  {
    id: "rep10-no-read-start-pass",
    file: "src/node/reportLearning.ts",
    old: "    pass();\n    await readClaudeCodeConfigurationReport(", new: "    await readClaudeCodeConfigurationReport(",
    test: ORDERS, pattern: "F S T, released after F:",
  },
  {
    id: "rep10-lookup-complete",
    file: "src/node/configuredCredentials.ts",
    old: "    { lookupPending: claudeCodeFilesMissing() > inventoryMissing, spellingsPending });", new: "    { lookupPending: false, spellingsPending });",
    test: ORDERS, pattern: "S T F, released after S:",
  },
  {
    id: "rep10-handle-identity",
    file: "src/node/configurationReads.ts",
    old: "      return { kind: 'bytes', bytes: await handle.readFile(), ...(facts.ino ? { identity: `${facts.dev}:${facts.ino}` } : {}) };",
    new: "      return { kind: 'bytes', bytes: await handle.readFile() };",
    test: "tests/credentialArrivalReader.test.ts", pattern: "settings a link to the user",
  },
  {
    id: "rep10-plugins-unread-silent",
    file: "src/node/configuredCredentials.ts",
    old: "  if (claudeCodeFilesMissing() > pluginsMissing) context.onWaiting?.('value');\n", new: "",
    test: WAITS, pattern: "plugins Claude's init names",
  },
  {
    id: "rep10-stores-before-settings",
    file: "src/node/configuredCredentials.ts",
    old: "  if (context.settingsPending && !claudeCodeFilesReplaying()) return values;\n", new: "",
    test: ORDERS, pattern: "F S T, released after F:",
  },
  {
    id: "rep10-settings-files-before-reply",
    file: "src/node/configuredCredentials.ts",
    old: "  const settingsValues = context.settingsPending ? [] : layerValues;", new: "  const settingsValues = layerValues;",
    test: "tests/credentialJsonFields.test.ts", pattern: "a settings reload learns the selected file field when a disabled scope",
  },
];
