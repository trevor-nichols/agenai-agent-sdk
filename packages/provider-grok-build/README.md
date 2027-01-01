# @agen-ai/provider-grok-build

Run the installed xAI Grok Build harness from a Node.js application. The provider launches
`grok agent stdio` in each session's working directory, maps its native tools and events into
Agent Protocol V14, and supports resuming Grok conversations. Grok owns its tools, hooks, skills,
plugins, MCP servers, account state and self-updates.

| Entry | Use |
| --- | --- |
| `@agen-ai/provider-grok-build` | `GROK_BUILD_PROVIDER_KEY`, `GROK_BUILD_PROVIDER_DESCRIPTION` (the provider's `ProviderDescription`), `createGrokBuildCapabilities`, `parseGrokBuildControlReceipt` and the instance configuration types (no side effects) |
| `@agen-ai/provider-grok-build/node` | `createGrokBuildProviderDriver` and `createGrokBuildControlledProvider`, their options, limits and process types |
| `@agen-ai/provider-grok-build/testing` | Recorded Grok Build ACP traffic, a scripted `grok agent stdio` process and a scripted executable for offline tests |

The package includes recorded Grok Build ACP traffic with catalog descriptions, commands and tool
messages, along with scripted CLI output. Grok Build text is distributed under Apache-2.0. Some
catalog descriptions, approval labels and a tool result use synthetic wording. See the
[third-party notice](fixtures/NOTICE.md).

## Run a session

Install Grok Build with xAI's installer. The provider supports macOS and Linux with Node.js 22
or newer and uses POSIX process groups for cleanup.

```sh
curl -fsSL https://x.ai/cli/install.sh | bash
grok --version
```

Use matching local archives for the 0.5.5 candidate. Once published, install the packages together.

```sh
pnpm add @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-grok-build@0.5.5
```

To work from source, build the SDK in this repository's checkout (`pnpm install`, then
`pnpm --filter '@agen-ai/*' build`) or install its complete set of matching local archives.

With an existing Grok sign-in or an exported `XAI_API_KEY`, create a host and open a session.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

const driver = createGrokBuildProviderDriver();
const instanceId = parseAgentInstanceId('grok-local');
const host = await createAgentHost({
  drivers: [driver],
  instances: [{ instanceId, providerKey: driver.providerKey, driverConfiguration: {} }],
});

