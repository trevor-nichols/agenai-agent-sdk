# Changelog

All notable changes to the coordinated AgenAI Agent SDK package set are recorded here. Releases
`0.4.0` through `0.4.3` use the three core packages and four optional packages (orchestration, ACP
transport, ACP provider and ACP registry). Release `0.4.4` adds optional history, neutral sandbox contracts
and a local Docker backend, for ten coordinated packages. Release `0.4.14` adds four controlled provider
packages, for fourteen. Release `0.5.0` replaces the controlled providers with `@agen-ai/provider-kit`,
`@agen-ai/agent-host` and five native harness providers, for seventeen coordinated packages.

## 0.5.5 - Pending

The [0.5.5 upgrade guide](UPGRADING-TO-0.5.5.md) covers the new opt-in Local session
factories. Upgrade the installed family together. The seventeen packages retain Agent
Protocol V14, sandbox recovery v3 and the existing provider peer ranges.

- Discover the native menu for a specific workspace, review one proposal and authorize
  one text input. Require selected observations before input or reject the combination.
- Choose an explicit native Codex sandbox for a fresh workspace. A clean new directory
  can use workspace-write without adding a project trust entry.
  Check model and mode eligibility before selecting reasoning, verbosity and tool preferences.
- Select a complete Cursor Local model variant. Where offered, set post-call limits,
  route tool approvals and MCP challenges to the host, or opt into cancellation by signal.
- Choose Claude Code settings sources and extensions for the funding route. Check
  compaction settings, permission mode and sandbox readiness at startup.
- Approve a separate output schema for a Claude Code session or an eligible Cursor turn.
  Check the structured result independently of the native outcome.
- Keep Grok Build reservations by default or authorize a verified provider-assigned ID.
  Verify an explicit compaction threshold on the owned session. Suppress process updates
  only for explicitly authorized isolated discovery and the matching Trial.
- Select a listed Codex profile with a verified built-in parent. Choose Claude settings
  and MCP transports separately, then check the requested rule and hook listings.
- Use typed Grok inventory filters, register private native sources or require a
  host-verified sandbox profile on the discovery and Trial processes.
- Replay provider receipts offline. Delivery, native outcome, mismatches and cleanup
  remain independent. Existing Codex and Cursor v1 selection readers keep their contracts.
- A focused installed-consumer profile checks the four providers against the coordinated
  archives. It runs local fixtures and makes no model requests.

## 0.5.4

The seventeen packages keep Agent Protocol V14, sandbox recovery v3 and the existing
native SDK peer ranges. See [Upgrading to 0.5.4](UPGRADING-TO-0.5.4.md).

- The ordinary Codex driver keeps its defaults. Hosts can independently limit masking
  discovery to declared inputs, deliver explicit keys only through native stdio login
  or request a primary turn selection report.
- `createVerifiedCodexProvider` combines those options with fresh discovery and checks
  the approved account, route, model and effort on the executing connection. Missing
  ChatGPT workspace evidence or an unverified key destination stops admission. A
  verified connection must also report the approved Codex home before login. Losing
  the connection before native turn completion retires the session approval.
- Opting into the report replaces the native completion attachment on `turn.completed`.
  `parseCodexTurnSelection` reads the saved evidence offline. A mismatch, reroute,
  conflict or missing observation leaves the native outcome intact.

## 0.5.3

Upgrade the seventeen packages together. Agent Protocol V14 and sandbox recovery v3 remain
unchanged. See [Upgrading to 0.5.3](UPGRADING-TO-0.5.3.md).

- Local agent hosts can discover login methods and start a selected method. Existing flow-only
  calls still work for an unambiguous choice or a native default.
- Added opt-in Docker account storage and a [Codex device qualification](examples/sandbox/native-auth/README.md)
  on Linux x64. Other guest login paths remain unqualified.
- The five sandbox task examples now require explicit keys. Copied examples that import sessions
  need [migration](examples/sandbox/authentication.md#migrate-copied-recipes). The live Grok account
  catalog reports unavailable until it can verify an account inside the guest. Local native sign-in
  and the generic Node file helpers remain available.
- Claude Code omits log paths from the untraced configuration warning. The warning can
  appear before credentials embedded in those paths are known to the provider.
- OpenCode refreshes account and model state after authentication changes. Delayed reads
  and sign-out retries respect newer account choices. Canceled and expired login attempts
  retain their original outcomes during method discovery.
- Docker account recovery preserves cleanup evidence after interrupted journal writes and
  distinguishes an unsent create from one whose outcome is uncertain.

## 0.5.2 - 2026-12-18

This release keeps all seventeen packages on Agent Protocol V14. See
[Upgrading to 0.5.2](UPGRADING-TO-0.5.2.md) for event handling and the scope of testing.

- Claude Code now reports a five-hour stop as a failed `turn.completed` with
  `claude_code_five_hour_line_reached`. A recognized usage-limit wait emits
  `runtime.retrying` with `claude_code_usage_limit_retry`. Both use `rate_limited`.
  Claude owns retries. An inconsistent retry maximum no longer hides the event.
- A potential `customHeadersHelper` command now triggers the existing
  `claude_code_configuration_untraced` warning when its rotating values could escape
  masking. The provider also masks additional environment credentials.
- The independent readiness advisories now use Claude Agent SDK 0.3.351 and Claude Code
  2.1.351, the pair used for recordings and checks on Linux x64 (glibc), Node.js 24.18.0.
  The SDK peer remains `>=0.3.328` and public samples remain `claude-code-2.1.328`.

## 0.5.1 - 2026-12-14

This patch keeps all seventeen packages on Agent Protocol V14. Upgrade the installed family together.
See [Upgrading to 0.5.1](UPGRADING-TO-0.5.1.md).

- Cursor hosts can opt into `credentialDiscovery: 'declared-only'` to skip adapter credential-store
  reads and project scans. The SDK still owns its native login and settings. Ambient discovery
  remains the default and offers broader masking.
- Cursor now attaches the original SDK run's model selection to ordinary `turn.completed` outputs.
  Use `parseCursorRunSelection` to distinguish a reported selection, conflicting observations and
  unavailable evidence. Full outputs may contain native identifiers and model parameters.
  Event-only consumers keep the same events.

## 0.5.0 - 2026-12-11

Coordinated seventeen-package release, published under npm `beta` and `latest`; see the
[v0.5.0 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.5.0).

- Coordinated release of 17 packages: the ten retained packages, `@agen-ai/provider-kit`,
  `@agen-ai/agent-host` and five native harness providers (`@agen-ai/provider-codex`,
  `@agen-ai/provider-grok-build`, `@agen-ai/provider-opencode`, `@agen-ai/provider-cursor` and
  `@agen-ai/provider-claude-code`). Every manifest declares `0.5.0`. Six of the names are new:
  `@agen-ai/provider-kit`, `@agen-ai/agent-host`, `@agen-ai/provider-codex`, `@agen-ai/provider-grok-build`,
  `@agen-ai/provider-cursor` and `@agen-ai/provider-claude-code`. `@agen-ai/provider-opencode` keeps its name with
  the native design, and the controlled `@agen-ai/provider-claude`, `@agen-ai/provider-grok` and
  `@agen-ai/provider-tools` are not part of this release. [RELEASING.md](RELEASING.md) lists the publication order,
  and [UPGRADING-TO-0.5.0.md](UPGRADING-TO-0.5.0.md) tells existing users what to change.
- New guides: [getting started](docs/getting-started.md) (from an offline run of `examples/run-session.ts` to a
  real turn, with both sign-in routes), one guide per harness in [docs/harnesses](docs/harnesses/), and
  [troubleshooting](docs/troubleshooting.md) with every reason code. The
  [provider capability matrix](docs/provider-capabilities.md) is generated from the `ProviderDescription` each
  provider's root entry exports: `pnpm docs:capabilities` writes it, and `pnpm check:capabilities`, which runs in
  `pnpm check` after the build, fails when the matrix is stale or has a gap. Each description is checked against
  `ProviderDescription` and its exported capabilities against the protocol's own parser, so a field that breaks
  either contract is a gap even when every row has a value: for example a missing `displayName`, an unknown harness
  kind or an invented login flow. The capabilities are read once and every capability row shows the parser's own
  result, so capabilities the parser rejects leave those rows empty. Keys or login flows that disagree, two packages
  claiming one provider key, and a row that renders no visible value are gaps too. The matrix adds its own policy on
  top of the types: provider text is well-formed, has a visible character, and has no control or format character,
  no Unicode noncharacter, no leading or trailing whitespace and no run of whitespace (the blank Braille pattern
  counts as whitespace), and does not read as the "not exported" placeholder once invisible characters are dropped;
  a platform or login flow listed twice is an authoring error; and a description field beyond `ProviderDescription`
  is a gap, since the matrix would silently leave it out. Provider text is written with every character that could
  mean something to Markdown or HTML as a numeric entity, so each cell shows exactly the text the provider declared.
  Every `:`, `@` and word-initial `www.` outside a code span is an entity too, so renderers that find links in the
  Markdown source show a URL as plain text. Renderers that find links after decoding entities may make it clickable;
  the visible text stays the same.
- Each native provider's root entry exports a frozen `ProviderDescription`: `CODEX_PROVIDER_DESCRIPTION`,
  `GROK_BUILD_PROVIDER_DESCRIPTION`, `OPENCODE_PROVIDER_DESCRIPTION`, `CURSOR_PROVIDER_DESCRIPTION` and
  `CLAUDE_CODE_PROVIDER_DESCRIPTION`. Each names the harness and how to install it, the supported platforms (macOS
  and Linux), the API-key variables, the harness's own logins and other documented credentials, the release the
  tests were recorded against (never a requirement) and the capabilities with default options, so an application
  can read them without starting a harness. Cursor's and Claude Code's root entries also export
  `createCursorCapabilities` and `createClaudeCodeCapabilities`, which take an optional
  `{ credentials?: 'harness-login' | 'api-key' }` like `createCodexCapabilities` and default to the harness's own
  login. Claude Code's root also exports the `ClaudeCodeProviderDescription` and
  `CreateClaudeCodeCapabilitiesInput` types.
- Add `@agen-ai/provider-kit`, shared helpers for provider authors. The root entry has cancellation and cleanup
  scopes, bounded queues and subscriptions, session bindings, the event factory, select configuration fields,
  version advisories and the `ProviderDescription`, display policy and diagnostic types. `./node` adds harness
  executable discovery, child environments, POSIX process groups, canonical JSON, local image verification,
  Markdown plan artifacts, the publication boundary and `createRedactingDisplayPolicy()`, the policy
  applications pass to a provider's `displayPolicy` before showing harness text to other people. `./testing`
  has the publication fuzz fixtures and `readLiveSmokeSettings`; without `apiKeyVariables`, it looks for the
  variable names each provider's description lists for its API-key route. Four helpers no provider used (bounded
  diagnostics, bounded command probes, approval option mapping and elicitation field projection) were removed
  before the package's first release.
- `@agen-ai/agent-history` accepts any installed harness or harness SDK version. Its exact version and
  executable or SDK hash identities are gone, it reports the version it detects, and its harness SDK peer
  and development dependencies are open ranges (`@anthropic-ai/claude-agent-sdk >=0.3.306`,
  `@cursor/sdk >=1.0.40`, `@opencode/client >=2.1.2`).
- Codex restore in `@agen-ai/agent-history` now declares possible descendant effects because Codex
  0.167.0 and later also attempt to restore spawned descendants after the selected thread. Existing
  callers must accept `descendants: 'descendants'` even on older Codex releases. Parent-only acceptance
  returns `effects_not_accepted` before dispatch.
- Examples no longer pin a harness version, compare a reported version or hash, or disable a native
  feature. `examples/agent-host/fake-session.ts` (`pnpm examples:agent-host`) runs the runtime's fake
  provider through `@agen-ai/agent-host` with both sign-in routes, including a login flow and its cancel. The
  controlled providers' examples were removed with those packages.
- `@agen-ai/provider-acp` settles held approvals natively on cancellation. When a turn's cancellation is
  confirmed, the provider publishes `request.unavailable` for each approval it still holds before it ends the
  item, matching ACP, whose client answers every pending permission request with its native cancel when it
  cancels a turn. An answer to an approval or form sent after a confirmed cancellation receives the existing
  refusal (`rejected`, unavailable) on that canceled turn instead of throwing and fencing the session; a turn
  that failed still throws.
- A session's `close()` and the provider registry's `dispose()` in `@agen-ai/agent-runtime` resolve to an
  `AgentCleanupOutcome`: `undefined` once cleanup completed, or `{ kind: "cleanup_owed", owed }` when they returned
  by their deadline with native work still owed. That work continues, and a later call of the same close or disposal
  drives it again. Pass the outcome to `requireAgentCleanupComplete` where cleanup must complete. A callback typed
  `() => Promise<void>` needs `async () => { await registry.dispose(); }`.
- Agent Protocol V14 adds `finalContent` to terminal `item.completed` snapshots. Display it as
  the item's final value when the harness returns a divergent snapshot. Live `content.delta` events
  remain available as history, and an extending snapshot sends only its suffix. Entries are ordered
  by stream, native part number and zero-based chunk index. Each entry follows the protocol text
  chunk limit, and an item can carry up to 1 MiB of UTF-8 final text across 1,024 chunks. Codex
  marks truncation with an ellipsis and a warning. Older strict validators reject this field.
  Update your Agent Protocol schema with this release.
- Exhaustive consumers of `AgentTurnSteeringResult`, `AgentHostSteeringResult` and
  `DelegationSendReceipt` must handle `accepted`. Dispatch is confirmed and native consumption is
  pending. Keep reading the turn. Retrying with the same orchestration operation ID retrieves the
  receipt without replaying the input. An interrupt acknowledgement leaves a live prompt answerable
  until native withdrawal or turn settlement.
- Hosts can observe native turn output settlement with `getAgentProviderNativeTurnOutputEnd` from
  `@agen-ai/agent-runtime`. Pass the exact execution from the same runtime instance. Copies,
  wrappers and provider-created executions return `undefined`. An abort before entry leaves the
  promise pending. It resolves on normal exhaustion, a successful `return()` that ends a
  still-suspended iterator, or confirmed session closure. A rejected read or a return after that
  rejection supplies no settlement evidence.
