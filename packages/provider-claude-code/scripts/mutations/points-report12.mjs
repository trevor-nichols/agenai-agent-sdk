// Mutation points for Claude's global-config selection and ordered delivery (same shape as points.mjs): the legacy `.config.json`
// when Claude picks it, a relative CLAUDE_CONFIG_DIR opened from Claude's working directory, the account's home without HOME, the
// shared secure storage in the release shortcut's account, the final flush and the recheck on the ordered path, and a failed
// classification reported.
const GLOBAL = "tests/credentialGlobalDocument.test.ts";
const ORDERED = "tests/stderrOrderedDelivery.test.ts";
const LOOP = "      while (inputs && !inputs.current()) {";

export const REPORT_SELECTION = [
  {
    id: "rep14-legacy-ignored",
    file: "src/node/configurationReads.ts",
    old: "  if (legacy === undefined) return modern;", new: "  if (legacy !== null) return modern;",
    test: GLOBAL, pattern: "only the legacy .config.json",
  },
  {
    id: "rep14-relative-from-provider",
    file: "src/node/configurationReads.ts",
    old: "  const opened = (path: string) => resolve(place.startingDirectory ?? place.cwd ?? process.cwd(), path);", new: "  const opened = (path: string) => resolve(path);",
    test: GLOBAL, pattern: "a relative CLAUDE_CONFIG_DIR",
  },
  {
    id: "rep14-home-fallback-dropped",
    file: "src/node/configurationReads.ts",
    old: "  if (place.accountHome !== undefined) return place.accountHome;\n  try { return userInfo().homedir; } catch { return undefined; }",
    new: "  return undefined;",
    test: GLOBAL, pattern: "a launch environment with no HOME",
  },
  {
    id: "rep14-store-revision-ignored",
    file: "src/node/processInputs.ts",
    old: "${context.stores?.revision ?? 0}", new: "0",
    test: "tests/credentialSharedStore.test.ts", pattern: "project B reads the store two projects share",
  },
  {
    id: "rep14-finish-unordered",
    file: "src/node/diagnostics.ts",
    old: "      return deliver(() => { try { guarded?.finish(); } catch { /* The observer does not own cleanup. */ } });",
    new: "      try { guarded?.finish(); } catch { /* The observer does not own cleanup. */ }\n      return Promise.resolve();",
    test: ORDERED, pattern: "the final flush takes the ordered path",
  },
  {
    id: "rep14-delivery-unrechecked",
    file: "src/node/diagnostics.ts",
    old: LOOP, new: "      for (let round = 0; round < 1 && inputs && !inputs.current(); round += 1) {",
    test: ORDERED, pattern: "an input that arrives while a release classifies",
  },
  {
    id: "rep14-unclassified-silent",
    file: "src/node/diagnostics.ts",
    old: "          valuesPending();\n          break;", new: "          break;",
    test: ORDERED, pattern: "a classification that fails",
  },
];
