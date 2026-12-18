// Round-12 mutation points: the composition enumerator's own kills (the receipt timer and close's restores, judged by the model alone),
// the owed-work ledger, the published attempt, the deadline race, the seal, the stop-reason resolver, restores at disposal and receipts
// at shutdown, sent writes, later and resent tool output, streamed tool input, replayed frames and the compaction summary. Each census
// point disables one wait's behaviour (its await, its retry, its check), never just its name. `REANCHORED` moves earlier points onto
// the rebuilt close cycle, disposal and process owner, keeping their ids.
const ENUMERATOR = { test: "tests/lifecycleEnumerator.test.ts", pattern: "item 7" };
const LEDGER = "tests/cleanupLedger.test.ts";
const CLOSE_CYCLE = "src/node/session/closeCycle.ts";
const DISPOSAL = "src/node/session/disposal.ts";
const PROCESS = "src/node/session/process.ts";
const RUNTIME = "src/node/session/runtime.ts";
const MODES = "src/node/session/modes.ts";
const SETTLED = "      await Promise.all([work, ledger.processes.settled({ during: work, unconfirmed: input.unconfirmed })]);";
const SEAL = "      if (ledger.pending().length === 0 && sessions.size === 0) {\n        reclose";
const OUTCOME = "    return (await steps) && ended && !input.owed() ? CLAUDE_CODE_CLEANUP_COMPLETED : CLAUDE_CODE_CLEANUP_OWED;";
const OWNER = "src/node/session/cleanup.ts";
const STARTS = "    const starts = !current && !(complete && !(input.owes?.() ?? false));";
const SESSION_CLOSE = "      void ledger.owe('session', called.catch(() => ({ cleanup: 'owed' }))).then(";
const SENT = "src/node/session/sent.ts";
const URLS = "src/node/credentialUrls.ts";
const PASSWORD_FORMS = "  found.push(...claudeCodeLearnedForms(password, () => [url.password, writtenPassword(text, url) ?? url.password, basic(url)]));";
const SCHEME = "/^(?:bearer|basic|concealed|negotiate|digest|token)$/iu";
const READS = "  void ledger.owe('read', new Promise<unknown>((resolve) => { resolve(input.reads()); })).catch(() => undefined);";