- Add `@agen-ai/provider-claude-code`, which runs Claude Code through Anthropic's Claude Agent SDK
  (an open `>=0.3.328` peer) as Anthropic ships it: native tools, subagents, skills, hooks, plugins,
  MCP, settings files, memory and web stay on, and nothing disables them. It maps Claude Code's
  tools, approvals (with Claude's own remembered rules), `AskUserQuestion`, MCP elicitation, plan
  approvals with Claude's own rows, user dialogs, subagents with their own attributed items,
  steering confirmed by Claude's lifecycle frames, resume and native fork, structured output,
  images, compaction, context usage, account quota, environment reads, a configuration catalog
  before any session and two-view usage into Agent Protocol V14, with API-key and Claude Code login
  routes, the terminal login flow and native sign-out. Claude Code runs in its own process group,
  launched exactly as the SDK asks, so a close ends everything it started. It reads every frame
  Claude Code writes as soon as the SDK decodes it and publishes only as fast as the application
  reads the turn (`limits.outputCapacity` and `limits.idleCapacity`), so nothing is dropped, a close
  publishes every frame already written, a prompt opens on its own tool's item however long the
  application takes, and every tool's result text reaches the tool's item. The credentials it hands
  Claude Code, and secrets the application declares in `extraSecretValues` (whole, and each PEM block
  and private key form derived from one, an encrypted key's decrypted forms when its passphrase is protected
  too, its passphrase tried in a worker thread once the reads have learned, under its own bound, a turn warning while one is pending),
  each also as JSON escapes it, are replaced before every public boundary, each bounded field settled whole and then fitted within its bound; a display
  policy, a protocol bound or a credential never answers, refuses or drops a native prompt, and a
  credential never ends a turn: machine identifiers (Claude's session and message ids, fork anchors,
  model and option ids) pass verbatim, and only an optional one equal to a protected value is left
  out, with a content-free warning. It also learns the credentials in the configuration Claude Code
  reports it loaded (`getSettings` and `mcpServerStatus`, plus the definitions those reports leave
  out), evaluated as Claude Code expands it at every site it expands (MCP servers from every source a
  plugin manifest names, local MCP bundles, HTTP hook headers, plugin LSP servers and monitors), names
  Claude blanks included, against the environment it hands Claude with the global config's legacy `env`
  and the settings `env` over it (where Claude Code 2.1.332's expansion registry takes its values), each
  value judged by the same value rules, in one module every learning path reads (stores' named fields, stored headers and the launch
  environment included, a nested default, an alternate and a message each a literal of its own), by its variable's name (and a map
  entry, a URL's query parameters included, by its key),
  a value that is only reference syntax Claude passes as written (`${NAME}`, its default and shell forms,
  a bare upper-case `$NAME`, after a genuine scheme word or alone; under `Authorization` and `Proxy-Authorization` a first word is a
  scheme only when it is a genuine scheme's or shorter than 8 characters, so `SharedKey ${X}` and a long literal before a reference are
  protected whole, with the long word learned on its own; the floor counts only literal text, never a reference's spelling nor the
  whitespace beside it, so references and whitespace alone learn nothing), and the `${env.NAME}` it never expands,
  never learned, while a non-empty default is judged as the literal it is, read
  before Claude starts and before each prompt under one budget per opening or turn start,
  `limits.credentialReadMs` (default 3,000) of waiting on those reads, Claude's own start never
  drawn on; nothing published and no control waits for it. It also
  reads the ambient stores Claude and its bundled cloud libraries read, found by a sweep of every
  variable and path the binary reads and checked by a run-time trace of the files it opens (AWS's shared files and sign-in caches, Google's
  application-default files, Azure's certificate and token files, the Anthropic profile store and
  its federation token cache, Claude's own session token files and its mTLS key, the OTLP exporters'
  header maps and client keys, a self-hosted runner's environment keys and the proof a session token
  makes for its model socket, and Claude's own sign-in stores, `.credentials.json` with 2.1.332's
  organization sign-in, the device-key file and a host's credentials file), and learns every entry each holds at 8 characters or more,
  whichever Claude would select, by its credential fields as the writers define them, never its
  configuration, a field not yet classified, or a configuration value shaped deeper than its kind, learned at the floor (a PEM file as its private-key blocks and their PKCS#8 and PKCS#1 or SEC1 forms, never its certificates;
  a JSON store's value also as the file writes it, a store or skill also through a symbolic link); a
  URL variable is judged only when Claude or a bundled library sends its userinfo or query. A value in an MCP server's or an HTTP hook's
  URL is protected in every text Claude builds from it, each unit it supplies (an escape, a punycode
  label, an address, a port) masked whole. A plugin's marketplace entry is read as its manifest
  where it has no `plugin.json`. Readiness reports
  `outputProtection` incomplete (`claude_code_configuration_untraced`), and the session's first turn
  warns, when a value it cannot learn reaches Claude: a plugin option Claude Code keeps in the
  system's secure store in a stdio server's `env`, an LSP server or a plugin's command hooks, a plugin's
  hooks module (what its `$.env.set` gives Claude's expander), a `headersHelper`'s output, a hook or MCP server a skill or agent declares, an MCP bundle at a URL,
  a reported server whose definition it cannot read, a credential a program prints or a service
  mints (an organization's helper token included, wherever the settings Claude reads or reports turn on its
  organization sign-in), or, on macOS, Claude's keychain, which it never reads, wherever the session may use it (Claude's
  sign-in, a claude.ai connector or an SSE or HTTP MCP server Claude signs in to, a plugin's sensitive
  option), or a running IDE Claude may connect to, a process the provider never started. One owner per session makes every native write and its one close: a controller writes Claude's permission mode in order, as the mode
  Claude applies (`manual` is `default`), and accounts for a mode the member chooses in Claude's own dialog without sending a setter;
  each write, model and effort included, is handed to the SDK in the step that checks the session may still write. A write is settled
  by the mode Claude shows (its report, a later write's report first, an init frame, or its answer when Claude already showed that
  mode): a selection completes only then, returns `accepted` when nothing shows within the interrupt grace, and becomes the intent only
  once Claude applied it; a refused or overtaken one changes nothing. A plan turn's prompt goes out only while Claude shows plan mode
  and the turn holds it; its end, cancel or close writes back the member's intent once every selection is decided, counts it restored
  only once Claude shows it, and a restore still waiting at its grace is revoked, never sent later. Once close begins nothing but close's
  own restore is written, a plan approval's mode change is refused, a write sent before it is still settled within close's one deadline
  (whose last quarter the running turn's interrupt leaves to the teardown, the restore and the hand-back; every close and disposal is
  built on one cleanup owner, which joins before it validates, arms each call's deadline before it publishes the attempt and runs the
  stop's listeners only after; a request is settled unanswered only at Claude Code's observed exit, its stdout read to the end),
  and close returns by then while Claude Code's own shutdown goes on with its normal grace, still owned, any group not confirmed ended
  (or launched after close) reported, and the SDK's query closed only after Claude Code exits, so a request already sent is answered
  rather than rejected; an opening is joined by the instance's dispose and rejects only once its Claude Code has ended, and dispose closes
  every session still open and waits for every Claude Code process the instance started until its group is confirmed ended, stopping
  again one whose stop could not be confirmed. A stop that could not be confirmed stays owed: the session's next close, or a later
  dispose, stops it again. Dispose starts every stop, join and read at once and returns by its own deadline (the interrupt grace,
  Claude Code's whole end of 7 s and a second), whatever a read or a callback waits on; stops still running then go on owned, and a
  group that survives them is reported; dispose also joins every close still running, a session's later close included, treats a
  failed step as owed work rather than an early end, seals only once nothing is pending, and a dispose called while one runs joins it.
  Close and dispose publish their attempt before anything that can call them again runs, race their own deadline as their outermost
  step (dispose's is `limits.disposeTimeoutMs`), and settle on one ledger of owed work per instance, a `claude auth` command's process
  group included; disposal writes a plan turn's restore before it stops the turn's Claude Code.
  A call refused because the session stopped reports the session's stop itself (its close, Claude Code's end or the instance's dispose). A mode write
  is refused only by Claude's own error answer, never by a lost stream or a timed-out request. A plan turn's restore still undecided when
  close returns keeps its receipt open until Claude answers or Claude Code's exit is observed, never a timer, its settlement reported (`claude_code_mode_restored_after_close`, `claude_code_mode_restore_ended_unconfirmed`). A
  session's `close` and the instance's `dispose` resolve with `{ cleanup: 'completed' | 'owed' }`. A resume or branch of a conversation
  whose session is still closing starts its Claude Code once the old one's end is observed, waiting for nothing else. Claude Code 2.1.332
  runs beside 2.1.328, the census of each release kept apart. A mode Claude names that none of its choices applies is kept as named and reported, never written
  over, and a plan turn is refused rather than entered from it or from a mode none of Claude's own choices applies. A turn's context-usage sample waits at most `limits.contextUsageReadMs` (default 5,000), and each of
  Claude's short commands (`--version`, `--help`, `auth help login`, `auth status`) at most
  `limits.probeTimeoutMs` (default 10,000); every timer limit is at most Node's 2,147,483,647 ms. A member's prompt and steering carry `origin: { kind: 'human' }`.
  A tool item opens when Claude starts streaming the call, so a turn cut short keeps it, failed, with the input received; a result
  Claude delivers after the call's item closed (a detached web call's, a background MCP task's resource links) or with changed text
  publishes under the call as a result of its own; only an identical repeat of a terminal event is dropped, a changed one is published,
  and a repeated start opens a separate piece. A value Claude continues from inside a protected value and cuts again before it ends is
  replaced when it holds half of it. Compaction's result carries Claude's own summary. A caller
  that stops waiting for a call it sent (a setting, an interrupt, steering, compaction, a subagent's stop, a sign-out) is answered at
  once; the call goes on, owned, and its outcome is reported once. Every control request goes through one primitive that settles it
  only by Claude's answer or Claude Code's observed exit, never a closed pipe.
  `./testing` ships the scripted SDK and recorded Claude Code 2.1.328 fixtures.
  Its scripted `claude` (`writeScriptedClaudeCodeExecutable`), in peer mode, answers an initialize request that carries
  external MCP servers with `mcp_servers_applied: true`, as 2.1.328 does, so Agent SDK 0.3.333 and later, which send
  them there by default, start against it; recorded-frame playback keeps its recorded answers.
- Remove `@agen-ai/provider-grok`, `@agen-ai/provider-claude`, `@agen-ai/provider-opencode`
  and `@agen-ai/provider-tools` from source, examples, qualification tooling and the release inventory.
- Remove `protocolDialect` and `NodeAcpProtocolDialectSelection` from `@agen-ai/provider-acp/node`.
  This breaks callers of the controlled Grok composition; generic ACP mappings are unchanged.
- Retain approval-policy and usage contracts, sandbox packages and private Hostd adapters.
  The removed controlled drivers' approval-policy and token-usage mappings are retired; the generic ACP
  provider reports normalized approval-policy selection and token usage as unsupported.
- Require native harness fidelity: preserve native tools/features, report unsupported capabilities,
  and keep custom tools additive and isolation optional.
- `@agen-ai/agent-runtime` output validation admits `mcp_tool_call` items without the
  `integrations` capability, which now describes caller-managed integrations only; a harness's own
  MCP servers report their calls as MCP items.
- Add the in-process `@agen-ai/provider-cursor` driver for Cursor's local SDK. It
  supports native browser login and API keys, keeps Cursor's settings and tools,
  and emits normalized tool, subagent, plan, compaction and token-usage events.
  It detects the installed SDK at run time and is recorded against SDK 1.4.2 and
  1.5.2, including 1.5's API-key variables, inline MCP OAuth store and streamed
  shell-call output.
- `@agen-ai/agent-runtime` keeps collaboration control snapshots separate from
  stream validation. Inspecting or stopping a child while the reader is paused
  preserves unread collaboration updates and the turn's terminal output.
  Spawn admits the node to the graph while its first stream event sets its
  stream timestamp and lifecycle. Capacity checks use the native creation
  and terminal times of control observations when admitting queued events.
  Stream order decides whether a slot has already freed at equal timestamps.
- The runtime contains async rejections from `onBindingCreated` and
  `onProviderExecutionStarted` and reports them on
  `agen-ai:agent-runtime:acknowledgement-observer`. Synchronous throws retain
  their binding cleanup and execution admission semantics.
- `runAgentProviderConformance` exercises only the declared collaboration control actions. A declared
  `spawn` still requires `collaborationSpawn` and is followed by each declared `inspect`, `steer`,
  `stop` and `close`; a provider whose harness spawns its own subagents (for example `inspect` only)
  must report a `collaboration.updated` node in the main turn, which the runner inspects.
- Add `@agen-ai/provider-grok-build` for native Grok Build execution on macOS and Linux.
  Its tests are recorded against Grok Build 1.0.89; any installed version runs, and a newer one adds a
  compatibility advisory to readiness.
  The provider detects the installed executable and maps its native tools, permissions, questions,
  plan reviews, subagents, and per-prompt usage. It supports Grok's existing sign-in and native
  browser/device-code login, xAI API keys, and Grok's external auth-provider command. Optional
  display policy and diagnostics let an application manage its output. It exposes native
  through-turn forks, live steering, workspace trust, account quota, and native session close
  when advertised by Grok.
  Grok request receipts use completed native writes while the request is still pending, so an
  approval deadline can clear while the turn continues.
- Remove the controlled Grok mappings from `@agen-ai/provider-acp`. The removed
  `sessionInteractions` values are `grok-folder-trust-v1` and `grok-build-1.0.60-session-requests-v1`.
  This removes `structuredOutputMapping` with its `grok-build-1.0.62-structured-output-v1` value and
  type export, and the `permissionMapping` value `grok-build-1.0.50-edit-remembrance-v1`.
  Use `@agen-ai/provider-grok-build` for Grok Build tools and turn-scoped requests.
  Generic ACP keeps once-only and declared complete permission mappings.
- `@agen-ai/acp-transport` adds the opt-in `unmatchedResponses: 'fatal' | 'ignore'` client option
  and its `AcpUnmatchedResponsePolicy` type. The default stays `'fatal'`, so existing clients still
  close with `acp_orphan_or_late_response`. Under `'ignore'` a response whose ID matches no pending
  request is dropped, counts toward the notification rate limit and adds a bounded
  `acp_unmatched_response_ignored total=<n> id=<string|number> outcome=<result|error>` note to
  `diagnostics()` (latest 16, no ID value or payload). A response colliding with a reserved inbound
  request ID stays fatal.
- `@agen-ai/acp-transport` adds an optional reverse-handler `onResponseWritten` observer for a
  completed write of its exact response. Existing `settled` behavior continues to cover cleanup.
- `@agen-ai/agent-runtime` adds an optional instance configuration port,
  `MaterializedAgentProviderInstance.configuration` (`AgentInstanceConfigurationPort`), so a selectable
  provider publishes its configuration catalog (`listConfiguration`) and narrows its declared
  `capabilities.input` to the installed harness (`readInputCapability`) before any session. The
  registry refuses the port on a managed-configuration provider, validates every catalog against the
  configuration capability, refuses a narrowed input wider than the declared one
  (`input_capability_mismatch`) and aborts both reads on disposal. A caller that owns a read until the
  provider's own read settles passes `onProviderSettled` (`AgentInstanceReadInput`), which the registry
  calls once that read has settled and never passes to the provider; an observer that throws or
  rejects is ignored and never changes or escapes the read. Drivers without the port are unchanged.
- `@agen-ai/agent-runtime` adds `AgentProviderRegistryCleanupError`, an
  `AgentProviderRegistryError` for registry failures that leave instance cleanup unfinished. Registry
  construction that fails after other instances materialized disposes them all at once, and throws it
  when one of those disposals failed or still owes work; registry disposal throws it
  (`instance_cleanup_failed`) when an instance's disposal fails. It names those instances in
  `cleanupFailureInstanceIds`, reports owed work as `cleanupOutcome`, and its required
  `retryCleanup()` resolves to the work still owed or rejects with a new
  `AgentProviderRegistryCleanupError` carrying its own retry. Constructions whose rollback completes
  throw a plain `AgentProviderRegistryError`. The registry classifies a
  materialization rejection through guarded reads, so a rejection whose inspection throws is an
  `instance_materialization_failed` that still carries the rollback's cleanup owner. The turn reader
  and the opening cleanup predicate (a synchronous `startTurn()` throw included) classify provider
  rejections through the same guarded reads.
- `@agen-ai/agent-runtime` adds the authentication parts both harness routes need, all optional: an
  instance `authenticationState` port (`AgentAuthenticationState`: `authenticated`, `unauthenticated`
  or `unknown`, the method `api_key`, `harness_login`, `cloud_provider` or `external_command`, and the
  harness's account and plan labels), read before any session; an `interaction` on
  `AgentAuthenticationProgress` (`browser`, `device_code`, `terminal` output of at most 16,384
  characters, or a `command` the user runs); and `respond` (terminal input of at most 4,096
  characters) and `signOut` on a supported `AgentProviderAuthentication`. The runtime refuses an
  interaction that does not fit its flow, input for an attempt that is not running or not waiting
  for terminal input (`input_operation_mismatch`), an authenticated state without a method, and
  labels on a state that is not signed in. A login or verification URL must parse as HTTPS with no
  username or password, so `https:///user:secret@host` is refused too. `createAgentAuthenticationState` and
  `resolveAgentAuthenticationInteraction` are exported. Providers that declare only `start` and
  `cancel` are unchanged.
- `runAgentProviderConformance` checks a published instance catalog and opens the primary session at
  its harness-default values (`instance_configuration`, `instance_input_capability`), parses a declared
  authentication state (`authentication_state`) and refuses input for an unknown login attempt
  (`authentication_respond`). The new optional `authenticationFlows` scenario field names declared
  login flows to start and cancel (`authentication_flow`); flows run only when named, because each
  starts the harness's own login; a cancel must return `canceled` or `completed`, and the check
  dispatches the cancel and aborts the attempt in the same tick, draining the attempt beside the
  cancel and joining both, so a harness whose cancel or cleanup ends only on that abort passes; the
  login may report one terminal progress after the cancel, `canceled`, or `completed` when its sign-in
  won the race and the cancel's receipt is `completed`, and output after it is drained and ignored,
  as a host reads a login past its terminal output. With a named
  flow, a sign-in read while the login iterator is held at its prompt, and at its terminal progress
  when it reports one, must settle within `authenticationReadTimeoutMs` (10,000 ms by default;
  `authentication_read_beside_login`, reported only when such a read ran). The optional
  `instanceReadAbortTimeoutMs` scenario field adds `instance_read_abort`: each instance read
  (`checkReadiness`, `listConfiguration`, `authenticationState.read`) whose signal aborts must
  settle, the provider's own read included, within that time of the moment just before its abort is
  dispatched (synchronous abort listeners count) and before any disposal. The optional
  `closeBesideTurn` scenario field adds `close_beside_turn`: beside a held turn with an entered pull
  and steer or interruption, the provider's own close must settle within `timeoutMs` and what was in
  flight within `cleanupTimeoutMs`, neither waiting for the raw iterator's `return()`, which the
  runtime calls only after both; iterator cleanup is joined separately. Both checks decide each
  deadline from settlement timestamps on the scenario's optional `clock` (`performance.now()` by
  default), with timers only bounding the wait, and the close check forwards each property read and
  method call to the provider's own object, so class-based drivers, instances and adapters pass.
  The check reads the turn until the provider holds a pull, dispatches the scenario's resolution of
  a request the turn opened in the tick it closes, and fails when nothing is in flight at the close;
  the report's optional `closeBesideTurn.pendingAtClose` names what was (`pull`, `steering`,
  `interruption`, `request_resolution`). It observes each operation it enters in the tick it
  dispatches it, so a provider that refuses one at once raises no unhandled rejection.
- `isAgentProviderSessionUsable(session)` reports the runtime's own fence on a session it
  validated: false once an operation it could not settle (an uncertain steering or request
  resolution, a failure after an interruption's dispatch, a stopped turn) or a close made it unusable.
- Steering and interruption inputs, and a validated authentication port's `respond` input, take the
  optional synchronous `onProviderExecutionStarted` observer: the runtime calls it after its own
  checks, in the tick it hands the call to the provider, and strips it from the provider's input, so a
  caller can tell a refusal before any native effect (steering while a request is open, interrupting
  a terminal turn, typed input after the attempt stopped accepting it) from a failure after dispatch.
- A validated authentication port takes an attempt's latest interaction from its validated progress
  on input and cancel receipts too, not only from the login iterator, so a receipt's newer prompt that
  accepts input admits the next `respond`. A terminal prompt older than the highest output offset the
  attempt has seen changes nothing, across progress with a login command or no interaction, and a
  terminal outcome keeps input closed while the iterator drains.
- The `/testing` fake provider publishes its catalog through the instance port (opt out with
  `instanceConfiguration: false`), offers a real fake-harness sign-in with `authentication: { flows,
  requireCredentials }`, an `apiKey` driver option, `device_code` and `terminal` flows (terminal
  input returns `completed` once it settled the attempt) and `fake.authentication.approve(userCode)`, reports one authoritative per-turn usage view with
  `tokenUsage: true`, and records `sessionConfigurations` and `authentication` in `snapshot()`.
- The `@agen-ai/agent-runtime` root and `./usage` entries import no Node built-in, so the provider kit
  and agent host roots load where Node built-ins are unavailable. Working directories and session
  interaction targets must be canonical absolute POSIX paths on every platform (unchanged on macOS and
  Linux); artifact digests remain SHA-256.
- Add `@agen-ai/agent-host`, a standalone application host over the runtime registry: sessions with
  harness-default configuration, ordered turn output with backpressure, one request at a time with the
  harness's own cancel for unanswered requests, steering and branching where supported, capacity and
  idle limits with transparent resume, a session store, usage summaries, retryable
  `AgentHostCleanupError`, and the harness's own authentication for both routes (state, login flows
  with their interactions, typed terminal input, cancel, expiry and sign-out). Ownership is separate
  from the public call: every native operation the host starts on an instance is owned, under a host
  signal, from the moment it is called until the harness settles it definitively: a turn or login
  when its output iterator has ended (a login is read past its terminal output, later outputs
  ignored), never at a terminal output or an `accepted` receipt; a request resolution when its
  receipt arrives; a read when the provider's own read settles, with the caller's abort and disposal
  reaching the provider. A failure or recovery that may leave native work live (an opening whose
  cleanup remains, a login iterator that throws, a cancel without a `canceled` or `completed`
  receipt, a sign-out without a `completed` one, typed input without a `completed` one, a failed
  close) keeps its owner as a fence on the
  instance in the same moment, cleared only by a later definitive recovery; the public call may
  reject first while the instance keeps that owner (and `startAuthentication()` returns `starting`
  while the login's reader is still owned). Every effect the host dispatches, to the harness or the
  session store, is settled, refused (a typed refusal before any effect, including the runtime's
  refusal before it handed a control to the provider, which its dispatch observer proves) or uncertain (a throw or
  abort after dispatch, `accepted`, `waiting_for_request`, a lost acknowledgement): a throw never
  means nothing happened, so an uncertain native effect keeps a fence and an uncertain store write
  is reconciled by read-back. Only the host's native module calls the provider, and it returns
  nothing but those outcomes: no receipt leaves it, and every value a provider throws, the host's own
  `AgentHostError` class included, leaves it as a fresh host error (an abort reason the host issued
  is rebuilt from the code and message recorded when it aborted); every inspection of a provider
  value is guarded and falls back to a host-written failure, and the call's owner still moves to its
  fence. Every teardown (a close, a cancel, a sign-out confirmation, ending a turn natively, a
  fence's retry, disposal) is dispatched before it joins the work it ends, and one that fails
  returns its cleanup owner, which dispatches the next attempt before it joins that work again; a
  session cleanup owner retried after another finished that cleanup never closes a later turn
  unless a close or disposal was requested.
  With a provider that keeps its contract, every public call settles within its deadline or once
  the application's own teardown runs. Requests are routed and their deadlines start
  when the host reads them, beside event backpressure; the deadline keeps running while a resolution
  is with the harness: an answer in flight is aborted and gets one more deadline for its receipt and
  the fallback cancel, while the host's own cancel in flight, or an answer outliving that, is aborted
  and the turn's native teardown starts in the same tick, joining the resolution only afterwards.
  Every request is settled natively or its turn is
  ended natively before `run` settles: an answer the harness refuses while the request stays open
  falls back to the host's cancel; one it reports unavailable or cannot confirm, and a cancel it
  refuses, cannot confirm or throws on, end the turn natively (`agent_host_request_unsettled`, chosen
  after native settlement and outranking an application error); a cancel that found nothing pending
  waits for the turn to retire the request until the deadline; a refused interruption rejects at
  once and leaves the open request to the host's cancel, which the turn owns and `run`, `close` and
  `dispose` join. The host settles a turn it ends natively only on proof (a confirmed
  interruption, the turn's iterator completing, or a settled close) and closes the session otherwise.
  `resumeSession` hands a handle out again only when the host owns no native operation or fence for
  its id and the handle is parked or open on a native session that has not closed; a running turn,
  a turn being ended and a failed close all refuse it. `interrupt()` resolves only on the same proof,
  or at once without reaching the harness for a turn whose `turn.completed` the host already read;
  `limits.interruptTimeoutMs` (default `requestTimeoutMs`, otherwise 30 seconds) counts from the
  interruption's dispatch, so it also bounds one awaited inside the turn's own callback, and once it
  passes, or a teardown joins, the host dispatches the close before it joins the interruption. `steer` resolves with an
  `AgentHostSteeringResult` (`delivered`, `accepted`, `rejected`, also for the runtime's refusal before
  dispatch, or `delivery_uncertain`, also for a throw after dispatch). A session has one fence, set by
  every uncertain native effect (steering, a request resolution, an interruption that fails after
  dispatch) and by the runtime's own fence, so the turn's completion closes the native session and
  parks the handle before it is used again; and one ending, which every close joins. A failed native
  close, the runtime's when a turn's iterator returns included, becomes the session's cleanup
  outcome, and only an owner's retry closes the session again: the host closes a broken turn's
  session once itself after the runtime's own close failed, unless a close the host dispatched
  already failed, and the owner's retry dispatches the close before it joins the turn's remaining
  work; a turn's iterator returns only after a close in flight settles, and after a failed close only
  once an owner's retry closed the session; a close or disposal requested before a failure appeared
  rejects with its owner rather than retrying it. Shutdown, interruption and request teardown share
  that one ending, so an interruption sent beside a close observes its success or its failure's
  owner. An interruption that comes while a turn is ending joins that ending. A `stream` consumer
  that stops early still receives a cleanup owner the turn left. Each session is one lifecycle machine: a turn, an idle close, a resume
  and a close run one at a time on its queue, while interruption, steering and shutdown's native close
  act on the running turn, which does not settle before them; `close` and `dispose` stop waiting on
  the application's callbacks and stream consumer, and a shutdown close that fails rejects at once
  with a cleanup owner whose retry dispatches the next close before joining the turn. Session records carry an `owner`: every
  acquisition (open, resume, a parked handle reopening) holds the record under a fresh owner, and the
  store's `save(record, expectedOwner)` and `delete(sessionId, owner)` are compare-and-set, rejecting
  with `AgentSessionStoreConflictError` when another owner holds the row (an update finding no row
  rejects too; a delete finding no row resolves, already deleted). Each acquisition reads the record
  back before resuming natively, and one live host per store is the supported deployment. Only a
  conflicting write or delete, or a read-back naming another owner, supersedes a handle
  (`agent_host_session_superseded`, changing nothing in the store); a missing row on read-back is
  ownership-loss evidence too. A save that throws without a conflict may have committed: a read-back
  holding the owner it wrote makes it the host's, an unreadable store keeps that candidate owner to
  reconcile before the next write, and a failed opening's rollback deletes conditionally on its
  candidate owner. A store error is retryable and leaves the handle owning what it wrote, and each
  later `close` retries the conditional delete. A successful `close` deletes
  the record its handle owns; `dispose` alone retains records. An id registry refuses an explicit id
  already stored (`agent_host_session_exists`) and fences an id while any opening, rollback or cleanup
  owner for it is unsettled (`agent_host_session_unsettled`). Each instance has one authentication
  actor over one state machine: every native outcome of its sign-in (the reader's progress and end,
  input, cancel and sign-out receipts, account reads) is an event, the published state and the work
  an attempt still owns both derive from it, and every state goes out through one publication path.
  Every confirmed transition (a completed sign-in, a confirmed sign-out) moves the account generation
  on, and the account then reads `unknown` until a read begun in the current generation lands. An
  attempt has one ending: an explicit cancel, expiry, a fence's retry, a refused input and disposal
  join one native cancel, starting it closes input admission, and it is resolved from the work the
  attempt owns, never its published phase. Its result is decided once, from the cancel receipt and
  the reader's first terminal outcome (a sign-in that won beside a `completed` receipt publishes
  `succeeded`), every definitive path joins the reader, and typed input caught by the ending rejects
  (`agent_host_authentication_ended`). No terminal phase is published while an ending is unsettled
  (a cancel that is accepted, refused, waiting or throws publishes only its message and error), and
  every command answers for the attempt it targets: a cancel returns its attempt's state, and a new
  login waits until the previous attempt's ending has published. Progress the runtime validated on a
  receipt decides like the reader's, whatever the receipt's status (a refused cancel that carries the
  sign-in's completion still rejects and keeps its owner; a terminal prompt older than the latest one,
  by output offset, changes nothing), an ending after a `completed` receipt
  decides only once typed input in flight has answered, and a reader that ends cleanly with no
  outcome decides `failed` only once no typed input in flight or left uncertain can still bring the
  outcome. A reader that throws before any outcome publishes its error and leaves the attempt
  undecided, under its deadline, until its ending or a receipt's progress decides it. Typed inputs go out in order,
  one at a time, and one at a time unsettled: input queued behind an unsettled one rejects with that
  input's cleanup owner, unsent; input the runtime refused before dispatch rejects and leaves nothing
  owned; a completed input returns without waiting for the account read. Login, typed input and sign-out run one at a time to native settlement, while cancel,
  expiry, a fence's retry and disposal send their native cancel or confirmation at once and then
  join them; a cancel aborts its attempt's reader in the same tick, starting a login or signing out
  aborts the previous reader before joining it and waits for that attempt's ending in flight, and a
  login waits for commands still in flight;
  sessions wait until a login's reader has finished, a login waits for openings in
  flight (from the native open until the session is installed or its rollback close settles) and is
  refused while a failed opening owns its native session; a login whose iterator fails is retained
  until a `canceled` or `completed` cancel confirms it (`agent_host_authentication_unsettled`
  otherwise; a reader that throws after such a receipt leaves nothing owned), as is a login whose cancel the harness did not finish: a `failed` cancel rejects with
  `agent_host_authentication_failed`, while `accepted` or a throw rejects with an
  `AgentHostCleanupError`, either at once without waiting for the reader, and disposal joins or
  starts every attempt's ending and aborts every reader it holds, rejecting at once with a failed
  ending's owner before it joins any command. Typed input settles only on `completed`; an uncertain one
  becomes its attempt's fence at once, whatever the reader does, and rejects with an
  `AgentHostCleanupError` whose retry cancels and ends the flow; only a definitive cancel of its
  attempt settles it, and it is never sent again. The login deadline runs while the attempt is
  relayed or any of its input is in flight, and cancels an attempt whose input still waits even
  after its reader reported a terminal phase. The account read after
  `completed` runs beside the reader, which keeps draining. Sign-out settles only on `completed`
  (`failed` and `canceled` refuse it), and an `accepted` sign-out, or one that throws after dispatch,
  stays owned until a `completed` one, so an instance whose harness never confirms stays unusable.
  A sign-out is dispatched past native openings admitted before it; one that finishes while the
  sign-out runs or stays unsettled rolls back instead of installing, as does a parked handle's
  resumption (the handle stays parked on its record and the turn rejects before it starts), and the
  sign-out settles only once each opening and stored resume has installed or rolled back, the record's
  delete or restoring save included, or handed its rollback to a cleanup owner; a stored resume refused
  at install hands the record back to its previous owner. Every confirmation source (the command, a fence's retry,
  disposal) joins the one confirmation in flight. Watchers end only once the host's whole disposal
  succeeds, sessions and registry included. On a provider without native interruption, `interrupt()`
  joins an ending the turn already has (a requested close, a close in flight or failed, a turn ending
  in flight, or a terminal already read) and rejects with a `TypeError` otherwise.
  Every confirmed sign-out (the command, a later sign-out or cleanup retry confirming an accepted
  one, disposal) publishes `Signed out.` the same way, with the account the command reads afterwards,
  or `unknown` when that read fails or a teardown confirmed it. A native read the caller aborts gets
  an abort reason of the host's own, never the caller's object, which the call rejects with unchanged.
  The README section "What the host relies on" states the provider and store contract these
  guarantees assume (for example, a rejected store save never applies later), what the host does when
  each part is broken, and the conformance check for each, if any. Disposal ends admission
  in the moment it is called: `work` (reads, a fresh sign-out, login input, request resolutions,
  interruption and steering) is aborted, including work started later; `admitted` work (openings,
  turns, login readers) is refused once disposal began and joined otherwise; `teardown` (closes,
  cleanup retries, login cancels, sign-out confirmations) is always admitted and joined. A failed
  opening's retry owner exists as soon as its native cleanup does, so the next disposal retries it
  and joins a save still being acknowledged. Disposal starts every teardown together, rejects at its
  first failure or fence with a retry owner that keeps the instances, and disposes them only when all
  native work has settled. A host whose construction leaves a materialized instance's cleanup
  unfinished rejects with an `AgentHostCleanupError` whose retry follows the registry's cleanup retry
  and rejects, staying retryable, while a disposal fails or still owes work. The host maps the
  runtime's owed cleanup outcomes (`cleanup_owed`) to its cleanup owner: an owed close or disposal
  keeps the session or instance fenced and rejects with an `AgentHostCleanupError` whose retry closes
  or disposes again. Since the runtime returns a turn's iterator before the close it starts there
  settles, the host joins that close in the same tick to learn its outcome. Provider
  failures reach the application only as `AgentHostError` (`agent_host_provider_failed`) or a
  sanitized receipt; every value a provider or store supplies is read through one guarded
  inspection that falls back to a host-written failure, and the host recognizes its own errors and
  cleanup owners by identity it records when creating them, never by `instanceof` on a foreign
  value. Store errors no longer pass through by identity: every store rejection reaches the
  application as a data-only `AgentHostError` (`agent_host_store_failed`, or
  `agent_host_store_conflict` for the store's own `AgentSessionStoreConflictError`, recognized by its
  brand) whose `store` field holds guarded string copies of the rejection's `name`, `code` and
  `message` and no reference to the original, its cause chain or any callable; an uninspectable
  record is `agent_host_store_failed`, and loaded records are host-owned JSON copies. Every opening that ends
  leaves its id free, installed or held by a cleanup owner that opening itself issued; every owner
  of one failure observes its one recovery and, once that failure settled, resolves at once unless a
  close or disposal is running. The host relies on instance reads settling after their abort,
  independently of native disposal, on a native close settling without waiting for the turn
  iterator's `return()`, and on native pulls and turn operations pending at that close settling
  without it too. Provider events pass through unchanged, harness text included. Its own
  authentication handling never stores, logs or returns a credential.
- Add `@agen-ai/provider-codex`, the native Codex provider: `createCodexProviderDriver` from `./node`
  runs the installed `codex app-server --listen stdio://` as OpenAI ships it (found from `binaryPath`
  or the `PATH`, any version, its version reported with an advisory past the recorded `0.172.0`). It
  signs in through Codex's two routes: an API key in Codex's in-memory credential store, or the login
  Codex's home already holds, whose state readiness and `authenticationState` report from Codex's own
  `account/read`; logged-in instances start, follow and cancel Codex's own browser or device-code
  login and sign out through `account/logout`. Codex's native items, approvals with its own decisions
  (remembered ones as provider-managed remembrance), questions, MCP elicitations, subagents,
  usage including subagents, compaction, images, structured output, configuration catalogs with a
  `codex-default` option, environment inventories and account quota are mapped. Codex text is
  published as written unless a `displayPolicy` is given; `onDiagnostic` and `stderr` report process
  failures without keeping stderr text. A request resolution reports `delivered` once the reply's
  write to Codex completes while the request is open. `./testing` ships a scripted Codex (in-process
  `spawn` or a written executable) replaying recorded traffic. macOS and Linux.
- Add `@agen-ai/provider-opencode`, which runs the installed OpenCode 2.x as shipped through `opencode
  serve` over its HTTP API: one spawned server per session, or `server: { kind: 'attach' }` to a server
  the application runs. Credentials reach OpenCode as `providerEnv` variables or through OpenCode's own
  saved accounts; models OpenCode serves without an account (its free `opencode` models) need neither,
  and readiness reports them ready. Its OAuth provider logins are listed, started and cancelled through
  the runtime authentication port, which gains the optional `listMethods` and
  `AgentProviderAuthenticationStartInput.methodId` in `@agen-ai/agent-runtime`; `signOut` removes,
  through OpenCode's own credential API, only the accounts saved for the integration of the instance's
  configured or default model. Credential values that reach OpenCode through its documented routes
  (`providerEnv`, the variables its integration catalog and configuration name, including those it
  registers after it starts, its configured credential fields (the settings OpenCode's own provider
  loaders read as credentials, checked against its binary: `apiKey`, `accessToken`, `authToken`,
  Bedrock's `bearerToken`, `accessKeyId`, `secretAccessKey` and `sessionToken`, OpenRouter's
  `api_keys`, a TLS key and passphrase, and an MCP server's OAuth client secret), what the credential
  stores OpenCode and its bundled libraries read on their own hold, whichever entry a route would
  select, at 8 characters or more (npm's configuration, followed and decoded as the bundled
  `@npmcli/config` and `ini` do, every credential of every layer paired across them, a `keyfile`'s
  TLS key included; every profile's keys in Amazon Bedrock's AWS shared files, and the SSO and login
  caches and token files; Google Vertex's application default credentials, every place its loader
  looks, an external account's certificate key, cached executable response and URL headers included,
  its client secret in either spelling and the `Basic` token sent with it,
  at every level of an impersonated account's nested `source_credentials`;
  the credential variables only a bundled library reads, the files they name, Claude Code's
  background handoff files, header and proxy variables included; OpenCode's own earlier sign-in
  file (its API key's metadata included), service password and OpenTunnel identities, from 2.4.2
  its PTY daemon's token and its machine identity's seed (as base64url, base64 and hex), and Claude
  Code's files the bundled Claude agent SDK copies: its credential stores by their credential fields,
  never their configuration (`.credentials.json` by the fields Claude Code's own writers give each
  section, each classified, with a drift check against the installed Claude Code that fails on one it
  does not classify, a key nested in a configuration field included, and a field it does not classify
  failing closed until then; its device keys' private keys with their PEM forms; its host credentials hand-off's
  bearer, its `env` read as the launch environment is), and its global configuration, each
  OAuth environment's included, and settings by Claude Code's own lists (`primaryApiKey`, an MCP
  server's headers by the literal header rule OpenCode's own configuration is read by and an `env`
  map by the name classifier, a settings `env` read as the launch environment is, its credential
  helpers ordinary commands whose output is untraced once OpenCode can use its Claude agent provider),
  a PEM file giving only its private-key blocks with the forms a converting tool prints (PKCS#8,
  PKCS#1, SEC1), never a certificate or public key, and every JSON store's value also as the file
  writes it; and
  OpenCode's saved accounts' key material at any length, from its own `GET /api/credential`, at
  every opening, before each turn and on its credential, integration and provider change events,
  never kept, logged or reported, a failed read making protection partial), read
  for a server the provider starts and found by a mechanical sweep of its binary's variables (every
  `.env` access, whatever its receiver), paths and credential-file fields, in its darwin-arm64 and
  linux-x64 builds, and by a trace of the linux-x64 build under strace, offline through startup, a
  session running its tools, an npm plugin install and a Vertex route through a nested Google source,
  each with a drift check, the credentials such
  a store derives (once OpenCode reports it can use a Bedrock or Vertex provider, or an Azure one with
  the Azure CLI on its `PATH`, judged again on `provider.updated`)
  and any attached server's stores reported as `ambient_credentials_untraced`, a header,
  query-parameter (`queryParams`) or MCP environment literal under a credential name, and what it substitutes for each `{env:…}` or `{file:…}` reference in the files it loads: for a
  server the provider starts, evaluated as OpenCode does, both of its substitution passes, against the
  environment and files it was given, in every form OpenCode makes of a value (as the environment holds
  it, and as its parser decodes it); for an attached one, read off its report only where the position
  maps unambiguously; a document it cannot attribute to a file or to `OPENCODE_CONFIG_CONTENT` (an
  inline configuration OpenCode drops is none), a file it cannot read and anything nested too deep
  making protection incomplete; what OpenCode expands into a model's `baseURL` (`${NAME}`), evaluated
  for a server the provider starts; every other place OpenCode 2.2.5 expands a variable is recorded
  with its handling, and a PowerShell shell makes protection incomplete;
  classified by one rule over its position and names; server passwords) and the
  values the application declares with the `extraSecretValues` driver option (each whole, PEM text in
  it included, and each private key in it alone and in the forms a tool converting it prints) are replaced in every
  string the instance returns, account quota included, before any application callback sees it; each
  also as JSON escapes it, whatever its route, and an encrypted private key also decrypted, once a
  protected value of one line opens it as its passphrase: attempts run once the reads in flight have
  learned their values, one round at a time, each in a helper process stopped at its own request
  timeout or the instance's dispose, never keeping the application's process alive, warning when it
  runs out without cutting a read short; a later background round, after a growing wait while rounds
  try nothing new, tries what it did not, and a turn that starts, ends or runs while attempts are
  pending warns (`opencode_credential_keys_pending`); a round cut short keeps every key it opened, a
  key that outlasted a round goes to the back, and under Electron the helper runs as Node. The token
  after any genuine authentication scheme (`ApiKey`, `DPoP`, `Negotiate` and the rest of IANA's
  registry and common use) is a credential under an entry whose name says credential, and in an
  `Authorization` or `Proxy-Authorization` header the token after any first word; elsewhere only
  `Bearer`, `Basic`, `Token`, `ApiKey`, `Api-Key`, `Api-Token` and `DPoP`, as registered, lead one.
  An entry whose name says credential keeps its whole expanded value beside the token, whether or not
  a scheme matched; a referenced variable supplying the scheme word is not learned unless its own name
  says credential, and a name that says where (`KEY_PATH`, `X-Token-File`) does not; a value that is
  exactly a genuine scheme's name (`Bearer`, `Negotiate`, any case), literal or referenced, is never
  learned unless the application declares it, nor is a value that is only reference syntax OpenCode
  leaves unexpanded (`${GITHUB_TOKEN}`, an empty default or check such as `${GITHUB_TOKEN:-}`,
  `${GITHUB_TOKEN-}`, `${GITHUB_TOKEN:=}` or `${GITHUB_TOKEN:?}`, `${env.GITHUB_TOKEN}` and
  `$GITHUB_TOKEN`, alone, after a genuine scheme's name, or in `Authorization` and
  `Proxy-Authorization` after a word shorter than 8 characters, outside a model's `baseURL`; a
  longer first word there may be a raw token, so the whole value, its token and that word stay
  protected, at every source, OpenTelemetry's and `ANTHROPIC_CUSTOM_HEADERS`'s included); a value
  mixing a literal with a reference keeps its whole protection, and a non-empty default, alternate
  or message is a literal protected wherever it is printed, a nested one's included, at every
  learning source alike. At the end of a stream, only the token in a scheme value counts toward the
  half-credential masking threshold. The rule follows the source that learned the trimmed value.
  In `Authorization` and `Proxy-Authorization`, an unrecognized first word of eight or more characters
  is treated as part of the raw credential. OpenCode's
  service configuration (`$XDG_CONFIG_HOME/opencode/service.json`) is read: its password, its `env`
  values, the configuration the service loads in the environment OpenCode gives it (the launch's,
  that `env` over it but for `XDG_STATE_HOME`), for every directory it serves: for the launch's own,
  every file the launch loaded there evaluated again in that environment, its inline configuration's
  `{file:./…}` from that directory; for its home, its global files, inline content, `OPENCODE_CONFIG`
  and `OPENCODE_CONFIG_DIR`, inherited where `env` leaves them, relative paths from its home, every
  ancestor's files and `.opencode/`, the project overlays and the system directory; all learned by
  the configuration routes against that environment, with every variable a provider's `env` list
  or the integration catalog designates learned from it too, and its undeclared literals reported;
  a service already running, or a managed preference, making protection partial)
  and every field but its settings, a
  malformed one or a configuration it names that cannot be read making protection partial; the PTY
  restart handoff's ticket is learned, from its file and from `OPENCODE_PTY_HANDOFF`; once OpenCode
  can use GitHub Copilot, the session token its Auto routing mints makes protection partial
  (`ambient_credentials_untraced`).
  Opening a session or a probe waits for its server's configuration, catalog and settings reads (and
  a resumed session's subagents), all within one request timeout from the first of them, before
  anything else is sent; the reads the native operation needs (`/api/info`, a resumed session's record,
  creation and fork) keep their own request timeouts; each caller's probe is its own; an abort,
  interrupt, close or dispose ends that wait at once, a fork's wait for what OpenCode advertises
  included, and nothing more reaches OpenCode or is committed; a reply after its request timed out is
  ignored; a catalog read
  late, failed or refused warns (`opencode_catalog_read_late`, `opencode_ancestry_read_late`,
  `opencode_openapi_read_late`), and a choice it leaves unknowable is reported
  (`opencode_setting_unapplied`), never applied silently; while those reads, or a read after OpenCode reports
  a change, are in flight, output (stderr, diagnostics, results and stream steps) waits for them and is
  then released through the guard (`opencode_credential_read_late`, also a turn `runtime.warning`, when
  a read failed, did not answer or left a file it names unread, or one process's held output reached its own bound,
  in events or bytes;
  `opencode_stderr_withheld` when more than 1 MiB of stderr waited, the rest matched but never
  forwarded, and what is shown on either side of it matched as published too). Sessions and receipts return at once; after a session opens, the provider answers
  requests, steers, interrupts and cancels during a refresh, and records what OpenCode sends
  meanwhile, and disposing an instance clears every timer it started. OpenCode's identifiers and digests (generated at build time from OpenCode 2.2.5's OpenAPI
  document; the installed document, never waited for, only adds to them) pass verbatim and no display
  policy ever sees one. OpenCode's permission
  prompts always reach the application with every reply OpenCode offers, marked when the display
  policy or a protocol bound changed part of them; OpenCode's permission replies
  (`once`, `always`, `reject`), questions, `plan` agent (a session put back to OpenCode's default
  keeps following it, a refused switch included; a member's explicit selection is a choice even when
  it equals that default; one owner per session admits its work, acquires every server and session it
  needs and authorizes each write as it is handed to the transport, a turn, operation or selection
  reserved before the application's callback (another asked from it is `opencode_session_busy`); one
  controller queues every agent and model write, a turn's start, a plan turn's end, a selection and
  close in order, close's last; close ends admission once (asked again, it joins the attempt), sends
  nothing after it but its own put-back, withdrawals, interrupts and refusals (a selection it
  overtakes at any stage before its write is a failed result, `opencode_session_closed`; a
  compaction, steer, subagent stop or answer it overtakes is never sent), and settles what was sent
  by OpenCode's answers before letting the connection go (a write on the wire is never aborted and
  settles by its answer, a refused one owning nothing; an answer OpenCode took is delivered; an
  accepted prompt is withdrawn); it lets the operation in flight end, a compaction no longer waiting
  on the application's output callback, settles the turn, then puts values back through OpenCode's
  fresh catalogs, replacing a server that fails meanwhile, reading the session again before each
  later setting so another client's value stays theirs and one it cannot read again is reported not
  restored, starting OpenCode again or reaching it again for any request that finds it gone, and
  doing any other step (the turn's interrupt, the teardown's reads and writes) again when it fails
  unless OpenCode refused it, until one deadline from its first call of twice the server start
  timeout, which bounds close once at its outermost boundary (a failure waits for a credential
  refresh no later, then leaves with its details withheld): past it the work goes on, observed,
  starting no write or reach. Nothing aborts a request on the wire and a write has no timeout of its
  own: OpenCode's answer, a read-back showing its effect or OpenCode's own events showing the work ran
  answer it, and only the verified exit of the process it reached, its output read to its end,
  leaves it unanswered (an attached server's exit is never observed, so its write stays owed and a
  close's or disposal's deadline failure names it in `owed`), a lost event stream or a read's timeout
  settling nothing, and a stop asked while a prompt's answer is on its way reaches its entry once
  OpenCode holds it. A spawned OpenCode's own shutdown keeps its normal grace to stop the
  tools it started, and one instance registry owns every server from its spawn or attachment until
  its exit, held for whoever launched it until that owner's stop, the instance's disposal waiting
  for each, waking for every registration and stop, ending only once no close, opening, probe, login
  or quota read can still start one, and sealing then, in that one step, only if every one of them
  ended without failing (a server after the seal is refused, `opencode_instance_disposed`, and
  stopped by its starter; a failed stop or an owed close leaves admission open for its retry),
  retrying each failed stop on its own, and stopping a server a
  put-back's receipt keeps (neither its owner nor the drain) only once that receipt settled, an attached
  connection released only once the interrupt it owes settled, and a stop that fails after close
  returned owed to the next close or disposal; close and disposal resolve only once their cleanup
  completed, failing retryably while work is owed, and a restore unanswered at close's deadline is
  reported unconfirmed once, its receipt still settling and reported once as what OpenCode then
  holds says (`opencode_settings_restored_late`, `opencode_settings_not_restored` for a refusal, or
  `opencode_default_not_restored` for a value close could not put back); work the session's stop
  refuses or cuts short reaches the application as that one stop, wherever it is raised: a call
  fails with `OpenCodeProviderSessionError` (`opencode_provider_session_closed`, what it cut short
  its cause), a turn stopped before its prompt ends canceled with that reason, and a selection is a
  failed result with that code (formerly `opencode_session_closed`); a text part's deltas and the
  text OpenCode ends it with publish each piece once: an ended text its deltas carry whole adds
  nothing, one past them only the rest, and a rewrite is published whole as the next item, as is a
  shorter one ending past the first mebibyte the part keeps to compare it, with a warning
  (`opencode_ended_text_unverified`); a tool result OpenCode sends again publishes only what it adds
  to the one before, an older or shorter one no text, its native details (a command's exit) still
  reaching the item; every public call that sends a write answers its caller at its abort, the write
  the instance's until OpenCode's answer, a read-back or its server's observed end settles it (never
  a transport error, a refused connection included), close and disposal owing it meanwhile, an
  attached OpenCode's exit observed by the process `/api/info` reports and only once its output was
  read to its end, and one whose caller stopped waiting or whose exchange reset is reported once as
  it settles (`opencode_write_settled_unawaited`); every close, disposal, stop and cleanup retry is
  built on one cleanup owner; an event repeating a native ID is dropped only when identical, a
  repeated start opening a separate piece; a native value that is all a run from inside a credential,
  cut before its end, is replaced from half of the credential on;
  disposal starts every owed stop, join and receipt at once and returns by its own deadline (close's,
  and a spawned OpenCode's grace and kill for each stop it tries), its cleanup going on past it,
  observed; a reader returning early
  from a running turn has it settled first; puts back at a plan turn's end only what the provider still owns,
  sends no pending selection from a plan turn's end, and puts nothing back while
  OpenCode may still run a turn (close and a canceled plan turn interrupt it and wait for OpenCode to
  end it first, and a plan turn whose prompt was sent but never answered is stopped with its
  connection); agent and model ids are OpenCode's plain strings, read by one rule in its catalogs and
  a session's read-back, and a value OpenCode reports in another form is never written back or
  replaced by OpenCode's default, selecting OpenCode default where it would be is not applied, and
  close leaves it and reports it (`opencode_setting_unreadable`);
  a setting write is recorded
  before it is sent, so one OpenCode applied without an answer is still put back, and OpenCode's
  report right after a write whose answer says nothing (a `5xx`) decides whether it holds
  and its job goes on, and one whose exchange reset is read back until OpenCode reports the value or
  another, close waiting for that and any other caller for one read-back; only a write never sent, or refused before effect, is undone; a selection is the
  session's configuration only once OpenCode reports holding it, and one whose write OpenCode refuses
  is a failed result that changes nothing, the session kept usable, while a write OpenCode answered
  whose read-back fails completes, held as the provider's, the turn warning `opencode_setting_unconfirmed`
  for that setting; an interrupt asked before a turn's prompt was sent stops it unsent, and a compaction
  aborted before its request leaves the server and its subagents running),
  child sessions, usage, agents, models and
  variants map onto the protocol; the version is detected at run time and never pinned. Where the
  installed OpenCode publishes them in its own OpenAPI document, branching through a turn is
  OpenCode's fork, three session operations use its revert, and the account quota is its Console usage
  limits (or OpenCode Go's usage with `OPENCODE_API_KEY`). Steers take images and content references,
  which become OpenCode's prompt `skills` and `agents`; running subagents can be steered and stopped;
  OpenCode's retries are `runtime.retrying`; the instance reads a working directory's environment
  before any session. Close's and disposal's deadlines can be set (`limits.closeTimeoutMs`,
  `limits.disposeTimeoutMs`); a manual compaction's result carries OpenCode's own summary; the keys the
  providers OpenCode reports say it sends are protected, its free models' `public` placeholder staying
  text. A background subagent's call continued in a later turn keeps OpenCode's call ID as its item's
  `providerRefs.itemId`. `./testing` ships recorded OpenCode 2.2.5 traffic, its OpenAPI document and a
  scripted `opencode serve`, whose failed handlers answer 500 and say why on stderr, and an attached one
  reports that stderr and its exit status; its request log is read without the line the server may
  still be writing, and its idle exit (`exitWhenIdleMs`) ends only the first server it starts.
  `interruptEventsHeld` is off by default. When enabled, the scripted peer acknowledges an interrupt
  and holds its terminal event until the test calls `POST /api/session/{id}/interrupt/release`.
- Credential masking in Codex, OpenCode, Cursor and Claude Code is bounded to vendor formats: every string
  credential in a field the harness's vendor, or a tool it uses, writes or documents, in every spelling the
  harness derives from it on its own traffic. Formats only a hand edit produces are documented in each README's
  "Documented limitations" and are not masked. Newly masked:
  - Codex: managed `browser_use` request headers and network header injections from requirements; OAuth endpoint
    URL credentials; the proxy `Basic` spelling; MCP OAuth client-secret `Basic` and form spellings, refresh-token
    and gateway refresh-token form bodies and the enterprise exchange subject; google-auth's `rapt_token` form
    spelling. A configuration Codex rejects teaches none of its literals.
  - OpenCode: the MCP OAuth registered client's secret and OpenCode's own MCP OAuth token requests; proxy URL
    `Basic` spellings for HTTP and WebSocket, and the `WSS_PROXY`/`WS_PROXY` passwords; LSP `env` and formatter
    `environment` literals under credential names; the Claude Code configuration directory OpenCode's Claude
    sessions use. Configuration is evaluated as OpenCode substitutes it, per process.
  - Cursor: what is masked is unchanged.
  - Claude Code: MCP OAuth client-secret `Basic` and form spellings and the refresh-token form; cross-app access
    and gateway token requests, including 2.1.332's hybrid gateway refresh token; Azure msal's
    `encodeURIComponent` spellings of `AZURE_CLIENT_SECRET` and `AZURE_PASSWORD`. Values Claude reports through
    `mcpServerStatus()` are learned, Claude's held stderr is classified before every release, and the global
    configuration is the file Claude itself selects.
  Each of the four providers adds a `test:exhaustive` script that runs every planted case; `test` runs a
  representative default set, and a coverage proof checks that it keeps a representative of every case group.
- The Cursor provider no longer slows the host process on Node 22 after its instances close: each time the last
  of a group of overlapping instances closed, an `AsyncLocalStorage` stayed enabled, and every later async
  operation paid for it.
- Agent Protocol V14 adds `dependentOptions` to single-select configuration options, so a model option can carry the
  menu of each field that depends on it, such as its own reasoning efforts. An entry names the `fieldKey`, lists
  every option that field offers with that model (`optionId`, `label` and an optional `description`), and names the
  harness's advertised default for that model as `defaultOptionId` where the harness reports one. An entry is always
  complete: a provider leaves out a menu it cannot represent whole, so a model without an entry is unknown and the
  dependent field's own options apply. An entry with only the harness-default option means the model offers no
  choices. The harness-default model option (`codex-default` and its peers) never carries an entry, because the model
  it runs is not known in advance. A catalog carries at most 5,000 dependent options
  (`AGENT_CONFIGURATION_DEPENDENT_OPTIONS_MAX_LENGTH`). `safeParseAgentSessionConfigurationFor` and
  `parseAgentSessionConfigurationFor` check a whole opening configuration against a catalog, taking each dependent
  value from the entry of the model chosen in the same configuration, or of the current model when none is chosen;
  `@agen-ai/agent-host`'s `openSession` uses them. Flat option membership and every provider's native encodings are
  unchanged, so a consumer that ignores the field sees the same options, and each provider writes settings to its
  harness as before. Existing callers can meet four changes:
  - at a host that uses the new check, such as `agent-host`, an opening admits a model with an effort only that
    model offers, which the flat list refused, and refuses a value from the flat list that the chosen model lacks;
  - `safeParseAgentConfigurationSelectionFor`, which the runtime and orchestration apply before a selection reaches
    the provider, refuses a mid-session value the current model's entry does not list, unless it is the field's
    current value;
  - Cursor labels a parameter value without a display name with the value itself instead of "Cursor option", in
    the flat field and in menus;
  - a select option's existing `description` widens from `?: string` to `?: string | undefined`, because parsing
    keeps an explicitly present `undefined`; the new `dependentOptions` and `defaultOptionId` likewise admit it. With
    `exactOptionalPropertyTypes`, a reader that narrowed with `'description' in option` alone now checks
    `option.description !== undefined`. Without that compiler option the types are unchanged.

  Codex lists each model's `reasoning_effort` menu with Codex's descriptions and the model's advertised default.
  Grok Build lists each model's `reasoning_effort` menu with the effort Grok flags as its default. Claude Code lists
  each model's `effort` levels and OpenCode each model's `variant` menu, without defaults, since neither harness
  reports one. Cursor lists each model's values for every `model-param.<id>` field, with the value its default
  variant sets. `@agen-ai/provider-acp` emits none. Provider authors attach menus with `attachDependentOptions` from
  `@agen-ai/provider-kit`. The runtime's conformance suite requires a dependent field to offer every option of its
  controlling field's current entry, and exports that check as `findConfigurationDependentOptionsIssue` from
  `@agen-ai/agent-runtime/testing`. Older strict validators reject this field. Update your Agent Protocol schema
  with this release.
- OpenCode and Grok Build no longer send a variant or effort to a model that lacks it after a model switch. Each
  checks the variant or effort it puts into a write against the target model's menu as the harness reports it for
  that session (OpenCode's server catalog, the running Grok process's latest model list), leaves out one the menu
  lacks so the harness applies its own handling, and warns. Where a menu is unknown, writes are as before. The
  selection stays the application's intent, not a report of what the harness holds: the catalog keeps showing it, and
  switching back to a model that offers it applies it again, sending it where the harness does not already hold it.
  Existing callers can meet these changes:
  - a `runtime.warning`, `opencode_variant_not_sent` or `grok_build_effort_not_sent`, on a selection's outputs or a
    turn. For the application's own choice it comes once per session, model and value, when a selection's result or a
    turn first hands it over; later omissions of that choice for that model are silent. Its message names the model
    and value only by option IDs the catalog publishes and the display policy permits, in generic words otherwise;
  - selecting a different value that the target model's menu lacks when the selection is checked fails before any
    write, with `opencode_variant_not_offered` or `grok_build_effort_not_offered`; selecting the current value again
    while the target model lacks it completes without a write. If Grok's model list stops listing the effort after
    that check, the effort is left out with `grok_build_effort_not_sent` instead, after the model was written;
  - OpenCode: the turn after such a switch no longer fails with `opencode_execution_failed` (`provider.no-route`). A
    plan-end or close put-back leaves out a variant the model no longer lists, writing the model with OpenCode's
    `default` variant, and reports `opencode_variant_not_sent`; whether the put-back succeeded is reported as before
    (`opencode_plan_mode_not_restored`, `opencode_settings_not_restored`). Under the `opencode-default` model, the
    variant field lists the variants of the model the session holds, read from its running server (OpenCode's
    default model when the session holds none), plus a retained choice; with no server running or an unreadable
    session record it offers only `opencode-default` and the retained choice;
  - Grok Build: a model switch no longer resends an effort Grok dropped, so Grok's refusal no longer rolls the switch
    back. When a failed selection's rollback reaches the previous effort and the menu of the model then in effect
    lacks it, that effort setter is left out: the selection ends `accepted` with `grok_build_effort_not_sent`, its
    outcome uncertain, and later work on the session fails with `grok_build_configuration_outcome_uncertain`. A
    rollback that omits nothing, including one that stops at an unconfirmed model put-back, is unchanged;
  - Codex is unchanged: it receives the selection and, from 0.168.0, corrects an effort the new model lacks itself,
    against the thread's own catalog; its README lists when it leaves the effort as sent.

  `@agen-ai/agent-runtime/testing` adds `AgentProviderTransitionFixture` and an optional `modelTransition` on the
  conformance scenario: a model switch, in a session of its own. At the opening the catalog must show the original
  model and value current, with the value in that model's menu; before the switch, the catalog must show the new
  model's menu without the value; each switch must settle as the fixture's `settlement` and make its model current;
  after the switch, a warning with the fixture's code must name the value; after the switch back, the updated catalog
  must show the original model's menu with the value; and each of the three turns must complete. Only with `fixture.nativeTrace` does it also check the harness writes: the original pair at
  the opening and on the way back, and the new model without the value at the switch. OpenCode and Grok Build opt in
  with a trace. Session wire types and the catalog's meaning are unchanged.

Published `0.4.14` artifacts remain available. Publishing `0.5.0` and deprecating the removed `0.4.14` names
on npm are separate release actions; see [RELEASING.md](RELEASING.md).

## 0.4.14 - 2026-11-15

Coordinated fourteen-package release, published under npm `beta` and `latest`; see the
[v0.4.14 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.14).
This release advances Agent Protocol to V14;
upgrade the complete package family together. Migration steps are in
[UPGRADING-TO-0.4.14.md](UPGRADING-TO-0.4.14.md).

- Add runtime approval-policy discovery and explicit session-opening selection for `host`,
  `provider_auto_review`, `provider_bypass` and `provider_accept_edits`, with per-composition support
  and effective-policy confirmation. Generic ACP rejects explicit normalized selections.
- Add optional `@agen-ai/provider-grok` with the controlled Grok Build 1.0.77 Docker composition
  and separately qualified host, native auto-review and bypass policies.
- Add optional `@agen-ai/provider-tools`, `@agen-ai/provider-claude` and `@agen-ai/provider-opencode`.
  The owned Claude and OpenCode drivers support `host` and `provider_accept_edits`: eligible
  structured workspace edits may proceed automatically; every shell command still requires approval.
  Codex and Cursor execution drivers remain unsupported. See the portable
  [approval-policy](https://github.com/trevor-nichols/agenai-agent-sdk/blob/v0.4.14/examples/approval-policy/HANDOFF.md) and
  [accept-edits](https://github.com/trevor-nichols/agenai-agent-sdk/blob/v0.4.14/examples/accept-edits/HANDOFF.md)
  qualification records for exact native tuples and limits.

- **Breaking:** advance Agent Protocol to **V14**. Add the `usage.observed` event and the required
  `capabilities.tokenUsage` declaration. Remove `cumulative` counters from `context.usage.updated`
  and `cumulativeFields` from its capability; occupancy no longer carries consumption. Replace
  collaboration `reported` counters with `{ kind: 'reference', scopeId }`. The live parser rejects
  V13 values; decode stored V13 history with its original decoder.
- Add `@agen-ai/agent-protocol/usage`: inclusive input/output counters with cache and reasoning
  subsets, per-counter `exact`/`at_least`/`unavailable` precision with closed reasons, views,
  scopes, snapshot epochs and revisions, origins, per-counter comparison identity, model
  attribution and finality.
- Add `@agen-ai/agent-runtime/usage`: the optional pure ledger (`createTokenUsageLedger`,
  `admitTokenUsageEvent`, `summarizeTokenUsageView`), `sumDisjointTokenCounts` and
  `createTokenUsagePendingBuffer`. Summaries subtract snapshots only from exact, comparable values
  with a known origin, and never add overlapping views.
- Runtime sessions validate usage on the existing turn reader and operation `onOutput` only. Add
  six `usage_*` contract error codes; invalid usage uses the existing cleanup owner, while
  unavailable usage keeps the native turn outcome.
- Owned Claude, owned OpenCode (Anthropic and OpenAI) and controlled Grok 1.0.77 report usage,
  qualified on Linux x64 and native-arm64 Docker Desktop. Generic ACP declares usage unsupported.
  Normalized usage for the raw Claude, Codex, Cursor, Grok and OpenCode sandbox CLI recipes is
  deferred.
- Add the credential-free [usage example](examples/usage/README.md) and `pnpm examples:usage`,
  now part of `pnpm test:examples`.

## 0.4.13 - 2026-11-08

- Report the Docker Desktop coordinator's `journal_invalid` reason `missing` only when no coordinator
  store exists for the Engine under the current macOS account. A store with only some of this Engine's
  files, or with a store directory that cannot be opened, now reports `corrupt`; both used to report
  `missing`. An application that records its own activation can now treat `missing` as proof that the
  coordinator holds no record. Applications that refuse every `journal_invalid` reason need no change.
- The coordinator helper now recognizes an absent store itself, so its source digest changes to
  `sha256:314ce150f0f29757fabf30f4890e134110b5c3752e7544517f1f995244a506eb`: prepare the
  coordinator helper again when upgrading. The administrative recovery helper and its source digest
  are unchanged.
- `DockerDesktopCoordinatorError` messages name the failure's reason, scope, source or resource, for
  example `Docker Desktop coordinator journal invalid (missing): no coordinator store exists for this
  Engine and macOS account.` Match on `error.failure`, not on the message.
- Agent Protocol V13, neutral sandbox recovery v3, public types, the coordinator journal format and
  existing backend identities are unchanged; see [UPGRADING-TO-0.4.13.md](UPGRADING-TO-0.4.13.md).
- All ten packages are published at `0.4.13` under npm `beta` and `latest`; see the
  [v0.4.13 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.13).

## 0.4.12 - 2026-11-07

- Take the Docker Desktop coordinator's external topology baseline from the first member observation
  backed by a running route observer, instead of from `activate()`, so Resource Saver can stay on.
  While any member is registered, later observations must match that baseline as strictly as before.
  After the last member retires, the next member starts a new live baseline, and coordinator state
  reports `awaiting_member_observer` until that member's observer runs.
- Take that baseline only once the VM has settled: both VM reads of one observation agree and no IPv6
  address is still tentative. A freshly booted Desktop VM finishes duplicate address detection on its
  own interfaces a second or two after its Engine starts; member startup waits for it within the
  30-second topology settlement bound instead of fencing on the first observation after the boot.
- While it owns no member, the coordinator's health check verifies host authority and the Engine
  identity seen at `activate()` without reading Engine networks, so foreign network changes during
  an idle period no longer fence it. A new member's allocation still reads a full Engine census.
- Report a replaced default bridge while members are registered, which proves an Engine restart, as
  `authority_lost` from source `engine`. A restart that first stops a running member still fences
  with that member's existing failure. A bridge deleted without an observer must be absent from the
  next live VM observation.
- Destroy a stopped sandbox whose Engine restarted while it was retained, including a Resource Saver
  VM reboot. A restart reloads a container's unset DNS lists as `[]` where creation reported `null`,
  which changed the container's ownership fingerprint and left its container and storage volume in
  place. Container fingerprints now record an empty DNS list as unset, so a fingerprint 0.4.11
  persisted still matches; any configured DNS server, option or search domain still changes it.
- Agent Protocol V13, neutral sandbox recovery v3, the coordinator journal format, public types and
  existing backend identities are unchanged. No helper source changed; see
  [UPGRADING-TO-0.4.12.md](UPGRADING-TO-0.4.12.md).
- Remove the native catalog publication gate added in 0.4.11. The release workflow no longer
  requires a per-version native catalog record or repack receipt; it still admits and retains the
  complete archive set before upload and verifies each publication, its provenance and registry
  signatures. The 0.4.11 records remain at the `v0.4.11` tag.
- At publication, all ten packages were coordinated at `0.4.12` under npm `beta` and `latest`; see the
  [v0.4.12 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.12).

## 0.4.11 - 2026-11-03

- Retain exact tagged workflow archives before native catalog admission. A reviewed packaging-only
  receipt can admit those same bytes through guarded recovery; original native evidence and all
  executable inputs remain fixed, and registry publication still requires the complete native gate.

- Accept one bounded printable CONNECT User-Agent as inert metadata, independent of provider or
  version, while preserving destination, Host, duplicate, credential and framing restrictions.
- Qualify the installed native-arm64 Desktop helper and Grok 1.0.70 no-Task remote catalog
  refresh, observing Grok 4.7 and Grok 4.7 Build Fast with complete cleanup. This does not broaden
  the separate pinned 1.0.62 task-execution recipe.
- Require exact retained native evidence before publication, including artifact recovery. An
  explicit repack receipt permits inert documentation and dependency-map ordering changes only
  after reconstructing the original payload commitments; conditional export order is preserved.
- Pass native Linux standalone and packed-consumer checks. At publication, all ten packages were
  coordinated at `0.4.11` under npm `beta` and `latest`; existing helper images require the explicit [rebuild/upgrade steps](UPGRADING-TO-0.4.11.md).

## 0.4.10 - 2026-11-02

At publication, all ten packages were coordinated at `0.4.10` under npm `beta` and `latest`. See the [v0.4.10 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.10).
Read [UPGRADING-TO-0.4.10.md](UPGRADING-TO-0.4.10.md) and the
[operator runbook](examples/sandbox/recovery/README.md). Agent Protocol V13, neutral sandbox
recovery v3 and existing backend identities are unchanged.

- Add explicit cleanup-only administrative recovery for an unresolved entered container create
  on the fixed stock native-arm64 Docker Desktop profile. The caller owns graceful stop/start;
  native producer termination, fresh boot, healthy restoration and exact transport/store evidence
  must precede absence settlement. No create replay or automatic Docker lifecycle is introduced.
- Preserve original canonical authority and immutable evidence through separately named recovery
  envelopes, bounded helper succession and final clean handback. Interrupted operations retain
  their original owner; a clean terminal result can be verified from a fresh process.
- Correct stock shutdown-helper observation, bounded log rotation and component-local restoration
  classification. Console bytes remain covered without imposing init-log framing.
- Qualify actual original recovery and independent clean confirmation on the recorded tuple,
  preserving seven earlier failures. Publication and downstream adoption remain separate.

## 0.4.9 - 2026-11-01

At publication, release `0.4.9` coordinated all ten packages under npm `beta` and `latest`. See the [v0.4.9 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.9).
Agent Protocol V13, recovery v3, journal format, native helpers and backend identities are unchanged.
Read [UPGRADING-TO-0.4.9.md](UPGRADING-TO-0.4.9.md).

- Keep dependency-ordered uploads and original artifact retention, then verify publication in
  batches of at most three before signature auditing or stable promotion. Every original
  archive, manifest and provenance check remains mandatory; recovery retains exact accepted bytes.

- Repair original-owner cleanup after an entered coordinated Desktop delete or helper shutdown
  rejects. Fence the group before releasing its physical operation slot, retain the exact pending
  receipt, and reconcile subsequent cleanup through the original owners. This covers failed
  dispatch, lost deletion responses and repeated cleanup failure without a recovery-format change.
  A peer's already-entered stop can report its own cleanup failure; join that attempt and retain
  its owner for retry after the original effect settles.

## 0.4.8 - 2026-11-01

All ten published packages are coordinated at `0.4.8`; npm `beta` and `latest` select this release.
The opt-in Docker Desktop coordinator supports concurrent restricted sandboxes. See the
[v0.4.8 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.8). Agent Protocol V13 and recovery v3 are unchanged; existing Desktop v6 and Linux v5
owners keep their behavior. Read [UPGRADING-TO-0.4.8.md](UPGRADING-TO-0.4.8.md).

- Add `createDockerDesktopCoordinator`, `prepareDockerDesktopCoordinatorHelper` and
  `createCoordinatedDockerSandboxBackend`. Up to four restricted native arm64 or Rosetta amd64
  members share one Desktop Engine under native same-user exclusion and a durable canonical
  journal, with private `/28` allocation that broker denial already covers.
- Member helper or control loss stays local when a surviving observer proves the shared topology
  unchanged; shared authority loss fences every member while keeping each cleanup owner. A fresh
  process recovers members only through `reopenCleanup()`, with no execution authority.
- Coordinated members use backend revision `engine-1.52-v7-<profile>`. Legacy factories return
  `conflict` for v7 records, and coordinated backends never adopt v6 records.
- Enforce the coordinator's freshness deadline independently of pending holder commands and
  topology observations, retaining their original settlement ownership after fencing.
- Retain attempted member work scopes through journal acknowledgement failures so original
  cleanup can settle initialization, primary, writer and export ownership without replay.
- Include already admitted member cleanup in `settle()`, through local queues and fenced-cleanup
  handoffs, without extending its finite cut to later cleanup requests.
- Close and join never-started egress helper attachments without a STOP/lease wait, preventing
  cancelled startup from holding the shared topology slot until healthy peers are fenced.
- `@agen-ai/sandbox` readers stopped by `stop()` now fail with a typed `SandboxOperationError`
  (`cancelled`, or the infrastructure failure recorded before stop) instead of Node's premature
  close; `@agen-ai/sandbox/backend` exports `reconcileSandboxRecovery`.
- Desktop host identity leaves out IPv6 link-local addresses and boot time, so AWDL address
  rotation and wall-clock steps no longer fence a Desktop owner. Coordinated member removal
  accepts each stored stage of Moby 29's endpoint retirement and the returned veth peer, and
  settles only on the exact empty network.
- Native arm64, Rosetta and both mixed Desktop orders passed the concurrency campaigns, with
  Desktop and real Linux x64 regressions. Exact scope and carried results are in the
  [coordination record](examples/sandbox/HANDOFF.md#concurrent-desktop-coordination-native-campaigns-2026-10-31).
  The later freshness, work-scope, cleanup-settlement and helper pre-start closure repairs have
  source regression coverage and retain separate applicability from those native-qualified archives.

## 0.4.7 - 2026-10-29

At publication, all ten packages were coordinated at `0.4.7`, with npm `beta` and `latest` selecting that release.
Complete API-key and existing-login Docker recipes are available for all five native harnesses.
See the [v0.4.7 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.7). Protocol V13 and recovery v3 remain unchanged; read
[UPGRADING-TO-0.4.7.md](UPGRADING-TO-0.4.7.md).

- Add Claude OAuth-token/saved-account and Grok native subscription-account selection.
- Add OpenCode provider/model-specific key or native OAuth import into fresh private state, and
  Cursor native account-token/file selection; preserve existing synchronous key interfaces.
- Add explicit access-only Grok/Codex/OpenAI-OpenCode projections for existing active host logins.
  Reject OpenCode access-only credentials already inside its five-minute native refresh window.
- Retain forty required real key/account normal/cancellation passes across Linux x64 and Desktop
  arm64, four additional configured OpenCode-key passes, invalid-account controls and exact cleanup.
  Evidence and native-input limitations are in the [parity record](examples/sandbox/HANDOFF.md#authentication-parity-native-campaigns-2026-10-28).

## 0.4.6 - 2026-10-28

At publication, all ten packages were coordinated at `0.4.6`, with npm `beta` and `latest` selecting that release.
Agent Protocol remains **V13**. See the [v0.4.6 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.6) and read
[UPGRADING-TO-0.4.6.md](UPGRADING-TO-0.4.6.md). There is no recovery-format change and no migration
from `0.4.5`.

- Retire an observed-absent ACP process-group ID before stream closure, preventing later cleanup from signaling a reused ID. This post-native correction has separate fresh source/packed regression proof; it does not relabel the retained native campaign.
- Add explicit credential reuse for sandboxed native harnesses in `@agen-ai/sandbox/node`: a bounded
  stable reader for a caller-selected credential file and a same-process bootstrap that writes one
  private ephemeral guest file before the native process starts. Nothing is discovered, persisted or
  written back to the host.
- Restricted HTTPS now accepts a CONNECT `Host` header without the default `:443` port, which Node's
  `fetch` sends. The request line still selects the destination; every other rule is unchanged.
- Public examples add credential recipes for Claude Code, Codex (API key or a quiescent ChatGPT
  `auth.json`), Grok Build, OpenCode V2 and Cursor CLI, with secret-free preflight facts and egress
  derived from the sandbox's effective network policy.
- The five API-key recipes passed twenty normal-task and entered-native cancellation cases across
  Linux x86_64 and Docker Desktop native arm64 under restricted HTTPS, with explicit Engine HTTP 404
  cleanup evidence. All four Codex saved-login cases remain deferred to a future quiescent session;
  see the [qualification record](examples/sandbox/HANDOFF.md#credential-reuse-native-campaigns-2026-10-28)
  for the exact tuples, retained attempts and limitations of the predecessor evidence.

## 0.4.5 - 2026-10-27

At publication, all ten packages were coordinated at `0.4.5`, with npm `beta` and `latest` selecting that release.
Agent Protocol remains **V13**. See the [v0.4.5 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.5)
and read [UPGRADING-TO-0.4.5.md](UPGRADING-TO-0.4.5.md) before migration. The selected patch
version includes explicit sandbox contract changes requiring caller/driver updates.

- Add opt-in Linux x64 restricted HTTPS CONNECT with exact destination policy, pinned local
  route authority, separate immutable relay/broker helpers and fail-closed infrastructure loss.
- Add explicitly granted live workspace stat/list/read/write through a descriptor-anchored
  native helper, bounded streams, precise publication/uncertainty receipts and whole-owner cleanup.
- Add opt-in confined symbolic-link transfers, links-last publication and disk-backed namespace
  validation while retaining default rejection and no-follow live/exact-file operations.
- Advance cleanup records to v3 with Linux `engine-1.52-v5-linux-x64` and Desktop
  `engine-1.52-v6-*` revisions, with at most nine exact owned roles including Desktop `route_observer`. Drain old records with their matching controller; no conversion or replay.
- Add consumer-owned captured preview/listing, Grok ACP file-scope and exact Claude SDK spawn
  examples. Vendor authority remains optional and explicit; the neutral packages acquire no
  provider credential, host filesystem callback or product workflow.
- Record separate Linux native scripted and API-key tool/cancellation qualifications for the
  exact Claude/Grok compositions. The real account campaign used private qualification-only
  gateway tooling; it proves neither arbitrary auth routes nor billing or hostile-guest secrecy.
- Provide installed helper-context proof and the [platform/consumer handoff](examples/sandbox/HANDOFF.md).
- Record the exact [M3/macOS 26.5.1 baseline](examples/sandbox/HANDOFF.md#recorded-mac-baseline-2026-10-26):
  native arm64 and AVF/Rosetta amd64 each passed 30 checks and the installed two-turn controlled
  ACP example; internal and external APFS each passed all 183 host tests without skips. Pinned
  Grok 1.0.62 passed version/hash and eager initialization only. Desktop live files have a separate
  18-case installed campaign per profile. Separate [MS004 r2 native campaigns](examples/sandbox/HANDOFF.md#desktop-preserving-transfer-native-campaigns-2026-10-27)
  passed all 136 preserving-transfer cases on each Desktop profile, across both APFS roots and
  workspace layouts, with complete cleanup and 230 final-empty scopes per row. Separate
  [MS005 N12/R2 restricted-HTTPS campaigns](examples/sandbox/HANDOFF.md#desktop-restricted-https-native-campaigns-2026-10-27)
  each passed 26 installed cases and 98 final-empty scopes on the exact IPv4-only caller-quiescent
  tuple. Separate MS006 native N2/Rosetta R1 generic combined campaigns passed thirteen cases
  and 62 final-empty scopes each on packed-ms006-r3; real Linux x64 R1 passed eleven combined
  cases plus fresh eighteen-case live-file and 68-case preserving-transfer rows. The same
  public workflow covers normal completion, entered-write cancellation and fresh-process
  cleanup from exact original/SDK-returned settled checkpoints without replay. Fresh MS006 Linux
  network R1 separately passed 46 network/recovery cases and 378 independent absence observations
  against the current installed candidate/controller. Mac datasets, large-workspace
  scale, native model/authentication and Battle Bots/Electron integration remain unqualified.
- Preserve leading U+FEFF in filesystem names, link targets and metadata identities at the five affected UTF-8 decoding boundaries.
- Preserve the original Engine upload-producer error when a request-origin aborted transport
  wrapper has that exact producer error as its cause. Join producer cleanup before returning;
  distinct cleanup errors remain aggregated. This narrow derived-abort repair changes no public
  API, transfer protocol or recovery revision.

## 0.4.4 - 2026-10-24

This release advances Agent Protocol to **V13** with native structured final responses and adds
optional history and explicit optional sandbox execution. Managed store contract 4 and SQLite format 3 remain unchanged.
All ten published packages and SDK dependency ranges are coordinated at `0.4.4`; npm `latest`
and `beta` select that complete release. History and both sandbox packages complete their first
publication with verified trusted publishers; temporary setup stages have been removed. Package
publication makes no private deployment change. See the
[v0.4.4 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.4) and
[UPGRADING-TO-0.4.4.md](UPGRADING-TO-0.4.4.md).

### Added

- Add explicit single-subtree export with targeted Docker archive reads, checked ancestors and workspace-relative output paths.

- Add optional `@agen-ai/sandbox` and `@agen-ai/sandbox-docker` packages with a separate
  `@agen-ai/sandbox/acp` bridge. The neutral root has no Docker or ACP requirement; all backend
  authority is explicitly supplied. Extend export, release admission and packed-consumer checks to
  the exact ten-package release while leaving the core/runtime dependency graph unchanged.
- Add the credential-free [sandbox walkthrough](examples/sandbox/README.md) and reusable
  example lifecycle. One native connection/process and one SDK session support multiple turns;
  eager materialization, whole-compute stop, retained-file export and final destruction share
  exact cleanup ownership. Persisted recovery restores cleanup only, without execution replay.
- Add exact local Docker image admission and finite CPU, memory, PID, tmpfs, stream and transfer
  policy, disabled ACP host facilities, and explicit isolated or broad outbound networking.
  Arbitrary workload image ENV metadata and host mounts are not admitted; required hard workspace quotas reject before reservation until native enforcement is qualified.
- Add `generateObject` through the explicit `@agen-ai/agent-runtime/generation` entrypoint.
  It borrows a validated instance, owns one fresh session/turn and its output reader, decodes an
  authoritative JSON object and closes the session before returning a typed value. The caller
  retains instance disposal, credentials, tool/sandbox policy and application persistence.
- Add the bounded `agenai.output-schema.v1` JSON Schema draft 2020-12 profile, neutral
  `createAgentOutputDefinition` and explicit `/zod` `zodOutput`. Inference comes from an actual
  decoder/schema; decoders must preserve the JSON value and successful results are deeply frozen.
  The Zod convenience rejects transforms, refinements, defaults, coercion, optional fields, and
  string/array length checks. Neutral string and array bounds remain supported.
- Add the public [title-generation example](examples/generate-title.ts), compiled and executed
  from installed tarballs using only public entrypoints. It saves a typed title only after session
  cleanup. Add deterministic installed failure, scope, deadline, observer, decoder, interaction and
  cleanup-retry qualification without native model calls.
- Add an explicit public Grok Build 1.0.62 structured-output mapping through stable ACP
  `schema-v1.23.0`. Installed real-backend proof covers title/rich objects, a changed per-turn
  schema, ordinary text afterward and independent cleanup on its exact qualified tuple.
- Add optional `@agen-ai/agent-history` with plain contracts/parsers, explicit `/zod`, custom driver
  composition, scoped catalogs, metadata lookup, transcript/run views, separate native search
  ports and individually enabled saved-session management. Imports remain inert and native
  dependencies are optional peers for their selected constructors.
- Add qualified explicit readers for Claude SDK 0.3.306 / Code 2.1.306, Codex app-server 0.163.0,
  OpenCode V2 2.1.2, Cursor SDK 1.0.40 JSONL/SQLite local stores and Grok Build 1.0.62. Generic
  ACP stable `schema-v1.23.0` provides negotiated catalog discovery only.
- Preserve live coverage, native retention/omissions, stable native anchors when available and
  instance-sealed pagination. Metadata matching retains each provider's native title semantics;
  only the qualified Grok mapping supplies ranked native content search. No SDK index or private
  parser fallback is introduced.
- Require explicit management selection and exact accepted effects. Preserve applied native
  receipts across later failures, return honest unknown outcomes after uncertain dispatch,
  fence further mutation without replay, and retain cleanup ownership until native work settles.
- Add reusable public browsing and explicitly configured Claude examples with packed-consumer
  acceptance across isolated compositions. Browsing needs no runtime session or model turn;
  stored tools, instructions and attachment references remain inert.

### Changed

- Replace array file transfer with streaming `importTree` / callback-scoped `exportTree`, optional
  caller quotas and no implicit total transfer timer. Preserve exact-length/body ownership,
  provisional export completion, bounded external metadata sorting and retryable spill cleanup.
  Add explicit `@agen-ai/sandbox/node` spill storage; Docker requires `spillDirectory` and uses
  profile-bound backend revisions `engine-1.52-v4-<profile>`. Exact-file exports read only admitted selected paths.
- Add exact borrowed read-only image datasets under `/datasets/<name>` on Engine 29.1.4+ with the admitted containerd/overlayfs image store, with separate private writable workspaces and no automatic pull or borrowed-image deletion.
- Add explicit `workspaceDiskQuota` no-request/required allocated-block policies. Required enforcement rejects before reservation on the current unsupported backend; positive quota support remains deferred.
- Bind cleanup recovery v2 to a separate immutable configuration digest covering profile, user, workload image and dataset attachments. Legacy records are rejected before effects.
- Add explicit Docker controller/daemon/image profiles: existing `linux-x64` default and
  Apple Virtualization native-arm64/Rosetta-amd64 candidates. Bind recovery to the selected
  profile; old and cross-profile revisions reject before Engine access. Desktop settings are
  explicit caller assertions, separate from Engine observations. Actual Mac qualification is
  pending; a portable installed-consumer lane and daemon-side cleanup observer support the
  documented Mac handoff without changing the full Linux proof lane.
- Remove universal cumulative process-traffic and 256 MiB tmpfs ceilings while retaining explicit
  CPU/RAM/PID resources and bounded stdin/output staging. Docker archive encoding currently
  represents single files through `8 GiB - 1`; aggregate workspace size has no SDK ceiling.

- Default sandbox execution to `until_stopped`, with no implicit execution or idle timer. Add
  explicit `{ kind: 'deadline', timeoutMs }` execution policy without a business-duration ceiling,
  including timer-safe multi-day durations. Transfers accept optional per-call `deadlineAt`;
  retired `deadlines.executionMs` and `operationMs` inputs must migrate and are rejected. Input types permit
  omission while parsed policies always carry the normalized choice. Smoke/eval budgets remain
  explicit application configuration; resource, stream, cleanup and recovery safeguards remain.
- Add explicit `/node` directory imports with descriptor reads and staged directory exports.
  Export reserves a fresh private namespace, publishes its `files` child only after complete
  validation, preserves existing destinations and retains local cleanup retry ownership.
  Caller-owned source hierarchies must be stable and quiescent; no snapshot guarantee is added.
- Preserve omitted ordinary ACP turn deadlines without a provider prompt timer. Caller-selected
  `deadlineAt` uses native-confirmed cancellation and supports dates beyond Node's timer range.
  Retire provider `promptTimeoutMs`; move finite execution budgets to caller turns and use separate
  finite `terminalWaitTimeoutMs` for host terminal waiting. Direct transport requests keep finite
  defaults and may explicitly select `lifetime: 'until_settled'`, mutually exclusive with numeric
  timing fields. Pending request, response, cancellation and cleanup ownership remain enforced.
- Advance current live protocol envelopes from V12 to V13. Require
  `turns.structuredOutput` capability and `turn.completed.payload.structuredOutput` result variants
  for every adapter, including explicit unsupported/not-requested declarations. Add optional
  scope-correct output requests to fresh create and turn inputs; structured resume/branch remain
  unsupported. Historical decoders preserve old stored data without accepting old live envelopes.
- Keep native execution outcome separate from structured-result availability. Missing, refused,
  incomplete, invalid, mismatched, oversized or exhausted native output never becomes a typed
  success. There is no prompt-only fallback, automatic repair or automatic replay.
- Bound generation, observers, request handling and cleanup independently. Retain exact callable
  cleanup ownership and primary errors/results after incomplete cleanup; an abort or uncertain
  response does not authorize repeating generation.
- Admit only the complete matching ten-package source/archive set before publication can begin.
  Reject incomplete, foreign, duplicate or mixed-version artifacts. The public root stays private.
- Preserve the distinction between historical development archives and the published ten-package
  release. Retain exact release bytes, provenance and registry-consumer proof separately from
  native qualification. All ten package names have verified trusted publishers with publication
  and staging permissions, without separate dist-tag promotion permission.

### Fixed

- Complete Docker resource cleanup when cancellation or persistence failure occurs after a
  `creating` checkpoint but before create dispatch. Only the original owner's dispatch record
  proves that no effect entered; recovered uncertain acquisitions retain their existing safeguards.
- Preserve process streams while Docker reports a non-running exec with a null exit code after
  upgrade. Wait for a numeric terminal status under the selected execution policy without replay.
- Keep generation request handlers active when a provider expiry falls beyond the generation
  deadline. Only earlier provider expiries need a separate timer, avoiding Node timer overflow
  for distant valid dates while preserving timely expiry and rejection of late answers.

### Qualification limits

Sandbox backend and installed proof covers Linux x86_64 / Node 24.18.0 / rootful Docker Engine
29.1.3 API 1.52, cgroup v2/systemd, default seccomp, AppArmor and private cgroup namespaces.
Separate Grok Build 1.0.62 (`1474f9cbdd91`) API-key evidence covers four portable turns: exact file
task and follow-up, a fresh isolated repeat, and cancellation after observed content. It records
six delivered once-only approvals and independent compute absence before export plus complete
retained-resource absence after destruction. The [Docker package README](packages/sandbox-docker/README.md#qualification-scope)
records the exact binary identity, requested model/reasoning and scope. This does not qualify
other providers, subscription authentication, fleet execution or billing. Hosted Docker CI results,
credential-free source/packed checks and authenticated native evidence retain their separate
workflow, artifact and qualification identities.

Native evidence remains specific to the recorded Linux x86_64 / Node 24.18.0 tuple and exact native
inputs. The portable root supports Node >=22; Cursor construction requires Node >=22.13. Cursor
IDE/legacy CLI stores and cloud replay are unqualified; the sampled retained cloud stream returned
HTTP 410 and no cloud constructor ships. Grok mutation proof covers only the owned unauthenticated,
networkless, caller-quiescent local composition. Native read storage effects remain explicit.
Structured-output public qualification uses Grok Build 1.0.62 (`1474f9cbdd91`), `grok-4.3`, low
reasoning and xAI API-key authentication through installed matching `0.4.4` packages. Private
Codex app-server 0.163.0 and Claude SDK 0.3.269 / Code 2.1.269 have separate diagnostic native
proof; no public Codex/Claude provider ships and production admission/containment remains
unqualified. Claude history's 0.3.306 / 2.1.306 tuple remains separate. Generic ACP, OpenCode and
Cursor structured execution remain unsupported. Successful values guarantee accepted shape and
local decoding, not factual truth, completion of every invocation, backend call count or billing.

The private monorepo's Host V26/catalog V18/Agent13 successor and immutable V25 recovery are
source changes only. Public packages do not enable private member/managed structured requests,
deploy services, migrate production storage or activate a fleet. Prior MS009 history example/native
evidence retains its original archive identities; current installed assembly and structured-output
proof are separate. No qualification establishes arbitrary stores/platforms or history backend
authentication/billing. First-publication setup and trusted-publisher verification for history
and both sandbox packages are complete for this release; future operations require authorization.

## 0.4.3 - 2026-10-20

This coordinated patch keeps Agent Protocol V12, managed store contract 4 and SQLite
format 3. Upgrade all seven packages together; no envelope or storage migration is
introduced. See [UPGRADING-TO-0.4.3.md](UPGRADING-TO-0.4.3.md).

### Fixed

- Reserve the shared execution slot for immediate idle-session operations so they
  cannot overlap caller turns or native continuations. Exact cached idempotent
  results do not reserve another execution.
- Start native quiescence before close joins entered operation work and awaited
  output. Entered failures preserve uncertainty and cleanup ownership.
- Accept provider-owned retry observations through the operation's exact output
  correlation without creating a conversational turn.
- Keep a retired managed-request presentation signal aborted across Node 24 garbage
  collection; request retirement cannot silently restore presentation eligibility.

### Added

- Add a public-entrypoint operation walkthrough with exact discovery/revision,
  confirmation, awaited observations, no-effect completion and cancellation.
  Eight synthetic cases compile and execute against packed core SDK artifacts.
- Retain the exact complete release archives and source lockfile before npm upload.

### Scope

The private Claude adapter's manual/automatic compaction implementation and host
policy are outside the public package inventory. This release adds no public Claude
constructor or universal compaction method. Existing native qualification retains
its original artifact/version scope; current-source checks and packed examples do
not establish new native/backend authentication, billing or deployment claims.

## 0.4.2 - 2026-10-17

This coordinated release advances all seven packages to `0.4.2` and Agent Protocol
to V12. Review [MIGRATING-TO-0.4.2.md](MIGRATING-TO-0.4.2.md) for the protocol and
session-response changes before upgrading the installed package family together.

### Added

- Add `request.unavailable` to retire an exact turn request while preserving the
  original output reader, unrelated work and independently entered answer receipts.
- Add typed session forms and plan reviews alongside decisions, with tagged
  responses, exact offered actions and plan identity/revision validation.
- Add explicitly supported native continuations that share the caller-turn
  execution slot. A host must install an execution owner and start reading output
  before the work-starting response is dispatched; no extra prompt is synthesized.
- Add bounded adapter FIFO ownership for native callbacks, including withdrawal
  of displayed or queued requests and retained callback/write settlement.
- Add explicit `until_withdrawn_or_closed` human waiting for supporting adapters.
  The default remains five minutes; provider expiry, response/cleanup deadlines
  and retained-work limits remain independent.
- Add core-only and ACP session-continuation examples, updated live-request
  examples, and matching packed-consumer coverage through public entrypoints.

### Changed

- Advance current protocol envelopes to V12 and managed store contracts to 4.
  SQLite physical format remains 3. Historical records retain their original
  decoder and delivery evidence; changing a version field is not a migration.
- Require tagged session decision responses and exact support declarations for
  opening operation, request kind and continuation timing. Missing support remains
  unsupported. Core packages retain their existing dependency boundaries.

### Fixed

- Keep request availability separate from response delivery, continuation outcome
  and cleanup. Withdrawal never rewrites an entered receipt or permits answer replay.
- Fence retired IDs through a shared bounded session-generation census and retain
  actual producer, callback and response ownership until cleanup has joined them.

### Qualification

- Retain 15 selected genuine vendor-executable cases with scripted local model
  responses and fixture credentials. These establish their recorded native/SDK
  compositions, not real backend authentication, inference or billing.
- Qualify the exact selected Grok Build `1.0.60` resume/plan-review continuation
  after opening, with automatic parent wake disabled and the recorded single-worker
  limits. Simultaneous native Grok callbacks entering the SDK FIFO remain
  unqualified under the accepted qualification amendment; controlled generic FIFO
  and genuine Claude FIFO evidence are separate.
- The Claude SDK `0.3.301` / Claude Code `2.1.301` composition is diagnostic and
  does not add a public Claude provider. Native human-wait observation is bounded
  to 250 ms and does not qualify arbitrary native waiting.
- Preserve the exact earlier Grok `1.0.50` trust/remembrance evidence and recorded
  resource-limit warnings. Publication does not expand those scopes or deploy the
  private V25 host source.

## 0.4.1 - 2026-10-15

This coordinated release advances Agent Protocol to V11. All seven packages are published
at `0.4.1`, selected by npm `latest` and `beta`. See
[MIGRATING-TO-0.4.1.md](MIGRATING-TO-0.4.1.md) before adopting the new lifecycle surface.

### Added

- Add the closed `AgentApprovalConsequence` union. Precise options carry a `scoped` consequence;
  provider-managed remembrance carries explicit unknown duration and applicability with a bounded
  explanation. Supported approval capabilities declare `providerManagedRemembrance`; existing
  default once-only ACP mapping declares false.
- Add constructor-selected ACP permission mappings: an exact Grok 1.0.50 edit profile and a bounded
  complete-menu declaration for inspected peers. Both preserve exact native option IDs, unknown
  remembered boundaries, remembered denial versus cancellation and the original output reader.
  Selected identities and complete menus are validated; the default remains once-only.
- Add core-only `examples/remembered-approvals.ts` and optional
  `examples/remembered-approvals-acp.ts`, with matching example commands. The synthetic walkthroughs
  display explicit unknown remembrance bounds, select exact offered IDs, retain the original output
  reader and join cleanup. The controlled ACP peer records actual correlated replies for remembered
  allow, remembered deny and cancellation; neither example claims native persistence. Packed
  consumers compile and run the same sources, preserving the core-only three-package installation.
- Add bounded neutral workspace decision requests, offered choices, explicit grant/decline
  consequences and exact-choice parsers. Persistent provider-managed workspace grants declare
  that they may affect other sessions; decline keeps configuration gated without promising
  revocation or a persisted denial.
- Add optional runtime `sessionInteractions` support per opening operation and request kind,
  with an early `interactions.onRequest` handler, bound response receipts, presentation signals
  and terminal observation. Opening can return with a live outside-turn decision and no model
  turn. Omitted support remains unsupported and ordinary no-handler callers retain their path.
- Bound retained requests/bytes, expiry, responses and cleanup observation. Preserve actual
  callback, response and producer ownership through terminality; uncertainty fences mutation
  without authorizing response replay. Failed opening and cleanup retain exact callable owners.
- Add the explicit Node `grok-folder-trust-v1` create-only mapping for a genuine direct native
  executable with exact `agent --no-leader stdio` arguments. It requires an early handler and a
  host-supplied exclusive descendant-owning execution boundary before materialization. Injected
  or shared connections, selected-profile resume/branch, interactive materialization and
  outside-turn forms/authentication remain unsupported.
- Add the typed `NodeAcpExecutionBoundary` reservation/start/release port and retained
  `NodeAcpExecutionCleanupError`. Failed acquisition or initialization cleanup stays retryable
  through the registry error's exact cause, including failure before a registry is returned.
- Add a maintained typed Linux execution reference using systemd, cgroup v2 and Bubblewrap.
  Controlled proof and independent close checkpoints cover its declared host/tooling tuple;
  Linux dependencies remain outside the published packages and core imports.
- Add `examples/lifecycle-interactions.ts` and `pnpm examples:lifecycle-interactions`, a core-only
  credentialless walkthrough that retains a question after opening, answers its bound handle,
  observes terminality and joins cleanup without invoking a turn. Packed consumer coverage uses
  public entrypoints, including retained opening and startup-cleanup failures.

### Changed

- Advance serialized protocol envelopes to V11 and reject older live protocol values. Approval
  options replace flat `persistence`/`scope` fields with `consequence`; adapters must update their
  options and approval capability declaration together. Managed store contract and SQLite format
  remain 3. Exact offered-ID selection, once-only response entry and receipt meaning are retained.

### Fixed

- Start native quiescence before joining session-interaction callbacks and entered responses.
  Cleanup timeouts bound observation while retaining the actual cleanup and retry owner.
- Preserve exact startup-cleanup errors through runtime registry materialization failures.
  Successful request delivery or terminality no longer substitutes for workload cleanup.

### Qualification

- Qualify SDK03 remembered edits through the exact installed seven-package `0.4.1`/V11 set and
  genuine Grok Build `1.0.50` (`c58f321264ba`) with the selected edit mapping. One session's
  once-only edit, once-only repeat, remembered edit, exact repeat, neighboring owned file and
  uncovered terminal action have request counts `[1, 1, 1, 0, 0, 1]`, exact native reply correlation
  and actual fixture effects. An isolated loopback model fixture uses no real account credentials
  or paid/backend inference. Each successful SDK close has an independent empty checkpoint of the
  same physical cgroup before registry/host disposal, with the controller alive and no earlier
  external intervention.
- Qualify a separate retained-state SDK03 attempt with a fresh native process and native session:
  the edit asks again and runs after its exact once-only answer. Process and session change together;
  duration and applicability remain unknown. General matching, separate projects/profiles,
  remembered denial, terminal remembrance and revocation remain unqualified. Exact native-used
  archive/report identities are recorded in the
  [provider README](https://github.com/trevor-nichols/agenai-agent-sdk/blob/v0.4.1/packages/provider-acp/README.md#qualified-remembered-edit-scope-sdk03).
- Preserve the earlier SDK02 grant, decline and pending-close qualification for its distinct
  retained `0.4.1`/V10 artifacts and exact Grok Build `1.0.50`
  (`c58f321264ba`), no-leader Node mapping, modern stable ACP `schema-v1.23.0`, API-key,
  Linux x86_64 kernel `7.0.0-38-generic`, Node `24.18.0` and frozen execution/dependency tuple.
  Grant has separate vendor-file effect proof; decline proves local delivery and absence of
  grant. Each SDK close has an independent same-cgroup empty checkpoint while the consumer is
  alive, followed by host retirement without external intervention.
- For that SDK02 session-lifetime proof, keep native wire correlation and prompt counts unobserved.
  Separate controlled peers prove
  wire behavior and no-prompt execution, while frozen native consumers invoke no SDK turn.
  Later documentation or packing can change archive identities; new `0.4.1` tarballs are not
  automatically the retained native-qualified artifacts. This scope grants no publication,
  consumer application integration, other pairing or private execution qualification.

## 0.4.0 - 2026-10-13

This coordinated release advances Agent Protocol from V9 to V10 while preserving explicit entrypoints
and core dependency boundaries. It introduces the four optional packages alongside the core set.

### Added

- Replace the segmented session API with synchronous `startTurn` reservation and one lazy execution.
  Its output reader remains live through pending requests; execution-owned `resolveRequest` returns
  independent delivered, rejected or uncertain receipts. Exact request claims prevent duplicate
  callbacks, and close starts native quiescence before joining entered controls. Public ACP and
  managed delegation use the same continuous execution contract. Managed store contract 3 and
  reference SQLite format 3 preserve historical receipts through explicit offline migration.
- Add `examples/live-request-output.ts` and `pnpm examples:live-request-output`. The packed,
  credentialless walkthrough holds an exact request open until unrelated progress is observed,
  then accepts its answer while one reader owns later output, true terminality and joined cleanup.
  Complete the published-`0.3.1` migration guide with independent human handling, exact rejected
  request availability, cancellation/uncertainty boundaries and retained cleanup ownership.
- Add bounded provider-neutral failure categories and strict recovery hints to `AgentError`, retaining
  its root imports and parsers. Category and recovery are required; the former `retryable` field is
  removed. Observed quota references reuse the account-quota reset contract. Live V10 parsers reject
  V9 values; historical records retain their recorded decoder.
- Add nonterminal turn-scoped `runtime.retrying` observations with provider ownership and optional
  retry counters and delay. Counters exclude the original attempt and are local to each provider retry
  operation. Remove `retryable` from `runtime.warning`. Recovery hints and observations grant no replay
  authority and do not alter uncertainty, retirement or cleanup ownership.

- Add optional `@agen-ai/agent-orchestration` with inert certified target catalogs and a pure
  developer/user policy resolver. Managed delegation defaults disabled, developer exclusions default
  empty, fast starts unselected, and no model/reasoning ceiling is imposed. Exact selections, unknown
  semantics and source revisions remain explicit; native subagents retain their independent policy.

- Add scoped managed task execution over the validated runtime registry, bounded volatile storage,
  exact-reference descendant ceilings, host-only live request handles and truthful steering/cancellation
  outcomes. Atomic outcome/notification and critical cleanup capacity are independent of observation
  storage. The explicit `/store-adapter` entrypoint shares closed transition rules with storage adapters.
  Host authority, resource leases and configuration attestation gate child execution, including applying
  the selected configuration before its first prompt. Parent turns do not own child lifetime.
- Add default `collect` completion and explicit compatible parent-inbox ports for `next_turn` and
  `automatic`. Keep child outcome, deduplicated inbox acceptance and authorized parent dispatch separate.
  Inspect lost acknowledgments before retry, preserve results after revocation/expiry, and never replay
  uncertain child execution or parent dispatch. `collect` requires no inbox, including with durable
  storage; any inbox configured for durable storage must be durable. Bounded latest delivery
  claim/receipt slots keep bookkeeping finite.
- Add scoped `delegation_targets`, `delegate_task`, `task_status`, `task_send` and `task_cancel` tools
  through `createDelegationHostBinding`, with bounded projections/waits and durable operation IDs.
  Disabled policy returns no binding; enabled-empty policy explains the empty catalog. Cached tools
  enforce current authority while preserving authorized result/control access. SDK-generated internal
  guidance requires no user-facing prompt template and uses truthful declared placement. Native tools
  and subagents remain independent.
- Add the explicit orchestration `/mcp` entrypoint with an owned loopback HTTP bridge using pinned
  `@modelcontextprotocol/sdk@1.29.0`. Share the scoped handlers and runtime argument/result validation;
  keep imports inert, bearer credentials host-only, and tool/server guidance distinct from trusted
  system/developer instructions. Binding release drains calls without disposing managed tasks.
- Add `isAgentProviderSessionCleanupErrorFor` to identify retained opening-cleanup ownership
  against the exact create/resume/branch input, without treating a foreign propagated error as the current
  owner. `AgentProviderSessionCleanupError` retains failed candidate cleanup without requiring host tools;
  the existing binding-specific error remains its compatible subclass. Adapters can report owned
  partial-opening cleanup with `createAgentProviderSessionCleanupError` and the exact opening input.

- Add optional session-local host tools and instruction bindings to the runtime SPI. Validate
  bounded JSON schemas, invocation arguments and results; declare adapter transport and instruction
  placement support; and retain binding ownership through create/resume/branch cleanup. Failed
  opening cleanup exposes an explicit retry handle. Existing native collaboration remains independent.
- Add optional `@agen-ai/acp-transport` with bounded Node.js JSON-RPC transport and explicit root
  and `/client` entrypoints. It owns package-local ACP v0.11.4 stable/unstable schemas, upstream
  license and provenance, and deterministic standalone generation. The core packages remain
  independent of ACP and Ajv.
- Add the separately selected stable `schema-v1.23.0` profile with immutable upstream provenance.
  Preserve legacy defaults and scope method validation and request cancellation to the selected
  profile. Modern unstable and ACP v2 methods remain unavailable.
- Add bounded `unknownExtensionPolicy: 'reject' | 'standard'`. Direct transport defaults
  to reject; public injected-stream and Node providers default to standard. Standard
  discards unknown extension notifications and returns correlated `-32601` for unknown
  extension requests without host effects. Exact known-method validation and transport
  limits remain in force; writer saturation stops synchronous rejection floods before
  further request IDs can be retained.
- Include the transport in standalone projection, packed consumer proofs, and guarded release
  workflows as part of the coordinated seven-package release.

- Add optional `@agen-ai/provider-acp` with injected connections and an explicit `/node` launcher.
  Map bounded text, reasoning, tool progress and exact once-only permission answers through
  the continuous runtime API. Keep one native prompt across request boundaries and retain explicit
  connection ownership, immutable negotiation and cancellation certainty.
- Admit transport notifications, reverse requests and received-response hooks in wire order while
  awaiting their processing independently, preserving control responsiveness under backpressure.
- Map advertised ACP resume with bounded replay suppression, explicit selectable catalogs and
  exact offered revision checks, two-stage forms preserving all native dispositions, inline images,
  observed plans/partial file changes and command catalogs. Add explicit host facilities for
  authentication, URL/form interactions, files and complete terminal lifecycles; configuration
  and host policy never imply observed integration, skill, quota or compaction support.
- Add optional negotiated `sessionMcpBinding: { transport, create }` composition to the ACP provider.
  Create/resume receive fresh session-local MCP resources before native opening, preserving static
  servers. Declare support only for the configured negotiated HTTP/SSE transport. Quiesce the native
  connection before MCP release and original runtime binding release; retain failed-opening cleanup
  handles. Setup evidence does not certify actual native tool discovery or invocation.
- Expose the transport's allocated request ID to synchronous dispatch observers so authorized
  host interactions correlate an exact active RPC. An observer that aborts admission prevents the
  original request from being written.

- Add optional `@agen-ai/acp-registry` with bounded published-v1 catalog validation, explicit source
  identities, raw-byte and normalized digests, deterministic search/selection and immutable install
  plans. Bind exact package resolution, toolchain identities and integrity/scripts/network policy
  without executing metadata. Keep bounded origin-restricted fetching under `/node` and include
  the registry package in standalone projection, packed consumer proofs and release governance.
- Add explicit verified binary/npm/uv installation under the registry's `/node` entrypoint, with
  bounded artifact acquisition, checked archive extraction, real offline package managers and
  caller-pinned toolchains. Publish complete payload receipts atomically into an owned store;
  retained launch revalidates payload/tool entries and requires a persisted active reference.
  Exact recovery tokens, reference-safe removal and independent update generations preserve
  installation ownership. Package lifecycle scripts and Python source builds remain unsupported.
- Add executable credentialless local-command and registry-plan/install/retain/run examples using
  public entrypoints and the ordinary runtime registry, session and execution-owned response APIs.
  The registry example reopens a verified store after deleting its source artifact and retains its
  installation reference through native cleanup. Both examples participate in standalone checks.
- Add executable direct-delegation and ACP/MCP workflows for target choice, configuration before
  prompting, scoped tools, host approval and children that outlive their parent turn. Add a SQLite
  task-store/parent-inbox reference and setup/inspect/restart/cleanup walkthrough with a separate
  process-crash qualification matrix. The durable reference qualifies only its documented
  Linux/Node `24.18.0`/SQLite `3.53.1`/local-filesystem tuple. Examples use public entrypoints and packed
  artifacts; deterministic peers prove integration behavior without credentials or inference.
- Add an explicitly invoked native Grok qualification runner with independently pinned
  inputs, separate discovery/selection, offline evidence checks, installed dependency
  verification, one bounded invocation lifetime and retained cleanup authority. Direct
  and fresh-process retained-binary qualification exercised Grok `1.0.50` on Linux
  x86_64 through the API-key route with `grok-4.3` / Low / observed default service tier,
  real managed callbacks, once approvals, child-result delivery and cancellation.
  Hermetic runner tests execute in source and packed-consumer checks; ordinary commands
  never launch authenticated native inference. Native completion in this example is
  volatile, and qualification remains specific to the recorded inputs. Retained version-1 reports
  describe the prior continuation API; the new version-2 execution reports require fresh qualification.

### Fixed

- Terminate the built-in ACP launcher's owned POSIX process group through bounded graceful and
  forced phases, including descendants that outlive the leader or close their streams. Require
  group and stream closure before release succeeds. Reject built-in Windows launch before spawn;
  Windows hosts supply their own owned connection and process-tree supervisor.
- Carry forward the correction first prepared in unpublished `0.3.2`: retire a validated session
  after its provider returns steering `delivery_uncertain`. The active output stream can settle,
  but later mutations fail with `session_unusable`; the host must close and rematerialize the
  session. Preserve the exact uncertainty receipt and keep definitively rejected steering reusable.

### Changed

- Coordinate all seven package manifests and their packed SDK dependency ranges at `0.4.0`.
  Validation, protocol and core dependency boundaries remain unchanged; optional packages are
  installed only by consumers that need them.
- Admit the complete seven-package source/archive set before publication and reject missing,
  unknown or mixed-version packages. Retain exact tarball, tag, provenance and guarded-retry checks.
- Document the exact schema/registry pins, capability support, host lifecycle responsibilities,
  expected versus measured integrity, dependency reproducibility gaps and separate native/platform
  qualification. Package semver remains independent of native vendor versions.
- Document the SDK-first boundary: product settings, user preference persistence, account-aware
  target catalogs and production provider registration remain host/application follow-up work.

Provider-invoked steering failure classification carries forward from `0.3.1`. Continuous execution
ownership supersedes its former waiting-interruption invalidation: terminal output stays on the
original reader after accepted interruption. Public SDK publication does not deploy a host or
change private fleet execution authority.

See [MIGRATING-TO-0.4.md](MIGRATING-TO-0.4.md) for compatibility and lifecycle guidance.

## 0.3.2 - Superseded unpublished preparation

The `0.3.2` source preparation was never published. Its uncertain-steering retirement correction
is included in the coordinated `0.4.0` source above. The retained
[MIGRATING-TO-0.3.2.md](MIGRATING-TO-0.3.2.md) records that preparation; use
[MIGRATING-TO-0.4.md](MIGRATING-TO-0.4.md) for the current release target.

## 0.3.1 - 2026-09-12

This coordinated patch release preserves Agent Protocol V9 and the complete public API shipped in
`0.3.0`. The `beta` and `latest` npm tags select the same `0.3.1` release.

### Changed

- Clarify that authentication and credential selection are adapter-owned. The public SDK neither
  requires API keys nor prefers them over provider-supported subscription or interactive login.
- Advance all three package manifests and packed dependency ranges together to `0.3.1` without
  adding provider-native account, credential, terminal, or product authorization contracts.
- Refresh the governed public projection, repository checks, and packed external-consumer proof
  for the coordinated patch release.

See [MIGRATING-TO-0.3.1.md](MIGRATING-TO-0.3.1.md) for the compatibility and release checklist.

## 0.3.0 - 2026-09-10

This coordinated release advances all three packages from Agent Protocol V8 to V9. The `beta`
and `latest` npm tags select the same `0.3.0` release.

### Added

- Add effective environment observations with bounded `content`, `commands`, `extensions`, and
  `integrations` domains. Each domain reports unsupported, not initialized, unavailable, partial,
  or complete state with scoped evidence, catalog revision, and observation time.
- Add focused plain entrypoints for `/effective-content`, `/commands`, `/extensions`, and
  `/environment`, plus parsers and the explicit `/zod` and `/json-schema` surfaces for the new
  contracts.
- Add capability-bound instance discovery and session observation ports. Each port explicitly
  declares `unsupported`, `read`, or `read_and_watch`; supported ports declare the domains they
  observe, and reads and invalidations echo the caller-supplied environment identity.
- Add selected `content_reference` turn input parts carrying environment, catalog, content, and
  content revisions. Add capability fields for reference count, argument support, and prompt or
  argument text formats.
- Add Apps or connector integration descriptors alongside MCP descriptors in the shared
  integrations catalog. Extension descriptors can reference exact contributed content, command,
  and integration catalog generations.

### Changed

- Require serialized protocol values and capability declarations to carry `protocolVersion: 9`.
  V8 values are rejected at the live boundary; the public parser has no compatibility mode.
- Require every materialized instance to expose `environment`, using `{ kind: "unsupported" }`
  when discovery is unavailable. Require every provider session to expose its matching
  environment observation port.
- Enforce canonical absolute discovery working directories, validated configuration, exact
  environment identity echoing, declared domain matching, caller and owner cancellation, and
  sequential watch pulls with bounded native iterator cleanup.
- Keep `managedContent` as caller-managed content and `effectiveContent` as native harness
  evidence. Effective inventory does not authorize a selected reference or provider operation;
  the product host supplies current visibility and execution authority.
- Keep all three package versions coordinated at `0.3.0`. Account-quota observations remain an
  instance-scoped public port outside session events and execution admission.

### Removed

- Remove the standalone provider-session `integrations` observation port. MCP servers and Apps or
  connectors are now reported through the environment integration catalog.
- Remove Agent Protocol V8 parsing and compatibility behavior at the public boundary.

Provider-native adapters, credentials, process management, native identifiers, and private host
or transport protocols remain outside the public package set. Update adapter implementations with
[MIGRATING-TO-0.3.md](MIGRATING-TO-0.3.md) before using this release.

## 0.2.5 - 2026-09-08

This coordinated release preserves Agent Protocol V8 and introduces account-quota snapshot
schema version 1 outside session events.

### Added

- Add the validator-neutral `/account-quota` entrypoint with bounded snapshots, quota windows,
  allowance states, source identity, and original observation timestamps.
- Add instance-scoped quota query and observation ports with caller and instance cancellation,
  validated snapshots, sequential observation, and iterator cleanup.
- Extend fake-provider, conformance, generated-schema, and packed-consumer coverage for quota.

### Changed

- Require `accountQuota` on every materialized provider instance. Providers without support must
  explicitly return `{ kind: "unsupported" }` with no handlers.
- Advance validation, protocol, and runtime packages together to `0.2.5`; the validation API and
  public Agent Protocol V8 event version remain unchanged.

See [MIGRATING-TO-0.2.5.md](MIGRATING-TO-0.2.5.md) before upgrading driver implementations.

## 0.2.4 - 2026-09-05

This coordinated patch release preserves Agent Protocol V8 and advances all three packages
together.

### Changed

- Require every runtime operation invocation to provide a caller-owned `observationTurnId` for
  exact session and turn correlation.
- Require providers to await the optional operation `onOutput` observer for each emitted output,
  preserving host admission backpressure before the operation result settles.

### Fixed

- Validate operation-scoped progress, context, compaction, operation, resource, warning, error,
  and diagnostic observations through the same stateful session authority used by turn output.
- Reject mismatched observation identity, undeclared output, invalid lifecycle transitions, and
  output emitted after operation settlement before it can cross the public runtime boundary.

See [MIGRATING-TO-0.2.4.md](MIGRATING-TO-0.2.4.md) for the required operation-call and adapter
changes.

## 0.2.3 - 2026-09-04

This coordinated beta release is published under both the `beta` and `latest` npm tags.

### Added

- Add closed capability and inventory contracts for selectable configuration, typed operations,
  managed content, managed MCP observations, collaboration lifecycles, generated resources, and
  structured image input.
- Add matching provider-session ports for listing and applying configuration, listing and invoking
  operations, observing managed content and integrations, controlling collaboration, and retrieving
  generated resources.
- Add bounded elicitation fields, richer approval choices, provider source evidence, process
  boundaries, context usage and compaction semantics, and neutral resource/artifact correlation.
- Expand the deterministic fake provider and reusable conformance suite across the V8 surface.

### Changed

- Advance every serialized protocol value from Agent Protocol V7 to V8 as a direct hard cut.
- Replace the former `interactionExtensions` booleans with independently constrained,
  discriminated capability domains and strict capability-to-port validation.
- Preserve stream backpressure through terminal or exactly-one-pending-request boundaries and make
  incomplete turns or request continuations render a validated session unusable.
- Require explicit provider-execution-start observation for mutating operations so hosts can
  distinguish definitive pre-delegation failures from uncertain post-start delivery.

### Fixed

- Commit provider execution start only after the host observer succeeds, preserving durable-journal
  failures as pre-delegation errors without poisoning a reusable session.
- Reject stale revisions, conflicting invocation identities, invalid lifecycle transitions,
  unoffered request choices, and capability/result mismatches before they cross the provider SPI.

### Removed

- Remove Agent Protocol V7 parsing and every compatibility reader, alias, or dual-protocol runtime
  surface.
- Remove the generic boolean interaction-extension catalog and provider-native escape-hatch shape.

See [MIGRATING-TO-0.2.3.md](MIGRATING-TO-0.2.3.md) for the coordinated V7-to-V8 upgrade sequence.

## 0.2.2 - 2026-08-31

This coordinated patch release is published under both the `beta` and `latest` npm tags.

### Fixed

- Reject terminal, regressed, or rebound item and plan subjects before an approval can reach a
  waiting boundary or provider delegation, while preserving prior in-progress evidence across an
  `unknown` status update.
- Reset materialization-scoped context usage at an explicit provider process boundary without
  weakening logical-session monotonicity.
- Accept approval prompts up to the protocol's 4,000-character limit across generated and runtime
  validation surfaces.
- Enforce uniqueness and canonical ordering directly in the exported standalone approval
  capability schema.
- Resume partial coordinated releases only when existing packages carry exact provenance from the
  original immutable release tag or its guarded recovery run.

## 0.2.1 - 2026-08-30

This coordinated patch release is published under both the `beta` and `latest` npm tags.

### Fixed

- Preserve cumulative context counters across later usage samples that omit individual fields, so
  a subsequent regression cannot bypass materialization-scoped monotonicity validation.
- Accept the protocol-safe `unknown` compaction trigger when a provider supports compaction while
  continuing to reject unadvertised known triggers and all compaction from unsupported providers.
- Permit neutral cancellation after an approval request expires while continuing to reject expired
  option selections before provider delegation.

## 0.2.0 - 2026-08-29

This coordinated release is published under both the `beta` and `latest` npm tags.

### Added

- Agent Protocol V7 context-usage events with bounded occupancy, measurement scope, optional
  cumulative counters, and compaction pressure.
- Required neutral details for context-compaction items, including bounded trigger, token,
  duration, and summary-preview facts.
- Item-correlated and proposed-plan-correlated approval requests.
- Typed approval choices with exact decision, persistence, and neutral scope semantics.
- Approval capabilities that advertise exact persistence/scope combinations.
- Stateful runtime validation for context monotonicity and post-compaction occupancy changes.
- Refusal-before-delegation validation for stale, expired, mismatched, and unoffered approval
  resolutions.

### Changed

- All serialized protocol values now require `protocolVersion: 7`.
- Approval resolutions select an offered `optionId` or use the explicit canceled disposition.
- The approval capability is now a supported/unsupported discriminated union rather than a
  boolean.
- `AgentCapabilities` now requires the `context.usage` and `context.compaction` capability object.
- `@agen-ai/validation`, `@agen-ai/agent-protocol`, and `@agen-ai/agent-runtime` advance together
  from `0.1.0` to `0.2.0`.

### Removed

- Agent Protocol V6 parsing and compatibility behavior.
- Boolean approval capability declarations and boolean approval decisions.
- Uncorrelated approval subjects.

See [MIGRATING-TO-0.2.md](MIGRATING-TO-0.2.md) for exact replacement examples and rollout order.

## 0.1.0 - 2026-08-03

- Initial public beta release of the validation, protocol, and runtime package family.
