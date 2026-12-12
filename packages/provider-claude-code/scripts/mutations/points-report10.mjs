// Mutation points for every input one process's record holds (same shape as points.mjs): each version of a file read more than
// once is judged on its own and merged, a read a run found missing tells the report reader, every miss counts, each candidate is
// matched on its own, a selected store's path compared as resolved, which file a read found taken exactly from its own handle, and
// the home guard's written-path check, its stop once tripped and its failure on a look into the fallback account home.
const INPUTS = "tests/credentialRecordInputs.test.ts";
const IDENTITY = "tests/configurationReadIdentity.test.ts";
const GUARD = "tests/homeGuardAccountHome.test.ts";
const HANDLE_STAT = "      const facts = await handle.stat({ bigint: true });";

export const REPORT_RECORD = [
  {
    id: "rep11-record-last-version",
    file: "src/node/fileAccess.ts",
    old: "  if (observed) observed.push(result);", new: "  if (observed) observed.splice(0, observed.length, result);",
    test: INPUTS, pattern: "dropping its sensitive declaration",
  },
  {
    id: "rep11-replay-first-version",
    file: "src/node/fileAccess.ts",
    old: "      const versions = Math.max(1, ...[...kept.observations.values()].map((observed) => observed.length));", new: "      const versions = 1;",
    test: INPUTS, pattern: "adding a sensitive declaration",
  },
  {
    id: "rep11-learn-latest-version",
    file: "src/node/processInputs.ts",
    old: "        learn(runs.flat(2));", new: "        learn(runs.flatMap((versions) => versions.at(-1) ?? []));",
    test: INPUTS, pattern: "dropping its sensitive declaration",
  },
  {
    id: "rep11-wanted-read-silent",
    file: "src/node/fileAccess.ts",
    old: "  for (const listener of [...kept.listeners]) listener();", new: "  if (observed) for (const listener of [...kept.listeners]) listener();",
    test: INPUTS, pattern: "the global configuration's env literal read once the report read starts",
  },
  {
    id: "rep12-read-start-unclassified",
    file: "src/node/reportLearning.ts",
    old: "    const unlisten = record.listen(classified);\n    arrived();\n", new: "    const unlisten = record.listen(classified);\n",
    test: INPUTS, pattern: "the global configuration's env literal read before the report read starts",
  },
  {
    id: "rep11-reader-unlistening",
    file: "src/node/reportLearning.ts",
    old: "    const unlisten = record.listen(classified);", new: "    const unlisten = () => undefined;",
    test: INPUTS, pattern: "the global configuration's env literal read once the report read starts",
  },
  {
    id: "rep11-misses-distinct",
    file: "src/node/fileAccess.ts",
    old: "    current.misses.count += 1;", new: "    current.misses.count = current.missing.size;",
    test: INPUTS, pattern: "a plugin root only Claude's init names",
  },
  {
    id: "rep11-candidates-together",
    file: "src/node/reportedServers.ts",
    old: "    const matching = candidates.filter((_, index) => decided[index] === true);",
    new: "    const matching = decided.includes(undefined) ? [] : candidates.filter((_, index) => decided[index] === true);",
    test: INPUTS, pattern: "two marketplaces' entries for one plugin",
  },
  {
    id: "rep11-selected-path-verbatim",
    file: "src/node/ambient.ts",
    old: "(resolve(cwd, path) === resolve(cwd, value)", new: "(path === resolve(cwd, value)",
    test: "tests/credentialReportWaits.test.ts", pattern: "AZURE_FEDERATED_TOKEN_FILE .relative., the hold released before",
  },
  {
    id: "rep11-identity-by-path",
    file: "src/node/configurationReads.ts",
    old: HANDLE_STAT, new: "      const facts = await stat(path, { bigint: true });",
    test: IDENTITY, pattern: "the identity is the reading handle's",
  },
  {
    id: "rep11-identity-rounded",
    file: "src/node/configurationReads.ts",
    old: HANDLE_STAT, new: "      const facts = await handle.stat();",
    test: IDENTITY, pattern: "exact past 2",
  },
  {
    id: "rep11-guard-resolved-only",
    file: "tests/support/homeGuard.ts",
    old: "within(found, home.resolved) || within(resolve(path), home.written)", new: "within(found, home.resolved)",
    test: GUARD, pattern: "linked to another volume",
  },
  {
    id: "rep11-guard-goes-on",
    file: "tests/support/homeGuard.ts",
    old: "  if (afterTrip && violations.size > 0 && !openAfterTrip(found)) refuse(`${operation} ${path} after the guard tripped`);\n", new: "",
    test: GUARD, pattern: "once the guard trips",
  },
  {
    id: "rep11-guard-fallback-passes",
    file: "tests/support/homeGuard.ts",
    old: "  if (fallback.reads.size > 0) {", new: "  if (false) {",
    test: GUARD, pattern: "every look into it is counted",
  },
  {
    id: "rep12-guard-stop-after-resolver",
    file: "tests/support/homeGuard.ts",
    old: "  if (afterTrip && violations.size > 0 && !openAfterTrip(found)) refuse(",
    new: "  if (afterTrip && violations.size > 0 && !openAfterTrip(found) && !inHome(path, found)) refuse(",
    test: GUARD, pattern: "a resolver walking up from a checkout in the home",
  },
  {
    id: "rep12-guard-stand-in-replaces",
    file: "tests/support/homeGuard.ts",
    old: "const homes = [accountHome, ...(process.env.AGEN_AI_GUARD_ACCOUNT_HOME ? [process.env.AGEN_AI_GUARD_ACCOUNT_HOME] : [])]",
    new: "const homes = [process.env.AGEN_AI_GUARD_ACCOUNT_HOME ?? accountHome]",
    test: GUARD, pattern: "a stand-in beside it",
  },
];