export const REANCHORED = {
  "r9-probe-limit-unvalidated": {
    file: "src/node/options.ts",
    old: "'contextUsageReadMs', 'probeTimeoutMs', 'interruptGraceMs', 'loginTimeoutMs', 'disposeTimeoutMs'] as const) {",
    new: "'contextUsageReadMs', 'interruptGraceMs', 'loginTimeoutMs', 'disposeTimeoutMs'] as const) {",
    test: "tests/optionLimits.test.ts", pattern: "own limits",
  },
  "owner-openings-unjoined": {
    file: "src/node/driver.ts", old: "        void ledger.owe('opening', opened.catch(() => undefined));\n", new: "", ...ENUMERATOR,
  },
  "r3-close-drain": {
    file: RUNTIME, old: "      await withinClose(drained(), remainingForTurn);\n", new: "",
    test: "tests/pausedReader.test.ts", pattern: "closing a paused turn",
  },
  "owner-drain-unbounded": {
    edits: [
      { file: RUNTIME, old: "      await withinClose(drained(), remainingForTurn);\n", new: "      await drained();\n" },
      { file: CLOSE_CYCLE, old: "    await input.within(steps);\n", new: "    await steps;\n" },
    ],
    test: "tests/sessionOwner.test.ts", pattern: "keeps the pipe full",
  },
  "owner-retirement-unreported": {
    file: CLOSE_CYCLE, old: "      if (!ended) input.unconfirmed();\n", new: "",
    test: "tests/sessionRetirement.test.ts", pattern: "session's close cannot confirm",
  },
  "owner-late-spawn-unreported": {
    file: PROCESS, old: "        if (closed) input.unconfirmed?.();\n", new: "",
    test: "tests/sessionRetirement.test.ts", pattern: "after close finished",
  },
  "owner-setting-answer-aborted": {
    file: RUNTIME,
    old: "      return pending.then((value) => (core.status === 'closed' ? 'closed' : { value }),",
    new: "      return pending.then((value) => (core.status !== 'open' ? 'closed' : { value }),",
    test: "tests/sessionOwner.test.ts", pattern: "within its deadline, is settled by that answer",
  },
  "owner-query-closed-first": {
    file: "src/node/session/native.ts", old: "      const retired = processes.close();",
    new: "      closeOwned();\n      const retired = processes.close();",
    test: "tests/streamAndShutdown.test.ts", pattern: "query stays open",
  },
  "owner-dispose-snapshot": {
    file: DISPOSAL,
    old: [
      "          closeEach();\n          await Promise.race([...pending, ledger.changed()]);",
      "pending.length > 0 || sessions.size > 0; pending = ledger.pending())",
      SEAL,
    ],
    new: [
      "          await Promise.race([...pending, ledger.changed()]);",
      "pending.length > 0; pending = ledger.pending())",
      "      if (ledger.pending().length === 0) {\n        reclose",
    ],
    test: "tests/cleanupRetries.test.ts", pattern: "admitted after its first snapshot",
  },
  "dispose-unbounded": {
    file: DISPOSAL,
    old: "  return () => owner.call();", new: "  return () => owner.attempt();",
    test: "tests/disposeRetry.test.ts", pattern: "dispose returns by its own deadline",
  },
  "dispose-stops-after-joins": {
    file: DISPOSAL, old: SETTLED,
    new: "      await work.then(() => ledger.processes.settled({ during: work, unconfirmed: input.unconfirmed }));",
    test: "tests/cleanupRetries.test.ts", pattern: "retried before an unrelated read",
  },
  "dispose-cleanup-always-completed": {
    file: DISPOSAL, old: "        return owed ? CLAUDE_CODE_CLEANUP_OWED : CLAUDE_CODE_CLEANUP_COMPLETED;", new: "        return CLAUDE_CODE_CLEANUP_COMPLETED;", ...ENUMERATOR,
  },
  "owner-cleanup-always-completed": {
    file: CLOSE_CYCLE, old: OUTCOME, new: "    return CLAUDE_CODE_CLEANUP_COMPLETED;", test: "tests/closeShapes.test.ts", pattern: "still stopping",
  },
  "owner-cleanup-always-owed": {
    file: CLOSE_CYCLE, old: OUTCOME, new: "    return CLAUDE_CODE_CLEANUP_OWED;",
    test: "tests/closeShapes.test.ts", pattern: "exits within its deadline returns cleanup completed",
  },
  "owner-close-retry-cached": {
    file: OWNER, old: STARTS, new: "    const starts = !current && attempts === 0;",
    test: "tests/disposeRetry.test.ts", pattern: "the session's next close",
  },
  "owner-process-end-cached": {
    file: PROCESS,
    old: "        if (ended) confirmedEnded.add(harness);\n        else ending.delete(harness);",
    new: "        if (ended) confirmedEnded.add(harness);",
    test: "tests/disposeRetry.test.ts", pattern: "the session's next close",
  },
  "r11-exited-at-return": {
    file: RUNTIME, old: "    exited: () => core.connection?.exited() ?? Promise.resolve(),", new: "    exited: () => cycle.exited,",
    test: LEDGER, pattern: "resume gate",
  },
  "r11-disposal-retries-after-joins": {
    file: DISPOSAL, old: "ledger.processes.settled({ during: work, unconfirmed: input.unconfirmed })",
    new: "ledger.processes.settled({ unconfirmed: input.unconfirmed })", test: LEDGER, pattern: "waits only on reads",
  },
  "r11-close-cleanup-completed": {
    file: CLOSE_CYCLE, old: OUTCOME, new: "    return (await steps) && !input.owed() ? CLAUDE_CODE_CLEANUP_COMPLETED : CLAUDE_CODE_CLEANUP_OWED;", ...ENUMERATOR,
  },
  "r11-close-unadmitted": { file: CLOSE_CYCLE, old: "    ...(input.admit ? { admit: input.admit } : {}),\n", new: "", ...ENUMERATOR },
  "r11-restore-receipt-waits-hand-back": {
    file: RUNTIME, old: "      exited: observedExit,\n      // Close reported", new: "      exited: () => cycle.exited,\n      // Close reported",
    test: "tests/closeShapes.test.ts", pattern: "restore waits at close",
  },
  "r11-lost-answer-refused": {
    file: MODES,
    old: "        if (refusedByClaude(error)) return 'refused';\n        if (input.handedBack?.()) entry.lost = true;\n        return entry.lost ? 'refused' : 'unanswered';",
    new: "        return 'refused';",
    test: "tests/modeReceipts.test.ts", pattern: "never Claude",
  },
  "r11-disposal-failed-read-ends": {
    file: DISPOSAL, old: READS,
    new: "  void ledger.owe('read', new Promise<unknown>((resolve) => { resolve(input.reads()); }).catch(() => undefined));",
    test: LEDGER, pattern: "a rejected read",
  },
  "r11-disposer-unjoined": {
    file: OWNER, old: STARTS, new: "    const starts = !(complete && !(input.owes?.() ?? false));", ...ENUMERATOR,
  },
  "r11-census-closes-unjoined": {
    file: DISPOSAL, old: SESSION_CLOSE, new: "      void called.catch(() => ({ cleanup: 'owed' })).then(", ...ENUMERATOR,
  },
  "r11-census-seal-unchecked": { file: DISPOSAL, old: SEAL, new: "      if (true) {\n        reclose", ...ENUMERATOR },
  "r11-census-reads-unawaited": {
    file: DISPOSAL, old: READS, new: "  void new Promise<unknown>((resolve) => { resolve(input.reads()); }).catch(() => undefined);", ...ENUMERATOR,
  },
  "r11-census-registry-unawaited": { file: DISPOSAL, old: SETTLED, new: "      await work;", ...ENUMERATOR },
  "r11-census-steps-unawaited": { file: CLOSE_CYCLE, old: "    await input.within(steps);\n", new: "", ...ENUMERATOR },
  "r11-census-hand-back-unawaited": {
    file: CLOSE_CYCLE, old: "    await input.within(handedBack);\n", new: "",
    test: "tests/closeShapes.test.ts", pattern: "never aborts a request already sent",
  },
  "r11-census-rehand-back-unawaited": {
    file: CLOSE_CYCLE, old: "    retired = undefined;\n", new: "", test: "tests/disposeRetry.test.ts", pattern: "the session's next close",
  },
  // One proposal path and one later-result path (round 12): the proposal once the whole input is known, a result after its item closed.
  "a55-proposal": {
    file: "src/node/session/toolRouting.ts", old: "  output.stream.render(proposal);\n", new: "",
    test: "tests/requestsProposal.test.ts", pattern: "proposed file is on its subject item",
  },
  "tools-drop-late-result": {
    file: "src/node/session/toolRouting.ts", old: "    call.later += 1;\n    tool = openClaudeCodeTool(", new: "    return;\n    tool = openClaudeCodeTool(",
    test: "tests/toolResults.test.ts", pattern: "recorded tool result text reaches",
  },
  // Every request through the session's sender (OpenCode 33 A): each point keeps its mechanism.
  "4-steering-receiver": {
    file: RUNTIME, old: "sender.send('withdraw', (control) => control.cancelAsyncMessage!(uuid))",
    new: "sender.send('withdraw', (control) => control.cancelAsyncMessage!.call(undefined, uuid))",
    test: "tests/sessions.test.ts", pattern: "steering the turn never consumed",
  },
  "a1-stop-provisional": {
    file: "src/node/session/subagentStop.ts", old: "  const wait = runtime.whileReading(outcome, () => undefined);",
    new: "  const wait = outcome;",
    test: "tests/flowControl.test.ts", pattern: "every control settles",
  },
  "r5-stop-close": {
    file: "src/node/session/subagentStop.ts", old: "  const answer = await Promise.race([sent ?? Promise.resolve({ kind: 'unanswered' } as const), closing]);",
    new: "  const answer = await (sent ?? Promise.resolve({ kind: 'unanswered' } as const));",
    test: "tests/subagents.test.ts", pattern: "withholds its stop_task reply",
  },
  "owner-setting-answer-aborted": {
    file: RUNTIME, old: "        if (outcome.kind === 'answered') return core.status === 'closed' ? 'closed' : { value: outcome.value };",
    new: "        if (outcome.kind === 'answered') return core.status !== 'open' ? 'closed' : { value: outcome.value };",
    test: "tests/sessionOwner.test.ts", pattern: "within its deadline, is settled by that answer",
  },
  "owner-interrupt-not-owed": {
    file: RUNTIME, old: "      await owe(resultsBefore);\n", new: "", test: "tests/closeShapes.test.ts", pattern: "stays owed",
  },
  "scheme-whole-dropped-at-cut": {
    file: "src/node/credentialVariables.ts",
    old: "  if (schemeCredential(name)) return [...token, whole, ...longAuthorizationWord(name, value)];",
    new: "  if (schemeCredential(name)) return token.length > 0 ? token : [whole];",
    test: "tests/credentialVariableTurns.test.ts", pattern: "D56's union at a cut",
  },
  // OpenCode 33 B narrowed the Authorization scheme: each point keeps its mechanism.
  "c-header-secret-name": {
    file: "src/node/credentialVariables.ts", old: "  if (schemeCredential(name)) return [...token, whole, ...longAuthorizationWord(name, value)];\n", new: "",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
  "r9-otel-written-unlearned": {
    file: "src/node/credentialVariables.ts", old: "    const forms = written === decoded[1] ? [] : [written, ...(after ? [written.replace(/^\\S+?(?:\\s|%20)+/u, '')] : [])];", new: "    const forms: string[] = [];",
    test: "tests/otelHeaders.test.ts", pattern: "Claude inherits",
  },
  "r9-otel-written-token-unlearned": {
    file: "src/node/credentialVariables.ts", old: "[written, ...(after ? [written.replace(/^\\S+?(?:\\s|%20)+/u, '')] : [])]", new: "[written]",
    test: "tests/otelHeaders.test.ts", pattern: "parsed as OpenTelemetry parses it",
  },
  "auth-scheme-any-word": {
    file: "src/node/credentialVariables.ts", old: "(AUTHORIZATION_HEADER.test(name) ? AUTHORIZATION_SCHEME : credential", new: "(false ? AUTHORIZATION_SCHEME : credential",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
  "scheme-whole-dropped": {
    file: "src/node/credentialVariables.ts", old: "  if (schemeCredential(name)) return [...token, whole, ...longAuthorizationWord(name, value)];", new: "  if (schemeCredential(name)) return token.length > 0 ? token : [whole];",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
  // On macOS Claude's keychain is untraced whenever a plugin has a sensitive option or a remote server keeps a sign-in, so these run
  // against fixtures with neither, where the site under test is the only one.
  "c-untraced": {
    file: "src/node/configurationFiles.ts", old: "    if (first !== last) untraced = true;", new: "    if (false) untraced = true;",
    test: "tests/configuredCredentials.test.ts", pattern: "two options side by side",
  },
  "c-untraced-env": {
    file: "src/node/serverSecrets.ts", old: "(position.map === 'env' || reported !== undefined || !awaitingReport)", new: "(reported !== undefined || !awaitingReport)",
    test: "tests/readiness.test.ts", pattern: "no keychain in play",
  },
  // Codex's review 38 B counts only literal text at the floor (`atFloor`): each point keeps its mechanism.
  "r11-ambient-env-floor": {
    file: "src/node/environment.ts", old: "(env[name] ? claudeCodeStoredValueSecrets(env[name]) : [])", new: "(env[name] && env[name].trim().length >= 8 ? [env[name]] : [])",
    test: "tests/valueRules.test.ts", pattern: "sources typecheck",
  },
  // Review 6 A: its named test let it survive; the composition enumerator kills it (round 12's requirement).
  "r9-close-releases": {
    file: RUNTIME, old: "    const restores = await core.modes.close(!opening);", new: "    const restores: readonly string[] = [];", ...ENUMERATOR,
  },
  // A parity replay runs the same mutant on both sides, so the session's mode wiring is held by a session-level test instead.
  "r9-unread-runtime-unwired": {
    file: RUNTIME, old: "      readable: (mode) => claudeCodeReadsMode(mode, input.permissionModes),\n", new: "      readable: () => true,\n",
    test: "tests/planRestore.test.ts", pattern: "a session reads the modes",
  },
  "r9-unread-modes-unpassed": {
    file: "src/node/session/open.ts", old: "permissionModes: options.permissionModes(),\n    usageOrigin:", new: "permissionModes: [],\n    usageOrigin:",
    test: "tests/planRestore.test.ts", pattern: "a session reads the modes",
  },
  "r9-closing-runtime-unwired": {
    file: RUNTIME, old: "      closing: () => core.status !== 'open',\n", new: "      closing: () => false,\n",
    test: "tests/modeClose.test.ts", pattern: "once close began is refused, never written",
  },
  // Their tests moved to modeSettlement.test.ts; the patterns named nothing in modeController.test.ts.
  "r9-snapshot-reapply": {
    file: MODES, old: "      if (intent !== undefined && intent !== mode) void send(intent, 'reapply');\n", new: "",
    test: "tests/modeSettlement.test.ts", pattern: "has the intent written back, once",
  },
  "r9-closing-unchecked": {
    file: MODES, old: "    if (!input.writable() || (kind !== 'restore' && input.closing())) return Promise.resolve('closed');", new: "    if (!input.writable() || (kind !== 'restore' && false)) return Promise.resolve('closed');",
    test: "tests/modeSettlement.test.ts", pattern: "a selection and a plan turn are never written",
  },
  "r9-closing-reapply-as-restore": {
    file: MODES, old: "void send(intent, 'reapply');", new: "void send(intent, 'restore');",
    test: "tests/modeSettlement.test.ts", pattern: "an init frame naming another mode writes nothing back",
  },
  "r9-closing-plan-shortcut": {
    file: MODES, old: "      if (input.closing()) return Promise.resolve('closed');\n", new: "",
    test: "tests/modeSettlement.test.ts", pattern: "a selection and a plan turn are never written",
  },
  "r8-native-not-intent": {
    file: MODES, old: "    }\n    intent = mode;\n    override = undefined;", new: "    }\n    override = undefined;",
    test: "tests/modeSettlement.test.ts", pattern: "entered for itself",
  },
  "r9-unread-found-silent": {
    file: MODES, old: "      if (mode !== undefined && !input.readable(mode)) input.unreadable();\n", new: "",
    test: "tests/modeSettlement.test.ts", pattern: "found mode the provider does not read",
  },
  "r6l-variable-reference": {
    file: "src/node/credentialVariables.ts", old: "  const left = sensitive ? undefined : unexpanded(value);\n  if (left) {\n",
    new: "  const left = undefined as ReturnType<typeof unexpanded>;\n  if (left) {\n",
    test: "tests/authorizationSchemes.test.ts", pattern: "learns its default alone",
  },
  "c-header-length": {
    file: "src/node/credentialVariables.ts", old: "  if (!atFloor(whole)) return token;", new: "  if (!whole) return token;",
    test: "tests/credentialVariableTurns.test.ts", pattern: "flags, versions and trace ids",
  },
  "c-scheme-length": {
    file: "src/node/credentialVariables.ts", old: "  const token = parts && atFloor(parts[1]) ? [parts[1]] : [];", new: "  const token = parts ? [parts[1]] : [];",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
  "c-config-settings-env": {
    file: "src/node/credentialVariables.ts",
    old: "    const whole = kind === 'documented' ? resolved.trim() !== '' : atFloor(resolved);",
    new: "    const whole = kind === 'documented' ? false : atFloor(resolved);",
    test: "tests/configuredCredentials.test.ts", pattern: "learned at every scope",
  },
  "r8-stored-header-scheme": {
    file: "src/node/credentialVariables.ts", old: "  return [...(token && atFloor(token) ? [token] : []),\n", new: "  return [\n",
    test: "tests/ambientGoogleAzure.test.ts", pattern: "cached response",
  },
  // P2 8 wrapped these in the learned-value producers; each keeps its mechanism.
  "c-variable-floor": {
    file: "src/node/credentialVariables.ts",
    old: "  return kind === 'credential' && atFloor(value) ? learned(value) : undefined;",
    new: "  return kind === 'credential' ? learned(value) : undefined;",
    test: "tests/configuredCredentials.test.ts", pattern: "reference is learned wherever",
  },
  "r6l-url-query-names": {
    file: URLS,
    old: "    found.push(...claudeCodeLearnedForms(marked, (secret) => (secret === value ? [valueOf(pair), decoded(valueOf(pair)), ...asWritten] : [])));\n",
    new: "", test: "tests/configuredCredentialReferences.test.ts", pattern: "query parameters are judged by their names",
  },
  "r6l-url-password-decoded-only": {
    file: URLS, old: PASSWORD_FORMS, new: "  found.push(...password);",
    test: "tests/configuredCredentialReferences.test.ts", pattern: "query parameters are judged by their names",
  },
  "r6l-url-password-written": {
    file: URLS, old: "writtenPassword(text, url) ?? url.password, basic(url)]));", new: "url.password, basic(url)]));",
    test: "tests/configuredCredentialReferences.test.ts", pattern: "query parameters are judged by their names",
  },
  "r6l-url-password-basic": {
    file: URLS, old: "writtenPassword(text, url) ?? url.password, basic(url)]));", new: "writtenPassword(text, url) ?? url.password]));",
    test: "tests/configuredCredentialReferences.test.ts", pattern: "query parameters are judged by their names",
  },
  "r6l-url-password-app": {
    file: URLS, old: PASSWORD_FORMS, new: "  found.push(...password);", test: "tests/credentialVariables.test.ts", pattern: "reference syntax a header map",
  },
  "r6l-url-kept": {
    file: URLS, old: "      forms.push(...traced.forms);\n", new: "",
    test: "tests/configuredCredentialReferences.test.ts", pattern: "query parameters are judged by their names",
  },
  "r7-floor-removed": {
    file: "src/node/credentialVariables.ts",
    old: ".filter(atFloor));", new: ".filter((secret) => secret.trim() !== ''));",
    test: "tests/ambientCredentials.test.ts", pattern: "every profile in both shared files",
  },
  "r8-documented-url-password": {
    file: "src/node/environment.ts", old: "    ...claudeCodeDocumentedUrlPasswords(env),\n", new: "",
    test: "tests/environmentSources.test.ts", pattern: "at any length",
  },
  "r9-login-device-pem-unlearned": {
    file: "src/node/ambientClaudeLogin.ts",
    old: "    return [...claudeCodeLearnedForms([stored], () => pems.flatMap((pem) => [pem, pem.trim()]))];", new: "    return [stored];",
    test: "tests/ambientLogin.test.ts", pattern: "device-key file",
  },
  "r9-declared-blocks-dropped": {
    file: "src/node/ambientReader.ts",
    old: "    ...[...value.matchAll(ANY_BLOCK)].map((match) => match[0]), ...ambientPrivateKeys", new: "    ...ambientPrivateKeys",
    test: "tests/declaredSecrets.test.ts", pattern: "declared private key",
  },
  "r10-declared-passphrase-unused": {
    file: "src/node/ambientReader.ts", old: "forms(block, passphrases, locked))]))];", new: "forms(block, [], locked))]))];",
    test: "tests/declaredSecrets.test.ts", pattern: "declared encrypted key",
  },
  "r10-static-json-unescaped": {
    file: "src/node/environment.ts",
    old: "  return [...new Set(claudeCodeLearnedForms([...values], (value) => [JSON.stringify(value).slice(1, -1)]))];", new: "  return [...values];",
    test: "tests/declaredSecrets.test.ts", pattern: "JSON escapes",
  },
  "keys-opened-unlearned": {
    file: "src/node/keyUnlocking.ts",
    old: "          input.learn(claudeCodeOpenedKey(forms.flatMap((form) => [form, form.trim()])));",
    new: "          void forms;",
    test: "tests/keyUnlocking.test.ts", pattern: "of two keys",
  },
  "scheme-variables-skipped": {
    file: "src/node/credentialVariables.ts",
    old: "  return learnedAll([...new Set([...header, ...keyed, ...values, ...literal])]",
    new: "  return learnedAll([...new Set([...header, ...keyed, ...(header.length > 0 ? [] : values), ...literal])]",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
  "scheme-filter-api-key": {
    edits: [
      {
        file: "src/node/environment.ts",
        old: "  if (input.credentials !== 'harness-login' && input.credentials.apiKey) values.add(claudeCodeDeclaredSecret(input.credentials.apiKey));",
        new: `  if (input.credentials !== 'harness-login' && input.credentials.apiKey && !${SCHEME}.test(input.credentials.apiKey.trim())) values.add(claudeCodeDeclaredSecret(input.credentials.apiKey));`,
      },
      {
        file: "src/node/credentialVariables.ts",
        old: "  return CLAUDE_CODE_SIGN_IN_VARIABLES.flatMap((name) => { const value = env[name]; return value ? [learned(value)] : []; });",
        new: `  return CLAUDE_CODE_SIGN_IN_VARIABLES.flatMap((name) => { const value = env[name]; return value && !${SCHEME}.test(value.trim()) ? [learned(value)] : []; });`,
      },
    ],
    test: "tests/declaredSecrets.test.ts", pattern: "never filtered out of them",
  },
  "scheme-public-word-learned": {
    file: "src/node/credentialVariables.ts",
    old: ".filter((value) => value.trim() !== '' && !publicWord(value)))", new: ".filter((value) => value.trim() !== ''))",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
  "scheme-literal-public-word": {
    file: "src/node/credentialVariables.ts",
    old: "return learnedAll(literalSecrets(map, key, resolved).filter((value) => !publicWord(value)));",
    new: "return learnedAll(literalSecrets(map, key, resolved));",
    test: "tests/credentialVariables.test.ts", pattern: "header secrets fail closed",
  },
};

export const ROUND12 = [
  {
    id: "r12-enum-receipt-timed",
    file: MODES,
    old: "    const exited = entry.kind === 'restore' && input.closing() ? input.exited?.() : undefined;",
    new: "    const exited = undefined as Promise<void> | undefined;",
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-close-releases",
    file: RUNTIME,
    old: "    const restores = await core.modes.close(!opening);",
    new: "    const restores: readonly string[] = [];",
    ...ENUMERATOR,
  },
  {
    id: "r12-attempt-published-late",
    file: OWNER,
    old: ["    if (starts) {", "    const running = current;\n    input.begin();"],
    new: ["    input.begin();\n    if (starts) {", "    const running = current;"],
    // Nothing public runs synchronously inside the stop's listeners, so only the owner's own reentrant call shows the order.
    test: "tests/cleanupOwner.test.ts", pattern: "before its input is checked",
  },
  {
    id: "r12-deadline-inner",
    file: CLOSE_CYCLE,
    old: "      return owner.call(opening, caller);", new: "      return owner.attempt(opening);",
    ...ENUMERATOR,
  },
  { id: "r12-seal-unconditional", file: DISPOSAL, old: "        if (!owed) input.sealed?.();", new: "        input.sealed?.();", test: LEDGER, pattern: "does not seal" },
  {
    id: "r12-ledger-owed-outcome-ignored",
    file: "src/node/session/ledger.ts",
    old: "      const watched = work.then((value) => { if (owing(value)) owed.push(name); }, () => { owed.push(name); })",
    new: "      const watched = work.then(() => undefined, () => { owed.push(name); })",
    test: LEDGER, pattern: "a session close returning owed",
  },
  {
    id: "r12-owner-owed-false",
    file: PROCESS, old: "    owed: () => children.some((child) => !confirmedEnded.has(child)),", new: "    owed: () => false,",
    test: LEDGER, pattern: "late process",
  },
  {
    id: "r12-owner-exited-at-once",
    file: PROCESS,
    old: "    exited: () => Promise.all(children.map((child) => child.exited.then(() => undefined, () => undefined))).then(() => undefined),",
    new: "    exited: () => Promise.resolve(),",
    ...ENUMERATOR,
  },
  {
    id: "r12-registry-confirm-unshared",
    file: PROCESS, old: "        if (ended) confirmedEnded.add(harness);\n        return ended;", new: "        return ended;", ...ENUMERATOR,
  },
  { id: "r12-retire-restops-confirmed", file: PROCESS, old: "    if (confirmedEnded.has(harness)) return Promise.resolve(true);\n", new: "", ...ENUMERATOR },
  {
    id: "r12-extra-pass-skipped",
    file: DISPOSAL,
    old: "      if (ledger.pending().length === 0 && sessions.size === 0 && owedCloses.length > 0 && ledger.processes.size() === 0) {",
    new: "      if (false) {",
    ...ENUMERATOR,
  },
  {
    id: "r12-join-judged",
    file: DISPOSAL, old: "void ledger.owe('join', called.then(() => undefined, () => undefined));", new: "void ledger.owe('join', called);", ...ENUMERATOR,
  },
  {
    id: "r12-stop-reason-session-first",
    file: RUNTIME,
    old: "    if (reason instanceof ClaudeCodeProviderError) return reason;\n    if (stop) return stop;",
    new: "    if (stop) return stop;\n    if (reason instanceof ClaudeCodeProviderError) return reason;",
    ...ENUMERATOR,
  },
  {
    id: "r12-restore-unwritable-at-disposal",
    file: RUNTIME, old: "        && (!input.instance?.aborted || core.status === 'closing'),", new: "        && !input.instance?.aborted,", ...ENUMERATOR,
  },
  {
    id: "r12-receipt-takeover-dropped",
    file: MODES,
    old: "      if (exited) for (const entry of writes) if (entry.kind === 'restore' && entry.awaiting && !entry.decided) awaitExit(entry, exited);\n",
    new: "",
    test: LEDGER, pattern: "takes over a restore",
  },
  { id: "r12-receipt-exit-unsettled", file: MODES, old: "        for (const entry of writes) entry.answer ??= 'unanswered';\n", new: "", ...ENUMERATOR },
  {
    id: "r12-refusal-after-hand-back-lost",
    file: MODES, old: "        if (refusedByClaude(error)) return 'refused';\n", new: "", test: LEDGER, pattern: "own error answer during the hand-back",
  },
  { id: "r12-receipt-unowed", file: RUNTIME, old: "    void input.owe?.('receipt', core.modes.receipts());\n", new: "", ...ENUMERATOR },
  { id: "r12-outcome-without-exit", file: CLOSE_CYCLE, old: "    const ended = await handedBack;", new: "    const ended = true;", ...ENUMERATOR },
  {
    id: "r12-steer-abort-waits",
    file: RUNTIME, old: "      return claudeCodeCallerWait('steer', confirmed, signal,", new: "      return claudeCodeCallerWait('steer', confirmed, undefined,",
    test: "tests/sentWrites.test.ts", pattern: "aborts its wait for a sent steer",
  },
  {
    id: "r12-transport-refused",
    file: "src/node/session/sent.ts",
    old: "          if (claudeCodeRefusedByClaude(error)) resolve({ kind: 'refused', error });\n          else rejected?.();",
    new: "          resolve({ kind: 'refused', error });",
    test: "tests/sentWrites.test.ts", pattern: "fails in transport",
  },
  {
    id: "r12-later-result-dropped",
    file: "src/node/session/toolRouting.ts", old: "    if (!call) return;\n    if (call.results", new: "    return;\n    if (call.results",
    test: "tests/laterToolOutput.test.ts", pattern: "detached WebSearch",
  },
  {
    id: "r12-resend-republished",
    file: "src/node/session/toolRouting.ts", old: "    if (call.results.has(resultIdentity(block, result))) return context.report?.('claude_code_tool_result_replayed');\n", new: "",
    test: "tests/toolResultResend.test.ts", pattern: "exact tool result retransmission",
  },
  {
    id: "r12-background-result-dropped",
    file: "src/node/session/router.ts", old: "      deliverBackgroundToolResult(context, turn, scope, message);\n", new: "",
    test: "tests/laterToolOutput.test.ts", pattern: "background MCP",
  },
  {
    id: "r12-tool-unopened-at-start",
    file: "src/node/session/toolRouting.ts",
    old: "    startClaudeCodeTool(context, turn, scope, { ...block, input: nativeRecord(block.input), streamed: true });\n",
    new: "",
    test: "tests/streamedToolInput.test.ts", pattern: "keeps its item",
  },
  {
    id: "r12-tool-input-ungrown",
    file: "src/node/session/toolRouting.ts", old: "  tool.toolUse = { ...tool.toolUse, input };\n", new: "",
    test: "tests/streamedToolInput.test.ts", pattern: "keeps its item",
  },
  {
    id: "r12-frame-replay-undeduped",
    file: "src/node/session/router.ts",
    old: "      if (identity && terminalsOf(context).repeated(`assistant:${identity}`, message)) return context.report?.('claude_code_frame_replayed');\n",
    new: "",
    test: "tests/toolResultResend.test.ts", pattern: "assistant frame replayed",
  },
  {
    id: "r12-compaction-summary-generic",
    file: "src/node/ports/compaction.ts",
    old: "    const outputText = displayText(summary?.trim() ? summary : 'Claude Code compacted the conversation.', 'operation.output');",
    new: "    const outputText = displayText('Claude Code compacted the conversation.', 'operation.output');",
    test: "tests/portsCompaction.test.ts", pattern: "sends Claude's own /compact",
  },
  {
    id: "r12-auth-unregistered",
    file: "src/node/authentication/command.ts",
    old: "  const registered = group === undefined ? undefined : input.registry?.add(() => killClaudeCodeProcessGroup(group));",
    new: "  const registered = group === undefined ? undefined : undefined as ReturnType<ClaudeCodeProcessRegistry['add']> | undefined;",
    test: "tests/authenticationSignOut.test.ts", pattern: "stops waiting for a sign-out",
  },
  {
    id: "r12-auth-end-unconfirmed",
    file: "src/node/authentication/command.ts", old: "        registered?.ended(ended);\n", new: "",
    test: "tests/authenticationSignOut.test.ts", pattern: "stops waiting for a sign-out",
  },
  {
    id: "r12-sign-out-caller-waits",
    file: "src/node/authentication/index.ts",
    old: "      return claudeCodeCallerWait('sign_out', operation, signOutInput?.signal,",
    new: "      return claudeCodeCallerWait('sign_out', operation, undefined,",
    test: "tests/authenticationSignOut.test.ts", pattern: "stops waiting for a sign-out",
  },
  {
    id: "r12-sign-out-settle-unreported",
    file: "src/node/authentication/index.ts",
    old: "        reportLate, undefined, (result) => result.status);",
    new: "        () => undefined, undefined, (result) => result.status);",
    test: "tests/authenticationSignOut.test.ts", pattern: "stops waiting for a sign-out",
  },
  {
    id: "r12-steer-settle-unreported",
    file: RUNTIME, old: "'provider', { kind: 'unknown' }) }), settledLate, undefined, (settled) => settled.status,",
    new: "'provider', { kind: 'unknown' }) }), () => undefined, undefined, (settled) => settled.status,",
    test: "tests/sentWrites.test.ts", pattern: "aborts its wait for a sent steer",
  },
  {
    id: "r12-hooks-module-ignored",
    file: "src/node/configuredCredentials.ts",
    old: "    if (claudeCodePluginHooksUntraced(hooks, sensitive) || await claudeCodePluginHooksModule(path, place)) context.onUntraced?.(`plugin:${plugin}`);",
    new: "    if (claudeCodePluginHooksUntraced(hooks, sensitive)) context.onUntraced?.(`plugin:${plugin}`);",
    test: "tests/pluginEntries.test.ts", pattern: "hooks module",
  },
  {
    id: "r12-proposal-unrendered-at-whole-input",
    file: "src/node/session/toolRouting.ts", old: "      proposeFile(context, started);\n", new: "",
    test: "tests/credentialFieldDiffs.test.ts", pattern: "proposal and diff",
  },
  {
    id: "r12-unix-guard-off",
    file: "tests/support/netGuard.ts",
    old: "  if ('path' in target ? ownSocket(target.path) : loopback(target.host)) return",
    new: "  if ('path' in target || loopback(target.host)) return",
    test: "tests/netGuard.test.ts", pattern: "unix socket connection outside",
  },
  {
    id: "r12-unix-links-unfollowed",
    file: "tests/support/netGuard.ts",
    old: "  try { return depth < 40 ? leadsTo(resolve(directory, readlinkSync(named)), depth + 1) : named; } catch { return named; }",
    new: "  return named;",
    test: "tests/netGuard.test.ts", pattern: "unix socket connection outside",
  },
  {
    id: "r12-relay-holds-stdio",
    platform: "linux",
    file: "tests/support/confinement.ts",
    old: "  for (const [fd, flags] of [[0, 'r'], [1, 'w'], [2, 'w']]) { fs.closeSync(fd); fs.openSync('/dev/null', flags); }\n",
    new: "",
    test: "tests/confinementBinds.test.ts", pattern: "relayed Linux launch",
  },
  {
    id: "r12-sent-transport-answers",
    file: SENT, old: "          else rejected?.();", new: "          else resolve({ kind: 'unanswered' });",
    test: "tests/sentWrites.test.ts", pattern: "fails in transport",
  },
  {
    id: "r12-sent-exit-unobserved",
    file: SENT, old: "        void input.exited().then(() => resolve({ kind: 'unanswered' }));\n", new: "",
    test: "tests/sentCalls.test.ts", pattern: "never answers",
  },
  {
    id: "r12-caller-abort-ignored",
    file: SENT, old: "    signal?.addEventListener('abort', abandon, { once: true });\n", new: "",
    test: "tests/sentCalls.test.ts", pattern: "model selection whose caller aborts",
  },
  {
    id: "r12-caller-late-unreported",
    file: SENT, old: "    report(operation, shared.outcome);\n", new: "",
    test: "tests/sentCalls.test.ts", pattern: "model selection whose caller aborts",
  },
  {
    id: "r12-interrupt-caller-ignored",
    file: RUNTIME,
    old: "    return claudeCodeCallerWait('interrupt', wait, signal,",
    new: "    return claudeCodeCallerWait('interrupt', wait, undefined,",
    test: "tests/sentCalls.test.ts", pattern: "an interrupt whose caller aborts",
  },
  {
    id: "r12-mode-caller-ignored",
    file: "src/node/session/ports.ts",
    old: "          : await runtime.selectMode(target, signal);",
    new: "          : await runtime.selectMode(target);",
    test: "tests/sentCalls.test.ts", pattern: "permission-mode selection whose caller aborts",
  },
  {
    id: "r12-compact-abort-interrupts",
    file: "src/node/ports/compaction.ts", old: "      signal: beforeSend.signal,", new: "      signal: input.signal as AbortSignal,",
    test: "tests/portsCompaction.test.ts", pattern: "stops waiting once",
  },
  {
    id: "r12-close-joins-unanswerable",
    file: RUNTIME, old: "        noAnswer();\n        operations.delete(tracked);\n", new: "        noAnswer();\n",
    test: "tests/sentWrites.test.ts", pattern: "fails in transport",
  },
  {
    id: "r12-owner-arms-late",
    file: OWNER, old: ["    const wait = bounded && (starts || current) ? armClaudeCodeCleanupDeadline(input.deadlineMs()) : undefined;\n", "    input.begin();\n    if (running) input.admit?.(running);"], new: ["", "    input.begin();\n    const wait = bounded && running ? armClaudeCodeCleanupDeadline(input.deadlineMs()) : undefined;\n    if (running) input.admit?.(running);"],
    test: "tests/cleanupOwner.test.ts", pattern: "listeners count against it",
  },
  {
    id: "r12-owner-validates-joiners",
    file: OWNER, old: "    if (!current) {\n      signal?.throwIfAborted();\n      input.validate?.(call);\n    }",
    new: "    signal?.throwIfAborted();\n    input.validate?.(call);",
    test: "tests/cleanupOwner.test.ts", pattern: "before its input is checked",
  },
  {
    id: "r12-owner-failure-completed",
    file: OWNER, old: "        input.failed?.(error);\n        return CLAUDE_CODE_CLEANUP_OWED;", new: "        input.failed?.(error);\n        return CLAUDE_CODE_CLEANUP_COMPLETED;",
    test: "tests/cleanupOwner.test.ts", pattern: "failed or owed attempt is retried",
  },
  {
    id: "r12-reads-own-stop",
    file: "src/node/driver.ts", old: "processHost: options.processHost } : {}), instance: owner.signal,", new: "processHost: options.processHost } : {}), instance: new AbortController().signal,",
    test: "tests/abortSettlement.test.ts", pattern: "well before the read's own timeout",
  },
  {
    id: "r12-modes-exit-unread",
    file: RUNTIME, old: "      exited: observedExit,\n      // Close reported", new: "      exited: () => core.connection?.exited() ?? cycle.exited,\n      // Close reported",
    test: "tests/cleanupOwnerCensus.test.ts", pattern: "only at the observed exit",
  },
  {
    id: "r12-transport-write-settled",
    file: "src/node/session/sent.ts", old: "          else rejected?.();", new: "          else { rejected?.(); resolve({ kind: 'unanswered' }); }",
    test: "tests/sentWrites.test.ts", pattern: "fails in transport",
  },
  {
    id: "r12-d56-cut-inside",
    file: "src/node/credentialText.ts", old: "    return ended && inside(text) ? text.length : found;", new: "    return found;",
    test: "tests/credentialSettlement.test.ts", pattern: "a value that starts inside a key, at every point",
  },
  {
    id: "r12-d56-cut-inside-stream",
    file: "src/node/credentialText.ts", old: "    return ended && inside(text) ? text.length : found;", new: "    return ended && inside(text) && text.length === 0 ? text.length : found;",
    test: "tests/credentialStreamMessages.test.ts", pattern: "cut again before its end",
  },
  {
    id: "r12-repeat-start-merged",
    file: "src/node/mapping/content.ts", old: "        if (type === 'content_block_start') restart(streamMessageId, index);\n", new: "",
    test: "tests/repeatedEvents.test.ts", pattern: "repeated stream block start",
  },
  {
    id: "r12-repeat-tool-start-dropped",
    file: "src/node/session/toolRouting.ts", old: "  if (started && block.streamed === true) {", new: "  if (started && block.streamed === true) return;\n  if (started && block.streamed === false) {",
    test: "tests/repeatedEvents.test.ts", pattern: "repeated tool call start",
  },
  {
    id: "r12-repeat-result-by-text",
    file: "src/node/session/toolRouting.ts", old: "claudeCodeEventDigest([block.content ?? null, block.is_error === true, result ?? null])", new: "claudeCodeEventDigest([block.content ?? null])",
    test: "tests/repeatedEvents.test.ts", pattern: "another error flag",
  },
  {
    id: "r12-repeat-frame-by-identity",
    file: "src/node/session/router.ts", old: "repeated(`assistant:${identity}`, message)", new: "repeated(`assistant:${identity}`, identity)",
    test: "tests/repeatedEvents.test.ts", pattern: "changed one under the same identity",
  },
  {
    id: "r12-repeat-hook-dropped",
    file: "src/node/session/router.ts", old: "  if (completed || (message.subtype === 'hook_started' && scope.outputs.isOpen(itemId))) {", new: "  if (completed) return;\n  if (message.subtype === 'hook_started' && scope.outputs.isOpen(itemId)) {",
    test: "tests/repeatedEvents.test.ts", pattern: "hook started again",
  },
  {
    id: "r12-repeat-hook-response-kept",
    file: "src/node/session/router.ts", old: "  if (message.subtype === 'hook_response' && completed && piece.response === claudeCodeEventDigest(message)) {", new: "  if (message.subtype === 'hook_response' && completed && piece.response === undefined) {",
    test: "tests/repeatedEvents.test.ts", pattern: "hook's identical response",
  },
  {
    id: "r12-repeat-run-dropped",
    file: "src/node/mapping/collaboration.ts", old: "            return update(run, { status: 'running' });\n          }\n          return start(", new: "            return update(run, { status: 'running' });\n          }\n          if (runId !== undefined && run?.runId === runId) return undefined;\n          return start(",
    test: "tests/repeatedEvents.test.ts", pattern: "subagent run started again",
  },
  {
    id: "r12-floor-counts-references",
    file: "src/node/credentialVariables.ts", old: "const atFloor = (text: string) => literalText(text).length >= CREDENTIAL_LENGTH;", new: "const atFloor = (text: string) => text.trim().length >= CREDENTIAL_LENGTH;",
    test: "tests/authorizationSchemes.test.ts", pattern: "references and whitespace alone",
  },
  {
    id: "r12-reference-word-learned",
    file: "src/node/credentialVariables.ts", old: "  return reference ? own : [word, ...own];", new: "  return [word, ...own];",
    test: "tests/authorizationSchemes.test.ts", pattern: "references and whitespace alone",
  },
  {
    id: "r12-trace-pid-unpadded",
    file: "tests/support/claudeTrace.ts", old: "export const CLAUDE_TRACE_SYSCALL = /^\\s*(\\d+)", new: "export const CLAUDE_TRACE_SYSCALL = /^(\\d+)",
    test: "tests/emptyParses.test.ts", pattern: "padding of its PID column",
  },
  {
    id: "r12-trace-accept-attempt",
    file: "tests/support/claudeTrace.ts", old: "result === undefined ? 'open-attempt' : 'open'", new: "'open'",
    test: "tests/emptyParses.test.ts", pattern: "successful file opens",
  },
  {
    id: "r12-trace-drop-resume",
    file: "tests/support/claudeTrace.ts", old: " + resume[3]!;", new: ";",
    test: "tests/emptyParses.test.ts", pattern: "successful file opens",
  },
  {
    id: "r12-sweep-empty-passes",
    file: "tests/support/claudeSweep.ts", old: "  if (modules.length === 0 || variables.size === 0 || paths.size === 0) {", new: "  if (false) {",
    test: "tests/emptyParses.test.ts", pattern: "read nothing fail",
  },
  {
    id: "r12-enum-close-releases",
    file: RUNTIME, old: "    const restores = await core.modes.close(!opening);", new: "    const restores: readonly string[] = [];",
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-owner-dispose-snapshot",
    edits: [{"file":"src/node/session/disposal.ts","old":["          closeEach();\n          await Promise.race([...pending, ledger.changed()]);","pending.length > 0 || sessions.size > 0; pending = ledger.pending())","      if (ledger.pending().length === 0 && sessions.size === 0) {\n        reclose"],"new":["          await Promise.race([...pending, ledger.changed()]);","pending.length > 0; pending = ledger.pending())","      if (ledger.pending().length === 0) {\n        reclose"]}],
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-dispose-stops-after-joins",
    edits: [{"file":"src/node/session/disposal.ts","old":"      await Promise.all([work, ledger.processes.settled({ during: work, unconfirmed: input.unconfirmed })]);","new":"      await work.then(() => ledger.processes.settled({ during: work, unconfirmed: input.unconfirmed }));"}],
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-owner-cleanup-always-completed",
    edits: [{"file":"src/node/session/closeCycle.ts","old":"    return (await steps) && ended && !input.owed() ? CLAUDE_CODE_CLEANUP_COMPLETED : CLAUDE_CODE_CLEANUP_OWED;","new":"    return CLAUDE_CODE_CLEANUP_COMPLETED;"}],
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-owner-query-closed-first",
    edits: [{"file":"src/node/session/native.ts","old":"      queue.close();\n      const retired = processes.close();\n","new":"      queue.close();\n      closeOwned();\n      const retired = processes.close();\n"}],
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-r11-exited-at-return",
    edits: [{"file":"src/node/session/runtime.ts","old":"    exited: () => core.connection?.exited() ?? Promise.resolve(),","new":"    exited: () => cycle.exited,"}],
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-r11-census-hand-back-unawaited",
    edits: [{"file":"src/node/session/closeCycle.ts","old":"    await input.within(handedBack);\n","new":""}],
    ...ENUMERATOR,
  },
  {
    id: "r12-enum-r12-ledger-owed-outcome-ignored",
    edits: [{"file":"src/node/session/ledger.ts","old":"      const watched = work.then((value) => { if (owing(value)) owed.push(name); }, () => { owed.push(name); })","new":"      const watched = work.then(() => undefined, () => { owed.push(name); })"}],
    ...ENUMERATOR,
  },
  {
    id: "r12-close-kept-share-none",
    file: RUNTIME, old: "const CLAUDE_CODE_CLOSE_KEPT_SHARE = 0.25;", new: "const CLAUDE_CODE_CLOSE_KEPT_SHARE = 0;",
    test: "tests/requestsDialogs.test.ts", pattern: "never ends still leaves close time",
  },
  {
    id: "r12-display-altered-not-accumulated",
    file: "src/node/session/toolRouting.ts",
    old: "  tool.displayAltered = [...new Set([...(tool.displayAltered ?? []), ...claudeCodeToolDisplayAltered(tool.toolUse)])];\n", new: "",
    test: "tests/requestsDisplay.test.ts", pattern: "a Bash approval marks each omitted subject item field",
  },
  {
    id: "r12-authorization-any-scheme",
    file: "src/node/credentialVariables.ts", old: "const AUTHORIZATION_SCHEME = new RegExp(`^\\\\s*(${GENUINE_SCHEMES}|\\\\S{1,7})\\\\s+(\\\\S(?:.*\\\\S)?)\\\\s*$`, 'iu');", new: "const AUTHORIZATION_SCHEME = /^\\s*(\\S+)\\s+(\\S(?:.*\\S)?)\\s*$/u;",
    test: "tests/authorizationSchemes.test.ts", pattern: "long first word",
  },
  {
    id: "r12-authorization-word-unlearned",
    file: "src/node/credentialVariables.ts",
    old: "  return reference ? own : [word, ...own];", new: "  return own;",
    test: "tests/authorizationSchemes.test.ts", pattern: "long first word",
  },
];

/** Every point as round 12 runs it: an earlier one re-anchored, and the old enumerator's test name moved to the new one's. */
export function round12(point) {
  const moved = REANCHORED[point.id];
  if (moved) return { id: point.id, ...moved };
  return point.test === ENUMERATOR.test && point.pattern === "every interleaving" ? { ...point, pattern: ENUMERATOR.pattern } : point;
}