try {
  const session = await host.openSession({ instanceId, cwd: process.cwd() });
  const result = await session.run('Explain the role of the current directory.', {
    onRequest: async () => null, // Return Grok's native cancel for requests in this example.
  });
  console.log(result.outcome);
  await session.close();
} finally {
  await host.dispose();
}
```

The provider finds the first executable `grok` on the child `PATH`, or uses an absolute
`binaryPath`. It reports the detected version at readiness. An unfamiliar version can produce a
compatibility advisory while still running. Capabilities use the installed harness's reports.

## Reserve a single controlled session

Use `createGrokBuildControlledProvider` from `@agen-ai/provider-grok-build/node` to approve
one fresh session. Supply `version: 1`, an absolute `binaryPath` and `homePath` (GROK_HOME),
a small explicit `env` including HOME, `clientInfo`, `credentials` and synchronous `readAuthority`
and `readApproval` callbacks. The application owns the approved directories, sources, route
and account revision. Give the driver an empty instance configuration. Keep login, source
and project changes out of a running attempt. Prefer a fresh, isolated home for an API key.

For an explicitly isolated evaluation, authorize `noAutoUpdate: true` at construction
and repeat it in the Trial selection. The provider prefixes the three detection commands
and the two ACP launches with `--no-auto-update`. Use canonical, private, application-owned
directories with mode 0700 for HOME, GROK_HOME and the workspace. If GROK_HOME is
separate, isolated discovery creates a missing private HOME/.grok directory and pins
its identity. The host owns disposal of the entire private home.
Keep sources empty or declare the exact approved settings. A conflicting grant, rejected
switch or changed installation stops the launch. The receipt records argument delivery.
There is no updater status report. Omit both inputs for the ordinary update behavior.

Choose the identity policy before discovery. By default the application reserves the Trial
UUID. For an isolated home and workspace on a daemon that assigns its own UUID, explicitly set
`sessionIdentity: 'provider-assigned'` in both the factory and the approved selection. Never
switch policies on a failed reservation.

After materialization, discover with the canonical working directory. The probe authenticates,
opens a separate session and verifies idle settings and rollback. It sends no Task. Use only
a returned model and one of its effort IDs. Inheritance requires a verified default or
absence of effort support. Permission selections, when offered, show launch arguments only.

Use `menu.includedToolIds` for `tools` (`--tools`) and `menu.toolIds` for
`disallowedTools` (`--disallowed-tools`). Each list requires distinct built-in IDs.
Use `menu.denyRules` separately for `denyRules` (`--deny`). For example, `read_file`
is an inventory ID and `Read` is a permission rule. A delivered argument cannot prove
the final tool inventory, permission decisions or sandbox enforcement.

For a native sandbox, supply `sandbox: { profile, verify }` before discovery. Match
`menu.sandboxProfile` in the approved selection. On macOS and Linux the provider
checks the installed flag and forwards `workspace`, `read-only`, `strict` or `minimal`
to both ACP processes. The host must independently verify the exact process and tool
coverage for each PID. Return `null` for missing evidence. Warnings and failed checks
stop input. The receipt records delivery only.

An isolated application may declare `approvedSettings` at construction. An exact
`project: { disabledPlugins: [] }` permits the project's matching empty plugin list.
To request compaction at an integer percentage from 0 through 100, approve
`profile: { autoCompactThresholdPercent: n }`, check the model row offers that exact
number and include `autoCompactThresholdPercent: n` in the selection. Zero is a value.
Omission inherits existing settings. An explicit threshold requires private directories
(0700) separate from personal Grok profiles, even when updates remain enabled.
The driver can create a missing private profile at approved opening and never overwrites
an existing file. Delete the home after disposal. Both idle reads must agree before input.

For an isolated prewritten profile, register `profile.webSettings` or
`profile.instructionFiles` under `approvedSettings`. Each needs a corresponding
`'registered'` marker at selection. Web settings permit a fetch Boolean, a search
allowlist or exclusion list and a fetch allowlist. Treat them as configured only.
For instructions use `{ file, sha256 }` for a single private Markdown file in its
own directory listed by `paths.extra_rule_dirs`. Both sessions must supply exact
primary context evidence before any Task. Neither registration authorizes global
settings, trust writes or update suppression.

A separate `profile.nativeSources` grant with `allowDiscoveryAndTrial: true` accepts a
private plugin containing approved skills and agent files, a PostToolUse command and
a stdio server. Discovery may start the server. Pin the files under the disposable
`$HOME/approved-sources` by name and SHA-256 digest. Select `nativeSources: 'registered'`
only when offered. The SDK rechecks all four lists before dispatch and rejects partial
replies or conflicting session and workspace claims. The receipt records delivery
only. No hook, agent or server invocation is inferred.

```ts
const prepared = provider.prepare({
  discovery, sessionId, expiresAtMs: Date.now() + 60_000,
  selection: { reservationId: randomUUID(), model: row.id, effort: choice.id },
  requireBeforeInput: ['reservationId', 'model', 'effort', 'samplingModel'],
});
if (prepared.kind === 'rejected') throw new Error(prepared.reason.code);
```

Use `randomUUID` from `node:crypto` for the default policy. Keep the reservation distinct from
the SDK session ID. For provider assignment, use this alternative from the start.

```ts
const provider = createGrokBuildControlledProvider({
  ...options, version: 1, sessionIdentity: 'provider-assigned',
});
// Materialize provider.driver and discover the model and effort in the approved workspace.
const prepared = provider.prepare({
  discovery, sessionId, expiresAtMs: Date.now() + 60_000,
  selection: { sessionIdentity: 'provider-assigned', model: row.id, effort: choice.id },
  requireBeforeInput: ['sessionIdentity', 'model', 'effort', 'samplingModel'],
});
if (prepared.kind === 'rejected') throw new Error(prepared.reason.code);
```

Each assigned process must report an empty local roster before creation. The SDK omits
`_meta.sessionId` and checks the returned ID, session detail, physical directory and idle
session info against one new local resident. Require an explicit empty queue at opening
and before input. A reused ID or partial roster fails. Check the
verified binding against `receipt.ids.sessionId` before submitting input. Store it alongside
your application's session ID. A confirmation of `sessionIdentity` records the policy.
The receipt makes no claim that a reservation was sent. The SDK rechecks the resident and
model–effort pair before dispatch. Closing an owned session does not delete its history.

After consent to the exact proposal, make its approval available and pass `launch.configuration`
to the host. A direct adapter uses `launch.sessionConfiguration` and `onBindingCreated`.
Only a direct adapter with a pre-reserved Trial can answer an opening trust request.
Discovery and provider-assigned sessions refuse trust requests before binding.
Withdrawing consent blocks grants, answers to questions and remembered decisions, including
replies still queued for Grok's stdin. Cancellation, one-time tool denials and declines of
plans or workspace trust remain available. Revocation cannot recall a write already in progress.

A missing identity, rewritten reservation, changed configuration or changed sampling model
stops input. The driver checks ownership and activity in session replies and primary
notifications, including `x.ai/sessionDetail` and legacy `x.ai/sessionConfig` headers.
A model list reply or update can name the session inside a wrapped result.
The same checks apply there. A catalog without any session ID describes the process.
A partial catalog, including a pagination marker in a nested header, cannot supply choices.
Plugin, hook and MCP lists belong to the requested session. Skills lists are workspace-wide
unless they identify a session. Session headers can contradict the approved settings
or report activity even when the listed entries match.
Individual option rows describe settings and cannot establish ownership.
The driver checks the reported model and effort independently because
two effort levels can share a sampling model. A partial header alone cannot confirm
a selection. A conflicting queue header records the affected field and source
in the receipt without retaining the conflicting value.

A conflict before dispatch blocks the prompt. The idle read requires `turnIndex === 0`
and `context.toolCallCount === 0`. Reports of a running or queued prompt, prior turns
or tool calls still block input after that read. A queue update can identify a running
prompt by its kind or display fields alone. The separate `turns` count can include
startup reminders. Each discovery probe and launch can start with its own nonzero
count. It must stay consistent across idle reads and session updates until dispatch
or probe cleanup. A change during discovery stops further option writes and
withholds the menu.
Grok can announce a model or effort before returning the choices for a new
session or a settings change. During discovery, the driver checks those
announcements and the reply's own selection against the returned options
before another write, including restoration. Each discovery setter is followed by an idle
read. If matching notifications overlap it, a second read must agree and stay stable. The
last check before a Task rejects any intervening refresh. A reported empty held queue has
`state: "reported"` and empty `queued` and `received` arrays. Unknown states block admission.

During a run, the primary session's running prompt ID must match the ID sent to Grok.
For direct children the driver checks the notification, its update and both
metadata objects against the approved prompt and any reported `parent_prompt_id`.
A missing or null ID supplies no evidence. Nested agents
and child queues have their own prompt IDs. A conflict blocks
further grants and answers while the driver continues reading the prompt result and usage.
The receipt records the mismatch separately from the terminal outcome.
The driver remains responsible for closing the reservation it verified, even
when disposal started while the first idle read was pending.

Background prompts can share the primary session. The driver checks prompt IDs
on the notification, its update and both `_meta` objects before routing content
or completion. It recognizes both `promptId` and `prompt_id`.
Conflicting IDs on one update invalidate the receipt and block grants,
even when the host is deciding about a different tool. Denials and cancellations
remain available. A conflicting notification cannot end the approved turn.
The driver also checks both spellings on the final response and its `_meta`
before accepting the result, model or usage. A conflicting response fails the Task.

Unambiguous background usage still counts. Once Grok attributes a tool call
to another prompt, the driver keeps its output off the Task even when later updates
omit the prompt ID or name the primary prompt. If a primary request names another
prompt or uses a tool call ID attributed to one, the driver refuses the request
and stops pending and future grants. A child session has its own tool call IDs.
If the driver runs out of room to track background tool IDs, it marks the receipt
incomplete and withholds further primary tool updates while draining the prompt.

Close the session and dispose the instance even on failure. An unresolved native
reservation can outlive the process. Never close another session or infer deletion. Save
`launch.receipt()` and validate it offline with `parseGrokBuildControlReceipt` from the package root.
When Grok returns `session/prompt._meta.modelId`, the receipt records it under
`samplingModel`. Grok reads this ID from the sampling configuration when it accepts
the prompt. It can differ from the picker ID. A conflict with the verified sampling
model invalidates the evidence while preserving the result and usage. This report
cannot prove which model served every call.

The prompt usage delta has unknown descendant coverage. Keep cumulative usage separate.
Missing counts stay unknown. A complete report with more known tokens than its total is
invalid. An explicitly incomplete report provides lower bounds.

## Credentials and environment

| `credentials` | How Grok authenticates |
| --- | --- |
| Omitted or `'harness-login'` | Uses Grok's advertised method for inherited credentials, its stored sign-in, or an external auth provider configured in Grok. |
| `{ apiKey }` | Passes `XAI_API_KEY` and selects Grok's API-key method. |
| `{ authProviderCommand }` | Passes `GROK_AUTH_PROVIDER_COMMAND` and selects the advertised external-provider method. Grok runs the application-supplied command. |

Each explicit credential mode removes the competing credential environment variable and requires
its advertised ACP authentication method. Supply credentials server-side. Grok and the commands it
runs can read the inherited environment. Set `env` to supply a replacement and `homePath` to set
`GROK_HOME`. Grok otherwise uses its normal home resolution. The provider's version, help and
native sign-in commands omit the two credential variables. Use `catalogWorkingDirectory` for the
configuration and readiness probes. It defaults to the user's home directory. The version, help and
native sign-in commands also omit variables listed in `credentialEnvKeys`.

In harness-login mode, the runtime exposes `authenticationState.read()` and
`instance.adapter.authentication`. Use the host's `getAuthentication` to read native account
state. Start `browser` to run `grok login`, or `device_code` to run `grok login --device-auth`.
Watch the attempt to display Grok's browser link or device verification URL and code. The
`respond` terminal-input port is unavailable for these flows. Grok performs and stores sign-in.
The provider confirms successful sign-in against Grok's own CLI and reports the safe label
`Grok account`. After a canceled attempt, it compares native account reads from before and after
the command. An inconclusive comparison leaves cancellation `accepted` pending a later read.
The provider uses the native `grok logout` command for `signOut`.
Instances in the same process share authentication ownership for the resolved Grok home.
One login or logout owns that home through native settlement. If logout is interrupted, a
retry checks the original account before issuing another logout. Authentication state remains
readable while sign-in is waiting for the user. Readiness and authentication state confirm the
advertised authentication method with Grok over ACP, using the same selection as session opening.

When no usable method is available, opening reports `grok_build_login_required`. API-key and
external-command routes report authentication mutations as unsupported. API-key account quota is
inapplicable. With a native Grok login, the provider asks Grok for account quota over ACP.
Applications can also supply an explicit `accountQuotaToken` to read Grok's billing endpoint.

## Native capabilities

- The instance configuration catalog exposes `model`, `reasoning_effort` and `permission_mode`.
  The installed Grok reports model and effort choices. The effort field lists the efforts of the
  model in effect, and each model option carries that model's own efforts as `dependentOptions`:
  Grok's wording, a `grok-default` labelled with that model's effort, and the effort Grok flags as
  its default. A model without effort support lists only `grok-default`. A model whose menu is
  incomplete carries no entry, so its efforts are unknown. That includes a supported model without
  a list, a row the provider cannot read, and a selector alias, where Grok selects an effort by an
  `id` other than its value. A model also carries none when the display policy withholds one of its
  effort IDs, when an effort ID is longer than the protocol allows or contains a supplied
  credential, or when its wording still contains a credential registered after Grok listed it. A
  credential known when Grok's wording is read is masked there instead, and the entry stays. The
  `grok-default` model option never carries one, because the model it runs is not known in
  advance. The provider lists permission choices advertised by Grok's help and passes the selected
  value through Grok's native launch argument. An explicit permission selection completes when
  Grok reports that value as active in session configuration. `grok-default` leaves the setting
  to Grok.
- An effort selection records the application's intent across model changes. Before writing an
  effort, the provider reads the running process's latest model list. It omits an effort that the
  target's known menu lacks, leaving Grok to carry or drop its current effort. The selected effort
  can be sent again on a model that offers it. A menu with selector aliases or other incomplete
  evidence keeps the usual setter behavior. A `grok-default` effort restore uses the running
  process's initialize menu to decide whether it has a value to restore.
- `grok_build_effort_not_offered` fails a changed effort selection before any setter when the
  target's known menu lacks it at preflight. Re-selecting that committed effort completes without
  writing. An omitted effort produces `grok_build_effort_not_sent` even if Grok already holds that
  effort. The warning appears on the selection receipt or the next started turn. An omitted rollback
  effort leaves the selection `accepted` with an uncertain outcome and fences further work on that
  session.
- Native tool events describe command executions, file changes, MCP calls, web searches and other
  dynamic calls. File changes use exact workspace-relative paths. Grok's own questions appear as
  elicitation requests and plan mode can publish a plan artifact with Grok's approval choices.
- Grok's tool call and message IDs can be any string ACP allows, including control characters,
  surrounding whitespace, non-ASCII text and any length. The provider keeps each ID verbatim for Grok:
  a tool's updates, its permission requests and Grok's own resolution of a prompt correlate by it, per
  Grok session. An answer goes back on Grok's own JSON-RPC request ID, and interrupting a turn cancels
  Grok's session.
- A reference Agent Protocol accepts is published unchanged: 1 to 512 UTF-16 code units, no control
  characters and no surrounding whitespace. That covers a valid tool call or message ID, subagent
  session ID or request key. A request key is Grok's JSON-RPC ID typed as `number:<id>` or
  `string:<id>`. Only a reference the protocol refuses gets a public digest, the SHA-256 of its JSON
  text: `grok-tool-sha256-<hex>`, `grok-session-sha256-<hex>`, or `grok-request-sha256-<hex>` of the
  typed key. A tool call or message ID's reference appears in `providerRefs.itemId` and as the
  `toolCallId` or `messageId` in its evidence. Request evidence carries the typed key itself.
- An ID or request key containing a supplied credential is published as `grok-private-<scope>-<hex>`
  instead, an alias scoped to the provider instance. Every other reference is the same in every
  provider instance, and distinct IDs get distinct references. Only an ID that already spells out
  another ID's digest could share it.
- Item IDs are digests of Grok's ID, or of its private alias. Item IDs and private aliases hash an ID
  that is not well-formed UTF-16 by its JSON text, in a domain of their own. A public reference with
  a lone surrogate can still pass the protocol, and is then published unchanged. A permission request
  with no open tool of its own in the turn, such as a subagent's, gets a separate subject item derived
  from the request's canonical ID. Its `providerRefs.itemId` still names Grok's tool call.
- Answer requests with the exact options offered on `onRequest`. Grok owns the remembering
  behavior of `allow_always` and `reject_always`, including duration and future applicability.
  Other actions can require fresh approval. An application may supply a display policy that
  hides an option ID. The provider routes its public alias to the original native ID.
- Grok's nested subagents appear as collaboration updates and support inspection. Each main-session
  prompt usage report includes descendants. The provider counts it once and exposes the latest
  context occupancy separately. Invoke the idle `compact-context` operation for manual compaction.
  When a native subagent session or attempt ID contains a supplied credential, its collaboration
  ID is scoped to the provider instance. Applications that keep those IDs across restarts see new ones.
- The instance input capability advertises images after Grok's initialize response confirms image
  prompts. A session accepts verified local PNG and JPEG files in prompt order. Up to six images
  share a 5 MiB budget, with each image capped at 6,000 pixels per dimension and 36 megapixels.
- Through-turn branching uses Grok's native fork and loads the returned child. Grok must
  confirm the source turn's native prompt index before it can be used as a branch point.
  The native fork copies the source session's saved model and effort. Outside Leader mode,
  Grok can update its process-level model when a session changes models.
  Grok versions without an advertisement are checked by the fork call. A native
  method-not-found reports the operation as unsupported. The source session stays intact.
  For long workspace paths, the provider verifies the source path against Grok's saved session
  summary. The runtime can fork to a different destination workspace.
  A source path containing a supplied credential uses an opaque anchor scoped to the provider
  instance that issued it. Grok still receives the original source path when forking.
- Steering submits input to the active Grok turn. A delivered receipt confirms that Grok queued
  it. On builds without the native extension, Grok returns method-not-found and the turn continues.
- Grok's workspace trust request offers its native trust and decline choices through the runtime.
  Session-opening interaction handlers receive it when configured. Applications can also answer it
  as a turn approval. A display policy can change the request's description. The runtime target
  identifies the native workspace. A target containing a supplied credential gets an opaque
  reference. Grok grants trust to the original workspace, including for later sessions.
- On Grok builds advertising native session close, the provider waits for the native close reply
  before stopping the process. Grok finalizes its saved conversation for subsequent resumption.
  If Grok does not confirm close, retries on the same handle keep the unconfirmed result.
- Native final structured output is unsupported. Applications can supply managed content and additive
  plugin directories without replacing Grok's own tools.

## Output and diagnostics

Grok text passes through subject to Agent Protocol bounds. The provider replaces exact
credential values with `[REDACTED]` before sending text to a `displayPolicy`, publishing output
or reporting diagnostics. Protected values come from the final `XAI_API_KEY` and
`GROK_AUTH_PROVIDER_COMMAND` environment, including inherited values and explicit credentials,
plus any application-supplied `accountQuotaToken` after its supplier first returns it during a quota
read. Before that read, the provider does not know the token. For a custom `model.env_key`, set
`credentialEnvKeys: ['MODEL_AUTH']` in the driver options or per-instance JSON configuration.
The provider protects the configured or inherited value. It aliases request identifiers that
contain a credential and sends Grok the original value. A session identifier required for
resume is refused with a content-free error if it contains a credential. Grok owns credentials
it reads from `model.api_key`, its stored login and the output of an external auth command. The
provider has no access to those values.
The provider memoizes display policy results by value and field across the instance, with bounded
retention. An identical delta reuses the result while cached, including for a stateful policy.
Tool output snapshots are published when the tool settles because Agent Protocol's output
stream is append-only.

`onDiagnostic` receives process and ACP failure codes, exit status or signal, stderr byte
count and harness log paths. It reports additive ACP and Grok messages without their name
or payload. Grok Build ignores unfamiliar notification methods and update kinds and preserves known data in
new content and configuration shapes. Unfamiliar reverse methods receive JSON-RPC method-not-found.
Unknown tool kinds map to generic tools. Approval options with an unfamiliar kind keep
their native labels and identifiers, with their effect and persistence marked as managed
by Grok. A permission, question or plan review from an unregistered child remains answerable on the current turn.
Generic tool items retain any specialized details in the accompanying provider evidence.
An unfamiliar prompt stop reason ends the turn as failed, emits a content-free
diagnostic, and leaves the session usable. An unfamiliar terminal subagent status
closes the child as failed. For `grok agent stdio` session
and discovery connections, the provider drains piped stderr without retaining text. A `stderr` callback receives
chunks after credential protection. With `stderr: 'inherit'` the subprocess writes directly to the inherited stream,
so diagnostics report zero stderr bytes. The CLI probes, login, and logout use internal stderr
handlers. Grok writes its own logs under `$GROK_HOME/logs` or `~/.grok/logs` and honors `GROK_LOG_FILE`.

## New harness releases

The provider finds the installed Grok and adapts to its version at run time; versions are never pinned. When a new
release is recorded (its recordings under `fixtures/v<version>/`):

1. In the monorepo, refresh the documentation mirror under `docs/integrations/agents/grok-build/` with
   `pnpm docs:agents:upstream:sync --provider=grok-build` and compare the credential routes it documents with the
   ones this README names: `XAI_API_KEY`, `GROK_AUTH_PROVIDER_COMMAND`, `model.api_key` and `model.env_key`.
2. Classify what the release advertises. With `AGEN_AI_GROK_LIVE_INVENTORY=1`, `tests/nativeSurfaceInventory.test.ts`
   starts the installed Grok (`AGEN_AI_GROK_BUILD_BINARY`, by default `~/.grok/bin/grok`) in a temporary home and
   fails until every capability its `initialize` advertises has a disposition in the recorded inventory
   (`native-surface.json`).
3. Add each new recording that holds a `turn` or a native response the replay recognizes (`captures` in
   `tests/support/parityAssertions.ts`, through `recordedResponses` in `tests/support/replayWire.ts`) to the parity
   census in `tests/publicCorpus.test.ts`, which fails until each such recording is listed. A recording with
   neither, such as the `native-surface.json` inventory, is outside the census.
4. When the release becomes the recorded release, set `GROK_BUILD_RECORDED_ACP_RELEASE` in `src/recordedRelease.ts`;
   the readiness advisory and `GROK_BUILD_PROVIDER_DESCRIPTION` both read it. Regenerate the capability matrix, whose
   "Recorded against" row comes from the description. The generator reads the built packages: in the monorepo,
   `pnpm agent-sdk:docs:capabilities` builds them first; in the public repository, run `pnpm build`, then
   `pnpm docs:capabilities`, then `pnpm check:capabilities`. Then update the copies written by hand: the Grok Build
   harness guide (`docs/harnesses/grok-build.md`) and this package's entry in the public `CHANGELOG.md`.

## Host ownership contract

The provider implements the [host's provider contract](../agent-host/README.md#what-the-host-relies-on).
An opening either cleans up before throwing a plain error or returns the runtime's opening-bound
cleanup error when native cleanup remains owned. Authentication state, configuration and readiness
reads run independently of login progress. Aborting a login ends its iterator after the native
process group and its cleanup settle. A canceled attempt reports completion only when Grok
confirms a new sign-in or a different account compared with the native state at start.
Account identities reported by the CLI are used for that comparison and kept private.

Definitive cancel, sign-out and interruption receipts follow native settlement. An `accepted`
receipt means unsettled. Close and interruption join the same native cancellation dispatch for an
entered turn. A successful close ends the native session. The turn iterator preserves native output
order and closes published items before surfacing a failure. An early iterator `return()` waits for
its cleanup.
A request reports `delivered` once its exact JSON-RPC response has been written to Grok's stdin
while the request is still pending. The provider reports `delivery_uncertain` if the write fails,
the connection closes, or Grok retires or replaces the request, cancels it, or ends the session
before an entered write completes. A request withdrawn before dispatch rejects a later answer as
unavailable.
The host can clear the request deadline on delivery while the turn continues. The runtime fences
the session after an uncertain receipt. The host owns turn teardown and login coordination.

MIT licensed.
