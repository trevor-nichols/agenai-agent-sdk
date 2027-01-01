# @agen-ai/provider-codex

Runs OpenAI's Codex natively through the AgenAI Agents SDK. The provider starts the installed
`codex app-server --listen stdio://` exactly as OpenAI ships it and normalizes what Codex does into
Agent Protocol events: native tools, approvals, questions, subagents, usage, configuration and
images. It preserves Codex's native features and runs the installed version. Codex owns sign-in.
By default the provider reads known credential sources into memory to mask their values in published text.
Applications can [limit credential discovery](#limiting-credential-discovery) at driver creation.
To require an approved account and model before sending work, use [verified sessions](#verified-sessions).

| Entry | Use |
| --- | --- |
| `@agen-ai/provider-codex` | `CODEX_PROVIDER_KEY`, `CODEX_PROVIDER_DESCRIPTION` (the provider's `ProviderDescription`), per-instance configuration types, `createCodexCapabilities`, `CodexControlSelection`, `parseCodexControlReceipt`, `CODEX_TURN_SELECTION_SOURCE`, `CodexTurnSelection` and `parseCodexTurnSelection` (no side effects) |
| `@agen-ai/provider-codex/node` | `createCodexControlledProvider(options)`, `CODEX_VERIFICATION_VERSION`, `createCodexProviderDriver(options)`, `CodexProviderOptions`, `createVerifiedCodexProvider(options)`, `VerifiedCodexProviderOptions`, plus the optional `prepareCodexGuest` and `runCodexGuest` qualification helpers |
| `@agen-ai/provider-codex/testing` | A scripted Codex that replays recorded codex-cli traffic, in-process or as an executable |

## Isolated Linux qualification

For an explicit single-user test, see the [native guest example](../../examples/sandbox/native-auth/README.md).
`prepareCodexGuest(directory)` stages the small Node supervisor in a fresh image build context.
It neither builds an image nor installs Codex. Use a trusted Linux image containing the installed native binary.
`runCodexGuest` owns the supervisor's binary streams for exactly one operation. Supply a callback to stop the
entire guest and a synchronous identity verifier. Only a matching ChatGPT user and workspace may proceed.
The work test uses a fixed, minimal prompt and returns no raw model text. This is a qualification helper.

For login, supply a private `onChallenge` display. It must return after presenting the device prompt,
remove it on abort and keep all codes out of logs and recordings. Cancel by aborting the signal.
Keep the account lease through all cleanup, including failed stops. Never share this account with untrusted
guests. A process with the same user or Docker authority can access its credentials.

## Install

Install Codex with OpenAI's installer (`codex --version` should work in the application's
environment), then install the coordinated SDK packages.

Use matching local archives for the 0.5.5 candidate. Once published, install the packages together.

```sh
npm install @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-codex@0.5.5
```

To work from source, build the SDK in this repository's checkout (`pnpm install`, then
`pnpm --filter '@agen-ai/*' build`) or install its complete set of matching local archives.

```ts
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentHost } from '@agen-ai/agent-host';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import { createCodexProviderDriver } from '@agen-ai/provider-codex/node';

const host = await createAgentHost({
  drivers: [createCodexProviderDriver()],
  instances: [{ providerKey: CODEX_PROVIDER_KEY, instanceId: parseAgentInstanceId('codex'), driverConfiguration: {} }],
});
const session = await host.openSession({ instanceId: 'codex', cwd: '/path/to/project' });
await session.run('Add tests for the parser.', { onEvent: (event) => console.log(event.type) });
```

Codex is found from `binaryPath` (absolute) or the first executable `codex` on the child's `PATH`,
searched as `execvp` searches it from that process's working directory (an empty entry is that
directory; a relative entry starts there). Its version comes from the declared `userAgent` in `initialize` and is reported by
readiness. Any version runs: a missing, unrecognized or newer version than the newest recorded release
(`0.172.0`; the tests keep a record of each, 0.167.2 and 0.172.0, under `tests/support/releases/`) only
adds a `compatibilityAdvisory`; unknown items become `unknown` items and keep everything Codex sent;
fields a newer Codex adds are ignored (only the fields the provider reads are checked); an unknown value
inside a known message (an enum, a union discriminator, a configuration selector type, an approval
decision) never discards data: a started item is `in_progress` whatever status it carries, later updates to
an item map as its first classification did (so do the subagents and generated image it reports), an
item Codex completes without known success (a status, result or subagent state the provider does not
know, another spelling of a known one, or a result Codex left out; see Items) stays open as an
`unknown` update (an image stays `pending`) until Codex's later evidence settles it or the turn's end
fails it, and a turn status Codex does not send, another spelling of one included, is reported as
failed, never completed; an unknown file-change kind is an `unknown` change; an unknown subagent status keeps the
last known one; a collaboration tool the provider does not know still reports the subagents it started,
and an image generation Codex completes under a type the provider does not know still publishes the
image Codex saved.
An unknown server request, `$/` methods included, gets method-not-found. Codex's self-updater is left
alone.

## Approve one Codex launch

Use `createCodexControlledProvider` from `@agen-ai/provider-codex/node` for one new
Local session and its first text Task. Keep the verified session's credential and home
requirements below. Set `version: 1`. Use a new host authority revision for changes
to the executable, spawner, account, key, environment, workspace inputs or policy.

1. Materialize `controller.driver` through the host or registry. Call
   `controller.discover({ instanceId, workingDirectory })` on the same instance with a
   canonical directory. This reads the menu without starting a thread. Check `kind`,
   then inspect `menu.models`, `menu.inherit`, `menu.exclusions` and the policy lists.
2. Pass that discovery, the intended `sessionId`, an absolute `expiresAtMs` and a
   `CodexControlSelection` to `controller.prepare`. Use the model's dispatch `model` and
   an exact `reasoningEffort` from the same row. A Plan preset fixing medium requires
   medium. Set `requireBeforeInput` only for selected fields that Codex can confirm
   at opening. Effort and mode apply to the turn. The opening effort is a default.
3. Review a ready `launch.proposal`. Store `launch.approval` privately under the exact
   instance, session and directory after consent. Return it synchronously from
   `readApproval` only while that approval is active. Use `launch.configuration` with
   `host.openSession`, or `launch.sessionConfiguration` with `adapter.createSession`
   and `onBindingCreated`. Run with `{ parts, interactionMode: launch.interactionMode }`.
   Keep the host's request handler active. The driver never approves a request for you.
   If you interrupt preparation during the final consent check, the driver refuses
   the launch before sending `turn/start`. An interrupt after dispatch follows
   the native turn lifecycle.
4. Close and dispose even on refusal. Inspect `launch.receipt()` and retain the cleanup
   owner for outstanding work. Parse a stored copy with `parseCodexControlReceipt`
   from the package root. Check delivery, terminal status, cleanup and each field's
   outcome separately. A refused launch retains earlier evidence. Only cleanup can
   change afterward. A failed preparation has its own receipt. A new attempt requires
   a fresh materialization, discovery and approval. Never retry an uncertain send.

The controlled opening requires a fresh root thread. When Codex reports a native
`thread.sessionId`, it must equal `thread.id`. A parent, fork, attachment, subagent
source, agent nickname or agent role on that thread blocks input and pending grants.
An explicit refusal of direct input or loss of the loaded thread also blocks both.
After `notLoaded`, `thread/closed` or `thread/deleted`, a later idle status cannot
restore the approval. Separate children are unaffected.
Before input, a nonempty thread preview disqualifies the opening even when Codex
returns an empty turn list. The receipt omits the preview text.
An unread turn result or a thread revert also blocks input. Messages that require
a turn ID, such as item starts, completions, text deltas and predictions, count as
prior work even when that ID is absent or null. The same applies to a turn-scoped
hook or a goal with positive token usage. A goal update that shows prior work
disqualifies each thread named by the notification or the goal itself.
Legacy command and patch approval requests
identify the earlier work by `conversationId`. Realtime items reporting accepted turn input
(`turnInputAccepted`) or a promoted turn item (`bemItemPromoted`) also count, even
after the thread returns to idle. Realtime session startup, thread startup hooks,
elapsed time on an idle goal and marking the thread unread from its start are
compatible with a fresh opening.

Codex confirms the approval policy and reviewer at opening, including inherited defaults.
The driver checks early updates against the opening reply for that thread. A conflicting
policy, reviewer, sandbox or permission profile blocks input and pending grants even if
Codex later restores the original settings.
On the approved thread, a connection or disconnection for a remote executor breaks
local scope. A command or permissions approval naming any executor other than
`local` also blocks grants, including pending ones. Decline and cancellation stay
available. A missing or null approval environment ID makes no claim. MCP environment
IDs describe server registration and do not identify the executor for an approval.

If an active `thread/started` or `thread/read` snapshot explicitly names the acknowledged
turn in progress, a conflicting model, effort or workspace blocks grants even after an
intervening idle status. The receipt records the conflicting field and source without its
value. Such a snapshot cannot confirm a selection or restore steering.
If a competing turn makes attribution ambiguous, the driver stops granting requests.
Controlled turns start their own chain. A non-null `rootTurnId` on a start reply,
live turn boundary or active turn snapshot must match the turn's own ID.
Older producers may omit the root or report null.
This includes a request or live progress update on the approved thread that
names a different turn or lacks a required turn ID, even before the start reply.
Items, deltas, model reroutes, unread turn results and the source of a prediction
can contradict the turn ID. None establishes a start or completion. Marking a
thread unread from its start names no turn. Child threads keep their own turn IDs.
The driver checks turn IDs even on callbacks it answers itself, such as
`item/tool/call`. Standalone MCP elicitation can omit a turn ID.
The driver can still record conflicts naming the approved turn when the start reply and
completion agree on its ID. A completion before the reply closes only its own
turn. The driver keeps these conflicts separately from the bounded event details.
If too many different IDs arrive before the reply, the receipt stays incomplete
and the driver withholds evidence for any ID it could not track.
The turn selection remains unavailable when attribution is ambiguous.
You can still send an offered decline or cancellation and read the turn to completion.

Sandbox and profile are alternatives. For a fresh application-owned directory, discover
in that exact directory and explicitly select `access: { kind: 'sandbox', mode: 'workspace-write' }`
if offered. The controlled driver starts the local process there and omits `thread/start.cwd`
to avoid Codex's implicit trust write. It checks the returned directories and sandbox
before input and still sends the approved `turn/start.cwd`. A custom spawner must honor
the supplied directory. Never add a trust entry to make a launch eligible.

This path requires only base configuration layers (user, system and session flags),
a stable host authority and the standard native boundary, including native temporary
directories. A project layer, even if disabled, disqualifies this path. Trust for another
directory has no authority. The `:workspace` profile and inherited writes still need existing
trust for the exact directory. Unknown inherited access needs an explicit safe choice.
An explicit reviewer requires `on-request`.

For a custom profile, choose a row from `menu.permissionProfileAliases` and pass
`access: { kind: 'profile', ...row }`. The row binds the native ID and its explicit
`extends` parent. Codex receives only the ID as `permissions` at opening and on the
first turn. The driver requires the matching ID, parent and sandbox at opening.
Only direct extensions of `:read-only` or `:workspace` with an optional description
and no other overrides qualify. The definition and its origins must match one enabled
user or system layer with no project layers. Workspace aliases require exact existing
trust. The driver never inherits a custom profile. A matching report establishes the
returned settings only. It provides no proof of enforcement on individual operations.

Omit `serviceTier` to inherit. Choose `{ kind: 'standard' }` only if the model's
`serviceTiers` includes `default`. Codex can drop that reset when Fast is disabled.
Ultrafast requires Fast unless `configRequirements/read` confirms independent speed
modes. An explicit Ultrafast denial still applies. Every selected tier must be
confirmed at opening. A priority tier does not establish billing.

Inspect the selected model's `preferences`, `menu.webSearchModes` and the matching
`menu.tools.default` or `menu.tools.plan`. The combined `menu.features` can include
options available only on other models. Omit a field to inherit it. An explicit
`false` writes the native setting. Plan disallows positive checklist updates.
Default-mode questions need their own enabled feature.

For a summary other than `none`, verbosity or positive shell selection, provide
`readModelCatalog` to the controlled factory. Return current private JSON stdout
from the same authorized `codex debug models` environment synchronously. Bind its
origin and revision to `readAuthority`. Omit this reader if the origin is uncertain.
The driver only reads the supplied snapshot and compares it with the live picker.
It never starts another CLI or changes the credential route.

Summary travels on the primary turn. Only its correlated settings event can
confirm the value. For selected `shellTool`, `viewImage` and `imageGeneration`,
the driver checks the root thread's flags at opening and again before input.
You can require each selected flag before sending. These reports confirm the
configured flags only. Tool availability and use need separate evidence.
Verbosity, search, checklist updates and questions have no setting readback.
The ordinary and verified drivers retain their existing defaults.

## Verified sessions

SDK 0.5.4 introduced a verified factory and three independent ordinary driver
options. Before relying on any of them, statically import `CODEX_VERIFICATION_VERSION` from
`@agen-ai/provider-codex/node` and require `1`. Older JavaScript drivers can ignore new options.
The marker identifies the SDK contract. The installed Codex reports its capabilities at runtime.

| Driver option | Ordinary default | Required by `createVerifiedCodexProvider` |
| --- | --- | --- |
| [`credentialDiscovery`](#limiting-credential-discovery) | `'ambient'` | `'declared-only'` reduces masking coverage. |
| [`apiKeyDelivery`](#authentication) | `'environment-and-stdio'` | `'stdio-only'` for an explicit key. |
| [`turnSelectionEvidence`](#optional-turn-selection-evidence) | `false` | `true` replaces the native completion attachment. |

Keep these options out of instance JSON. Setting all three on the ordinary driver still
leaves admission unchecked. The verified factory selects them automatically and rejects
conflicts. See the [Agent Host example](../../UPGRADING-TO-0.5.4.md#approve-a-session).

1. Supply explicit absolute `binaryPath`, `homePath`, `catalogWorkingDirectory` and a minimal
   `env`. Use the intended session's canonical directory for the catalog. Trust the executable,
   spawner, home, project settings and host callbacks. Keep the instance home fixed. A custom
   spawner sees stdin and an untrusted executable could misreport the destination.
2. Supply synchronous `readAuthority(instanceId)` and `readApproval(scope)` callbacks. The
   former returns a non-secret revision for the trusted launch inputs, destination and key
   version, or `null` on revocation. Never reuse a revision. Create a new instance after rotation.
3. Materialize the returned `driver` and call `discover({ instanceId, workingDirectory })`
   on that factory. Stop on `unavailable`. A `verified` result gives the route, fresh catalog
   and an opaque binding. Discovery compares private account evidence around a complete,
   bounded catalog read. Readiness and the plan label cannot authorize a session.
4. Obtain explicit approval for a concrete model and one of its dependent efforts. Exclude
   `codex-default`. Index the approval by instance ID, unique session ID and real working
   directory. Return `{ binding, model, reasoningEffort, expiresAtMs }` from `readApproval` only
   for that scope, otherwise `null`. Keep the same in-memory binding and expiry in Unix
   milliseconds. Pass the same session ID and `{ model, reasoning_effort: reasoningEffort }`
   to Agent Host. A claim consumes the binding even if the opening fails later.
5. The executing connection checks the account, destination and menu again before dispatch.
   A detected mismatch prevents the task write. Rediscover and approve anew for a new opening,
   resume or branch. Preserve native prompts and cleanup ownership. Never retry work or
   switch drivers automatically.

On every verified connection the native `initialize` response must report an absolute
`codexHome`. Both the launch path and that directory must resolve to the home pinned at
materialization. Missing or contradictory evidence prevents key delivery and thread work.
This check assumes a trusted launcher and a stable filesystem for the lifetime of the instance.

Returning the output reader or receiving an interrupt acknowledgment can leave native work
unsettled. If the connection retires without the matching turn completion, the approval
cannot authorize its replacement. Reconcile the earlier task before starting a new session.
Authentication recovery invalidates admission. When native warnings or failures repeat
protected account values, the SDK uses generic messages and omits sensitive diagnostic
fields from evidence. JSON-RPC errors retain their code and mask sensitive text and data.
Before the account is known, verified connections withhold native refusal text.
Unsupported native login methods remain distinguishable from rejected credentials.
The session filters known account details from tool and subagent diagnostic text before
the application's display callback runs.
The binding remembers account values observed since discovery even when later reads omit
them. If the bounded history fills, verification stops without discarding earlier protections.

A conflicting native account reply revokes the binding as it arrives, even if a steering
caller stops waiting. A later match cannot restore approval. While a check is running,
the SDK rejects new grants without queuing them. A canceled or failed recheck retires
the binding. Users can still refuse a pending request, including an MCP link or form.
Only the native decline or cancellation is exempt. Approving a request, remembering a
permission or submitting form content requires current authority. A blocked grant returns
`rejected` with `requestState: "pending"` before any write. The runtime can still deliver
a refusal. Agent Host uses its normal cancellation path for that pending request.

Verified steering cannot set its own model or effort. It requires a current, matching
observation for the active turn on the approved provider. A missing observation,
reroute or disagreement blocks additional input and preserves the original outcome.
A conflicting directory or model provider on the bound thread revokes approval even
when the SDK cannot attribute settings to one turn. A verified start is refused while
another native turn on that thread remains open, including work reported at resume.
A named turn requires its matching terminal. For activity with no ID, Codex must report
the thread idle. The caller can then submit new work. Replacing the process with
unresolved activity retires the approval, even if another client started the work.
A live thread snapshot can contradict turn evidence but cannot establish a selection
by itself. The ordinary driver still permits submissions and reports ambiguous evidence
when earlier activity on a resumed thread overlaps the submission.
Manual compaction inherits the thread's model and effort. It requires an explicit
`idle` snapshot with matching metadata and no conflicting update through the final
write. An unloaded thread can report persisted settings that no longer apply.

Verified `harness-login` requires ChatGPT user and workspace IDs and supported routing at
`https://chatgpt.com`. Missing workspace evidence or a stored API key prevents admission.
For an explicit key the provider checks native configuration layers and the built-in OpenAI
provider at exactly `https://api.openai.com/v1` before ephemeral login and again after login.
The first login confirmation and every later key account read must exclude ChatGPT user
and workspace routing data.
Avoid alternate providers, profiles, proxies and endpoint overrides. The host owns key identity.
These checks cannot establish billing, entitlement or continuous identity between native calls.

## Configuration

Per-instance settings are strict JSON in the instance's `driverConfiguration`; driver options hold
defaults and code. Instance values win field by field, and `env` is replaced, never merged.

| Field | Meaning |
| --- | --- |
| `binaryPath` | Absolute path to `codex` |
| `homePath` | Absolute path that becomes `CODEX_HOME`; otherwise Codex's own default (`~/.codex`) |
| `credentials` | `'harness-login'` (default) or `{ apiKey }` |
| `env` | Replaces the inherited environment |
| `catalogWorkingDirectory` | Directory whose Codex configuration the instance catalog reads (default the user's home) |

Driver options add `displayPolicy`, `extraSecretValues` (literal secrets for the publication guard),
`onDiagnostic`, `stderr`, `limits` (`processStartTimeoutMs`,
`terminationGracePeriodMs`, `terminationKillWaitMs`, `loginTimeoutMs`, `requestTimeoutMs`,
`cancelGraceMs`, `keyDecryptionTimeoutMs`), `clientInfo`, `managedContent`
(your prompt recipes; managed content is unsupported without it), `additionalSkillRoots` (extra skill
directories Codex adds through its own `skills/extraRoots/set`), `sessionHome` (a per-session
`CODEX_HOME`), `environmentAuthority` (a revision that invalidates environment snapshots), `spawn` and
`now`. Do not log instance definitions that carry an API key.

The flat `reasoning_effort` field lists efforts for the model in effect. Each explicit model with a
complete, representable menu also carries its own `reasoning_effort` entry in `dependentOptions`, with
Codex's wording and advertised default when that effort is in the menu. The `codex-default` effort
label names the configured effort when set, or the model's advertised default. A model Codex reports
with an empty menu offers only `codex-default` in its entry. The `codex-default` model and explicit
models with unknown menus have no entry. Use the flat field as the fallback for those models or for
clients that do not read dependent options. Hosts can use `safeParseAgentSessionConfigurationFor`
to check a model and effort together when opening a session.

**Efforts across model switches.** The provider sends the effort the application selected, and the
catalog shows that selection even when the model in effect does not list it. From its first stable
release with the correction, 0.168.0, Codex corrects it when it commits settings or refreshes the model
catalog: an unlisted ranked effort becomes the highest listed effort at or below it (`none` < `minimal`
< `low` < `medium` < `high` < `xhigh` < `max`), and an unlisted `ultra` or `persistent`, which have no
rank, becomes the model's advertised default when that default is listed; a listed effort stays as it
is. Codex leaves an unlisted effort as sent when it has no refreshed catalog for the current
credentials, when the model is missing from that catalog or lists no efforts, when nothing listed ranks
at or below a ranked effort, when `ultra` or `persistent` have no listed advertised default, and for a
custom value. At request time Codex resolves a surviving `ultra` itself and sends a surviving
`persistent` as `disabled`; other efforts go out as stored, and what the model service does with an
uncorrected ordinary effort is not verified. Stable releases before 0.168.0, including the recorded
0.167.2, make no correction. (Sources, in `openai/codex` at tag `rust-v0.172.0`:
`codex-rs/core/src/session/model_catalog_settings.rs`, its tests in `model_catalog_settings_tests.rs`,
`codex-rs/core/src/session/mod.rs` (`update_settings_if`), `codex-rs/models-manager/src/manager.rs` and
`codex-rs/protocol/src/openai_models/reasoning_effort.rs`; `rust-v0.168.0` is the first stable tag with
`model_catalog_settings.rs`, which `rust-v0.167.2` lacks.) The ordinary driver adds no filtering of its own.
Codex binds its catalog to the thread's provider and credentials. The app-server does not
expose these per thread, so instance discovery or a session's own `model/list` could
filter out an effort the thread supports. For the same reason Codex does not opt into the runtime's model-transition
conformance scenario, which checks a provider that leaves out a value the new model lacks.

Each session runs Codex in the session's working directory, resolved with `realpath`. The instance's
environment read does not resolve the working directory it is given, so pass the path returned by
`fs.realpath` to `environment.readEnvironment`. An existing working directory reached through a
symbolic link, such as macOS's `/tmp` or default `os.tmpdir()`, is rejected before Codex starts with the
error message `codex_environment_working_directory_invalid`. Sessions resume
Codex's thread. A branch is Codex's own `thread/fork` through the chosen turn, inclusive: a new ordinary
thread (never attached to its source) with the later turns omitted, the source thread left as it was. The
provider never reverts a thread (`thread/revert` replaces its stored history with the prefix before a
turn and reverts no file change). Which of these the running Codex offers is learned from
Codex itself, never from its version: a JSON-RPC method-not-found, or Codex's own refusal of a method its
request decoder does not know (`-32600`, "unknown variant"), makes that operation unsupported, with
category `invalid_request` and recovery `none`. Steering returns `rejected`
(`codex_turn_steer_unsupported`), interruption `failed` (`codex_turn_interrupt_unsupported`), and
`compact-context` `failed` (`codex_context_compaction_unsupported`); a resume or branch fails its opening
(`codex_session_resume_unsupported`, `codex_session_branch_unsupported`). A branch is only ever Codex's
own `thread/fork`, checked through `thread/read`, never emulated. Image input Codex cannot decode fails
the turn or rejects the steer with `codex_image_input_unsupported`. Only those two answers count: every
other refusal, including Codex's `-32600` for a missing field, an unknown thread, a signed-out read, a
wrong type or an unknown parameter value, keeps the operation's ordinary result.

A `plan` turn runs in Codex's own plan collaboration mode: the provider sends the preset the running
Codex lists in `collaborationMode/list` unchanged (its model and effort replace the turn's own where the
preset names them). Once Codex has accepted a plan turn, the provider returns Codex's thread to the mode
Codex reported before the plan (with its own instructions) through `thread/settings/update` when that
turn ends, before its terminal is published, or when its reader leaves first; a plan turn nobody reads to
its end returns at the session's close, before Codex closes. Each return waits at most
`limits.requestTimeoutMs`. When the running Codex does not offer `thread/settings/update`, refuses it,
or never named the thread's model, a `runtime.warning` (`codex_plan_mode_not_restored`) precedes the
turn's terminal; when its answer doesn't arrive in time, the mode may be back or not, and the warning is
`codex_plan_mode_restore_unconfirmed`. Either way the next `default` turn sends that mode once on its
`turn/start`. A `default` turn otherwise sends nothing, and a plan mode the session did
not send stays. A Codex that lists no plan preset, or does not know `collaborationMode/list`, fails a
plan turn with `codex_plan_mode_unsupported` before anything starts.

## Environment

By default Codex inherits the application's environment unchanged, so `HOME`, `XDG_*`, proxy, SSH,
Git and TLS settings reach it and Codex finds its own login and configuration. `CODEX_HOME` is set only
for a configured `homePath`, and `HOME` is never rewritten. Codex, and every command Codex runs, can
read that environment: an application that holds unrelated secrets in its environment should pass an
explicit `env`.

## Authentication

Codex signs in through its own two routes; the provider only drives and reports Codex's own account
methods and never reads, copies or forwards a token.

- **API key** (`credentials: { apiKey }`) by default goes in `OPENAI_API_KEY` and Codex logs in through
  `account/login/start` `{ type: 'apiKey' }`, launched with `cli_auth_credentials_store="ephemeral"`
  so the key stays in memory and never replaces a login stored in Codex's home. An `OPENAI_BASE_URL` in
  the environment becomes Codex's `openai_base_url` on this route. Readiness reports
  `diagnostics.data.authentication` `{ route: 'api_key' }`; the login flows are unsupported here.
  Readiness is `ready` and `authenticationState.read()` `authenticated` only once Codex accepted the key
  and its `account/read` shows `apiKey`. A key Codex refuses is `missing_credentials`
  (`codex_api_key_refused`) and `unauthenticated`; any other account is `unavailable`
  (`codex_api_key_unconfirmed`) and `unknown`.
- **Codex's own login** (`'harness-login'`): whatever login Codex's home holds, usually a ChatGPT
  account from `codex login`. Readiness and `authenticationState.read()` report it from Codex's own
  `account/read`: `{ route: 'harness_login', accountType: 'chatgpt', planType }` (no email), a stored
  API key as `accountType: 'apiKey'`, or `missing_credentials` with reason `codex_login_required` and
  `loginFlows: ['device_code', 'browser']`. An `account/read` the provider cannot verify (no
  `requiresOpenaiAuth`, or a missing or unknown account type) is `unavailable` (`codex_account_unknown`)
  with state `unknown`, never a sign-in.

Set `apiKeyDelivery: 'stdio-only'` on the driver to deliver an explicit key through the native
login request alone. The default is `'environment-and-stdio'`. With stdio-only delivery the adapter
removes inherited `OPENAI_API_KEY`, `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN` variables from the
child environment. It rejects those names in an explicit environment and duplicate key material in
launch paths or environment entries. The parent environment is unchanged. This setting leaves a
harness login alone. A custom spawner can see the process's stdin and must be trusted. An ordinary
driver still honors the configured destination, including `OPENAI_BASE_URL`.

On the ordinary driver with `sessionHome`, opening requires `account/read` to show the route's
account in the session's own home and working directory, including the project configuration.
Otherwise the opening fails with `codex_login_required` or `codex_account_unknown` and the home is
released. A signed-out instance home then does not make readiness refuse
(`authentication: { route: 'harness_login', home: 'session' }`). Login, sign-out,
`authenticationState.read()` and account quota act on the instance home. A session in a home of its own
follows that home: a login or sign-out of the instance home leaves it running, and a sign-out of its own
home (through any instance) makes its next turn fail with `codex_environment_source_changed`. Codex's
quota notifications from a session home other than the instance home are not published, because the
instance's quota describes one account.

A logged-in instance starts Codex's own login through the authentication port (with
`@agen-ai/agent-host`, `startAuthentication`):

- `browser` sends `account/login/start` `{ type: 'chatgpt' }`; Codex returns an `authUrl` and receives
  the browser's redirect on its own local callback. The progress is `awaiting_user` with a `browser`
  interaction.
- `device_code` sends `{ type: 'chatgptDeviceCode' }`; the progress carries Codex's verification URL
  and user code.
- Codex's `account/login/completed` settles the attempt. A success is confirmed by a fresh
  `account/read` in a separate Codex process and reports `completed` with the plan as account label;
  otherwise `failed` (`codex_login_not_stored`, `codex_chatgpt_login_failed`), without Codex's error text.
- `cancel` sends `account/login/cancel` and allows up to `limits.cancelGraceMs` (five seconds by default)
  for the reply, then the same grace for `account/login/completed`. The cancel reply and the matching
  login completion both count through the end of bounded process close, in either order. The provider then reads the home's account
  again. It resolves `canceled` only when Codex answered `canceled` and the account shows
  the login stored nothing, `completed` when Codex completed the login first, and otherwise `accepted`
  (Codex answered `notFound` or an error, gave no answer, or the account is unverifiable); a later
  `cancel` reads the account again, and can settle the attempt only until another login or a sign-out
  starts on that home; after that it stays `accepted`. The deadline (`deadlineAt`, else `limits.loginTimeoutMs`, five
  minutes) asks Codex to end the attempt and delivers `expired` to a reader that stays. Aborting
  the start signal releases a pending read with `AbortError`. Returning the reader releases it
  with `done: true`. The provider continues to own native cancellation. The start and the cancel are
  separate public writes, each with its own callers, and each is decided by its own callers' departure.
  The attempt's end is its reader's own receipt: a reader that returned or aborted without receiving it,
  before Codex answered or after, while the grace, process close and account read run, gets one late
  report, even when a cancel caller waited and received the cancel's own result. An ending Codex settled
  reports `codex_login_<status>_after_wait`, and one it left unsettled reports the cancel's own outcome
  (`codex_call_answered_after_wait`, for example, after `notFound`). Cancel callers that all left
  without their receipt, before Codex answered or after, get one report of Codex's answer to the cancel
  (`codex_call_answered_after_wait`, `codex_call_refused_after_wait` or `codex_call_unanswered_at_exit`
  with operation `account/login/cancel`), whether the reader stays, returns or reads the end. A disposal
  takes either report only from a reader or cancel caller that left after the disposal joined the attempt
  to end it, and only while one of the disposal's callers still waits when the attempt ends: once all have
  returned, a deadline included, that end is reported once. When the reader and the cancel callers have
  all left, Codex's answer to the cancel and the login's own end (`account/login/completed`) are two
  settlements, each reported once for its own write; an end known solely from the cancel's answer is one
  settlement, reported once as the cancel's. Nothing is reported twice. A start
  Codex never answers fails the attempt (`codex_login_start_failed`) once `limits.requestTimeoutMs`
  (else `processStartTimeoutMs`) has passed since the handshake, and `onDiagnostic` hears
  `codex_app_server_request_timeout`; one still unanswered when the attempt ends ends within the grace.
  Either way, closing the login process ends whatever login Codex began. A cancel initiated by the
  provider (the deadline, the start signal, the reader's return or the disposal) emits a late-outcome
  diagnostic of its own only if a cancel caller joined it and all such callers left.
- One login or sign-out changes a Codex home at a time, across every instance in the process that uses
  it. A second login fails with `codex_login_in_progress`, a sign-out during a login fails the same way,
  and concurrent sign-outs on one home join. Once the logout settles, another sign-out starts a fresh
  native request. Retrying an unresolved login cancel shares only the new account read. A login keeps
  its home until its process has closed; if the close
  fails, the next start retries it and fails with `codex_login_cleanup_failed` until it succeeds.
  `terminal` is refused.
- `signOut` sends Codex's `account/logout`. It waits up to `limits.requestTimeoutMs` (defaulting to
  `processStartTimeoutMs`) before closing the process. Callers still waiting receive `completed`
  on acknowledgement or `failed` (`codex_logout_failed`) on a native refusal, including one received during close. An unanswered
  logout returns `accepted` at the end of bounded close. Process cleanup failures go to `onDiagnostic`.
- Support for each account method is learned from Codex at run time. Without `account/login/start`, or
  without the requested login type, both flows fail with `codex_login_unsupported` or
  `codex_login_flow_unsupported` (`invalid_request`, no recovery) before any URL; other start refusals
  stay `codex_login_start_failed`. Without `account/logout`, sign-out fails with
  `codex_logout_unsupported`. Without `account/read`, the logged-in route is `ready` with
  `authentication: { route: 'harness_login', account: 'unsupported' }`, sign-in state is `unknown`,
  session homes open, a login completes on Codex's successful `account/login/completed`, and a cancel
  rests on Codex's own login messages. On the API-key route, a Codex without the API-key login is
  `unavailable` with `codex_api_key_login_unsupported` and sign-in state `unknown`.

A completed login or sign-out makes every instance on that Codex home follow Codex's new account
(readiness, the configuration catalog, quota and environment snapshots); running sessions keep running
(a session in a `sessionHome` other than the instance home follows only that home). A login started
this way replaces the login stored in that Codex home, as `codex login` would.

## What Codex does, as events

- **Items:** commands as `command_execution`, edits as `file_change` (paths relative to the session's
  directory, unique and sorted by code point; Codex's `add`, `delete` and `update` as `created`,
  `deleted` and `modified`, or `renamed` with a move path; a path the protocol cannot carry exactly,
  outside the session's directory or with surrounding whitespace, is left out of the list, which is
  then `truncated`, never trimmed or rewritten), each change's diff streamed as Codex wrote it on the
  item's `file_change_output`, MCP calls as `mcp_tool_call`, web searches as
  `web_search`, dynamic tools, hooks and sleep as `dynamic_tool_call`, image generation as a generated
  image resource, compaction as `context_compaction`, unknown items as `unknown`. An item's outcome
  comes from all of Codex's evidence for it, each value compared exactly as Codex sends it: a decline
  or interrupt (a command, file change or collaboration call Codex reports `declined` or
  `interrupted`) is `canceled`; any failure Codex reports is `failed`, whatever the status says (a
  `failed` status, a command's non-zero exit code, an MCP call's `error` or a result with
  `isError: true`, a dynamic tool's `success: false`, an image's `failure`, a subagent `errored` or
  `notFound`; Codex reports a declined or canceled MCP call as `failed` with an error and no result);
  and `completed` needs Codex's completed status, the result Codex sends with a success and no failure
  (a command's exit code 0, an MCP call's result, a dynamic tool's `success: true`, an image's result,
  file id or saved path, a known state for every subagent, and for a spawn the subagent it started).
  A kind whose schema has no status (messages, hook prompts, function-call outputs, reasoning, plans,
  web searches, image views, sleep, compaction, review markers) is completed by its `item/completed`,
  which Codex sends once it ended.
  Anything else, including a denial whose result is absent and every item of a kind the provider does
  not know, is never `completed`: the item stays open as `unknown` until its turn's end settles it.
  A second `item/started` carrying the same open native ID updates that item. Codex can resend the start
  after a retry. The item keeps its text reconciliation position across attempts. A message for an item its turn already ended
  never fails the turn, and nothing reaches the ended item: a completion identical to one Codex already reported for
  the item is dropped with a `codex_item_repeat_dropped` diagnostic, and anything else (a start, the same as the first
  or not, more output, or another completion) opens a piece of its own, whose references cite Codex's item, after a
  `codex_item_repeat_published_separately` diagnostic. Codex's later messages for the item continue that piece until
  it ends in turn. A piece opened by output carries only its text, as output for an item Codex never started does.
- **Approvals:** Codex's command, file-change and permissions prompts open one request at a time with
  exactly the options Codex's own interface offers for the prompt, in Codex's order, each answered with
  the exact value Codex offered. A command prompt offers every decision Codex lists in
  `availableDecisions` (`accept`, `acceptForSession`, `acceptWithExecpolicyAmendment`,
  `applyNetworkPolicyAmendment`, `decline`, `cancel`), an exec-policy amendment whose command spans
  lines included, and a decision kind the provider does not know under Codex's own name, its effect left
  to Codex. When Codex lists none (`availableDecisions` absent or `null`), the options are Codex
  0.167.2's own defaults for the prompt: `accept`, the proposed exec-policy amendment and `cancel`;
  `accept`, `acceptForSession`, the proposed allow rule and `cancel` for network access; `accept` and
  `cancel` for additional permissions. A file-change prompt, which lists none, offers `accept`,
  `acceptForSession` and `cancel`, as Codex's own client does, with no `decline`. A permissions prompt
  offers the four grants Codex's own client offers: for the turn (`turn`), for the turn with strict auto
  review (`strictAutoReview`, answered `{permissions, scope: "turn", strictAutoReview: true}`), for the
  session (`session`), or none (`decline`, answered `{permissions: {}}`). Answers Codex remembers
  itself (`acceptForSession`, the policy amendments, a turn or session permission grant) are
  `provider_managed_remembrance` options whose explanation says what Codex keeps, since the Agent
  Protocol has no turn persistence. A decision kind the provider does not know is a refusal (`denied`)
  only when its name, exactly as Codex spells it, starts with `decline`, `deny`, `reject`, `cancel` or
  `abort`. Decisions in a shape the provider cannot read open with Codex's defaults
  (`codex_approval_decisions_unread`). Labels stay within 120 characters with both ends of a host
  visible, and the explanation names the full host. More than 16 decisions are cut
  to the first 16 (`codex_approval_options_limited`), the Agent Protocol's limit. MCP tool-call
  approvals offer what Codex's own client offers: Allow, each remembered answer Codex's `_meta.persist`
  lists, exactly as Codex wrote it (`session` as "Allow for this session", `always` as "Always allow",
  one Codex defines later under its own name), and Cancel, with no Decline, the tool's arguments as the
  description. A remembered answer replies `{action: "accept", _meta: {persist}}`, detected from each
  request, never from a version; a cancel the person chooses replies
  `{action: "cancel", _meta: {codex_approval_cancellation_reason: "user"}}`, as Codex's client marks
  it. A request from a thread or turn the session cannot attribute opens in the active (or next) turn
  with Codex's thread, turn and request ids. During teardown the provider cancels a held request using
  Codex's own `cancel`, `decline` when the prompt offers that choice instead, or an unmarked
  `{action: "cancel"}` for an MCP prompt. Waiting requests open in Codex's order. If unread output fills the backlog, the provider pauses
  stdout until the application reads again.
  The provider initializes Codex with `requiredHumanApproval`, so a command that a managed
  `requirements.toml` rule marks `prompt-user` reaches the application as a `humanCommand` approval
  offering the one-time decisions Codex lists (`accept`, `decline` and `cancel` when it lists none); its
  subject item stands only for the checkpoint, completes once answered and is canceled when Codex
  withdraws it or the turn ends, and the command Codex runs after approval is its own item. A
  `writeStdin` approval refers to the running command, and a command approval kind the provider does not
  know is handled as a command approval.
- **Questions:** `item/tool/requestUserInput` and MCP elicitations become structured elicitations
  answered in Codex's reply shapes. Truncating display text leaves the native prompt open. Question text (or
  header), option labels and descriptions, and MCP messages, titles and descriptions are shown exactly
  as sent (only the display policy, once, and the protocol's length limits apply). Answers are always
  Codex's own values, and field ids such as `__proto__` reach Codex unchanged. Every question is an
  optional field, as Codex's own client lets a person skip one, and a skipped question gets Codex's own
  empty answer (`answers: []`); `isSecret` questions are `sensitive` fields. An `isOther` question takes
  a free-text answer; one given alone is sent as Codex's client sends it,
  `["None of the above", "user_note: <text>"]`. Questions that share an id are each asked
  (`codex_request_question_ids_shared`), and Codex gets the answer to the last of them, as its own
  client keys answers by id. MCP forms keep each property's type and optionality: strings are text
  fields, booleans are boolean fields answered `true` or `false`, `enum`, `oneOf` (`const` and `title`)
  and `enumNames` are single selects, `items.enum` and `items.anyOf` are multi selects, and numbers and
  integers are text fields sent as the JSON number typed. MCP `maxItems` and string `maxLength` are
  published as the field's limits; `minItems`, `minLength`, `minimum`, `maximum`, `format` (`email`,
  `uri`, `date`, `date-time`) and number parsing are checked before anything is written, and an answer
  outside them is refused with `codex_request_answer_invalid` while the request stays open. MCP length
  bounds count UTF-16 code units, as the Agent Protocol does. A property's `default` is not shown,
  because elicitation fields cannot carry one. The Agent Protocol carries 16 fields and 100 choices a
  field: the first 16 questions are asked and the rest get Codex's own empty answer; an MCP form offers
  its required properties first, and properties or choices beyond the limits get no value; either
  reports `codex_request_choices_limited`. An MCP elicitation that asks for no values offers Allow, each
  remembered answer `_meta.persist` lists, Deny and Cancel, as Codex's client does. A URL elicitation
  offers to open the URL (shown as the description) and continue, or to decline, and a person's cancel
  declines it, as Codex's client does. A tool suggestion (`_meta.codex_approval_kind: "tool_suggestion"`)
  is labeled with the tool's name and offers what Codex's client offers: with an install link (shown as
  the description), to install, or enable, and continue (`{action: "accept"}`), or to decline, a
  person's cancel declining it; without one, to continue (`{action: "accept", content: {}}`) or to
  cancel. Codex reads a suggestion's `_meta.persist` only with a decline, which its client never sends,
  so no answer offers to remember it; a suggestion type the provider does not know offers to open the
  link and continue. Any other mode (`openai/form`, `openaiForm`, `openai/userVerification` or a later
  one, which Codex sends only to clients that opt into them, as the provider does not) opens the same
  way, as its fields or as those answers. A person's cancel of an MCP tool call's form carries Codex's
  user cancellation mark, as for the approval.
- **Client callbacks:** `item/tool/call` (a client dynamic tool restored with a thread another client
  created) gets a failed tool result saying no client handler is registered, with
  `codex_dynamic_tool_unavailable`, because the Agent Protocol has no request kind that hands a tool call
  to the application. `currentTime/read` gets the session clock. Legacy `execCommandApproval` and
  `applyPatchApproval` get Codex's `abort`. Callbacks the provider never opts into
  (`account/chatgptAuthTokens/refresh`, `attestation/generate`) get JSON-RPC method-not-found with
  `codex_request_unsupported`. Request ids keep their JSON-RPC type. The provider answers these
  callbacks as Codex sends them, during a turn or a compaction, whether or not the operation's outputs
  are being read.
- **Subagents:** Codex's own subagents are `collaboration.updated` nodes (nested ones as children,
  titled with Codex's nickname when it gives one) and `collaboration_tool_call` items; requests from
  any subagent surface in the active turn. A subagent's items, text and warnings publish in the turn
  reading them with the subagent's own thread, turn and item ids. The child's own turn end settles its
  execution and the items it left open. Parent settlement carries child holds and open items forward,
  including when native parentage is still missing, with a `codex_subagent_item_open` diagnostic.
  Child aggregate plans publish as attributed plan items. Aggregate diffs publish as referenced
  artifacts or as file-change streams when too large for one artifact. Child traffic read while no
  parent turn runs publishes
  right after the next turn's `turn.started`, in Codex's order. A finished subagent's node lists the
  images it generated as `resourceIds`. A subagent's error is a `codex_subagent_error` (or
  `codex_subagent_retrying`) warning and leaves the parent turn's outcome alone; an interrupted
  subagent is canceled with reason `other`, since Codex does not say who stopped it, and a failed one
  carries Codex's message. The only control is `inspect`, because Codex spawns and steers its subagents
  itself.
- **Usage:** one authoritative snapshot series: the latest cumulative total of every thread in the
  session's tree, so descendants are `included`.
- **Configuration:** `model`, `reasoning_effort`, `approval_policy`, `sandbox_mode`,
  `approvals_reviewer` and `permission_profile`, read from the installed Codex (`model/list`,
  `config/read`, `permissionProfile/list`) through the instance configuration port. Every field starts at `codex-default`, which sends nothing and keeps the user's
  own `config.toml` value or Codex's default. Codex keeps a sent value on the thread, and Codex 0.167.2
  applies its configuration only when it creates a thread: neither a running nor a resumed thread follows a
  changed default (offline, the installed Codex keeps a thread's approval policy and sandbox after
  `config.toml` changes, a new process resuming it with nothing sent reports and runs the stored values,
  and only a new thread takes the change). Each setting has one controller per session, the only place its value is
  decided: it holds the value found, the member's intent (the last selection Codex accepted, else `codex-default`), a
  selection awaiting Codex, the plan mode the provider set, and a queue in which each request carrying the setting
  waits for the previous one's answer. A selection is not acted on when it is made: it rides on the next request that
  carries its setting (`turn/start` for every setting but a sandbox mode, which only a thread opening carries, so a
  sandbox selection opens the next turn's thread in a new Codex, restoring nothing first, as Codex keeps every accepted
  setting on its thread across processes). Codex accepting that request makes the selection the intent; a refusal
  drops it, so the session shows the intent again and the next turn does not send it; a lost answer leaves it waiting,
  sent again. The member's latest selection wins: one equal to the intent is no selection, unless a request awaiting
  Codex carries another. A selection made while a turn is active or waiting is refused. After the session sends a choice,
  returning the setting to `codex-default` sends Codex's own value once, and later turns send nothing for it. Codex's own value is
  what the thread's `thread/start` or a `thread/resume` reported for a setting the opening did not carry
  and the session held no value for; else, for a thread the session started, the value of the session's
  own `config/read` as Codex bound it at that start (or Codex's default model and effort), and for a forked thread the
  value it was forked with. An opening that
  reports `reasoningEffort: null`, as 0.167.2 does for a thread with no effort of its own, makes Codex's own
  effort the model's default effort, on a resumed thread as on a started one. Codex 0.167.2 takes `effort: null`
  as no change and keeps a written effort when the model changes (offline, the thread keeps its effort and the
  next resume reports it), so a restored effort other than the thread's own is written again whenever the model in
  effect changes its default; the thread's own effort stays with it, as Codex keeps it. A resumed
  thread's `config.toml` is never read for it. A restored value is never taken for the member's choice,
  and the instance's configuration never stands in for the session's. Nothing is sent while Codex holds a
  value equal to its own. A value counts as sent only once Codex accepted it, and a lost receipt is
  restored once. When Codex's own value is unknown (the resume carried the session's value, or the read at
  the start failed or timed out), the value stays on the thread, nothing about it is reported as applied,
  and the turn warns `codex_default_not_restored`, once until the value is known again. So does a value an opening
  reported in a form the provider cannot read (an approval policy other than a name or a `granular` object, an
  `externalSandbox` policy, or an id the catalog would refuse): it is left as it is, never replaced by the session's
  configuration or Codex's default model. Every value Codex reports is read back through the definitions the catalog
  offers it by (an approval policy's name or `granular` object, and ids of any script up to 160 characters, with no
  control characters or outer whitespace). `permission_profile` offers the named permission profiles the
  running Codex lists for the catalog's working directory, by Codex's own id (for example `:workspace`),
  and sends the chosen id as `permissions` on `thread/start`, `thread/resume`, `thread/fork` and
  `turn/start`. A profile Codex lists with `allowed: false` (for example one a managed
  `allowed_permission_profiles` list omits) is not offered. A Codex without `permissionProfile/list` has
  no `permission_profile` field; any other refusal of the list leaves the rest of the catalog as it is
  and offers only `codex-default` until the next settings probe. Codex does not combine a profile with
  a sandbox mode, so a configuration choosing both is refused before anything is sent, with
  `codex_permission_profile_with_sandbox_mode`. A profile and a sandbox mode replace each other on the
  thread, so a request carries at most one of them and choosing one sends nothing for the other.
  Returning either to `codex-default` restores Codex's own value of that setting (for the profile, the
  one Codex reported for the thread, or the session's `default_permissions` when its configuration sets
  no `sandbox_mode`), else Codex's own value of the other. A close has one deadline, `limits.requestTimeoutMs` from
  the moment it begins, and every wait below spends from it; the close returns by it, and a process's shutdown still
  in its grace goes on after (see What the host relies on). The deadline is the exported `close` itself, so nothing
  above it waits longer, and a `close` called again after a failed cleanup returns by a deadline of its own. None
  waits for the application to read its output. When the session closes with a setting to return, or a
  request that wrote one still awaiting Codex, a running turn, or a running compaction's native turn, is interrupted
  first and the close waits for Codex's `turn/completed`, so the turn never runs a step with a restored value; a turn
  Codex does not end by the deadline, or one whose `turn/start` answer and `turn/started` both left it unnamed, leaves
  every setting on the thread, reported as below. A close with nothing to return ends a running turn with its process,
  as before. Then the close waits, until the deadline, for Codex's answer to each request it sent that wrote a
  setting, and every setting that moved from where the session found it, as those answers leave it, returns there in
  one `thread/settings/update`, plan mode included, which Codex answers once it has queued the change. An answer
  still missing at the deadline counts as lost; one waiting in output nothing read yet counts once the close drains
  that output. A plan Codex
  accepted stays to be returned while it may be on the thread, even when a later plan turn's answer is lost. A plan turn's
  closing update and the next turn are ordered by the same queue: the next turn decides its mode from that update's
  answer. A setting is found at the value the thread had when the session first had it: on a
  thread the session created (`thread/start` or `thread/fork`), the value the opening sent, or for a
  setting it did not send (the model and reasoning effort travel with turns), the value Codex reported
  creating the thread with; on a resumed thread, the value Codex reported for a setting the resume did
  not send, while one the resume sent has no known earlier value. A setting moved when its value as
  Codex acknowledged it differs from that, so the settings a session created its thread with send and
  report nothing. A moved sandbox mode returns through the permission profile the thread was found
  with, because that method takes a sandbox only as a policy object, and `permissions` never travels
  with a sandbox. The return waits only until the close's deadline: a
  moved setting whose found value is unknown or cannot be sent (Codex reports no profile for some
  threads), a Codex without the method, or a refusal leaves the setting on Codex's thread, and
  `onDiagnostic` hears `codex_settings_not_restored` once per session, without content. A restore with no
  answer by the deadline is unconfirmed and reports `codex_settings_restore_unconfirmed`; how Codex's later
  answer, or its exit without one, is reported is described under close in What the host relies on. A reasoning effort the thread was found without returns as the default effort of the
  model the thread runs once the others return, since Codex cannot clear one: the thread keeps that effort
  as its own. A sandbox mode returns only when the permission profile the thread was found with is known;
  that does not refuse the member's selection and is reported with the same diagnostic when it applies.
  The plan's closing update and the close's return write only to undo what was sent: neither ever carries a
  member's selection, which only a turn's or an opening's request carries. Once the close begins, nothing but its
  interrupt of a running turn and its return is written. A new selection, turn or operation is refused, and so is a
  turn or an operation while a compaction runs. A compaction holds the session from its `thread/compact/start` until
  Codex ends its native turn, which Codex's own `turn/started` names as it arrives, so the close interrupts it however
  the application took the compaction's output, even if its output callback failed or stalled. Work queued before
  the close, a compaction, a steer or a turn's
  `turn/start`, is abandoned with the closed error when it would be written, and so is the application's answer to a
  Codex request, even when the source check made for that answer began the close; Codex's requests that a turn's end
  withdraws are still answered. A plan turn's closing update already written settles from Codex's answer, which,
  once the close began, it waits for until the close's deadline rather than its own timeout. So the
  close's return carries the mode only when that update may not have taken it; one not yet written is left to the
  close's return, whichever of the turn's end and the interrupt's answer Codex sends first. Either way the turn gives no
  `codex_plan_mode_not_restored` once the close began: the mode is the close's to return, and to report if it cannot.
  A close while a turn opens
  the thread in a new process, after a sandbox selection or a discarded process, waits until the deadline for that
  process to reach the thread and returns the settings through it. A `thread/resume` that process first sends after
  the close began carries only the thread and its directory, never a setting; one already sent keeps what it carried,
  which counts from Codex's answer. With nothing to return the close stops that process instead, and a close never
  starts or forks a thread. A selection other than the intent that no request which reached Codex carried, a turn the
  close stopped before its `turn/start` included, is abandoned, and `onDiagnostic` hears `codex_settings_not_applied`
  once per session, without content. A selection whose request Codex never answered may be on the thread, so it is not
  reported that way. When no process reaches the thread, the close still reports: `codex_settings_not_restored` for a
  setting it would have returned, and `codex_settings_not_applied` for a selection no request carried. An observer
  that closes the session again from one of these diagnostics joins the same close.
- **Images:** run and steer input accepts up to 6 local PNG, JPEG or WebP images (10 MiB each, 25 MiB
  in total, 6,000 pixels per side), sent as Codex `localImage` inputs.
- **Also:** steering on the active turn (with the same text, images and content references a run
  accepts), interruption, the `compact-context` operation (Codex asks the model to summarize the conversation and
  replaces the thread's history with that summary and the earlier user messages, recorded as a compaction
  checkpoint; later turns see the summary instead of the earlier turns in full), native structured output per turn, context
  usage, environment inventories (skills, plugins, apps, MCP servers; an MCP server's startup status
  invalidates the integrations) and ChatGPT account quota (Codex's own `ordinaryUsageAllowed` verdict is
  the included allowance: allowed, exhausted or unknown; API-key instances, a Codex that needs no OpenAI sign-in, and a Codex without
  `account/rateLimits/read` report quota inapplicable; each read starts a fresh Codex, so a self-update
  that adds the method makes quota available on the next read; an account read the provider cannot
  verify reports it temporarily unavailable).
- **Context usage:** `context.usage.updated` for the session, from Codex's `thread/tokenUsage/updated` of
  the session's own thread: the latest request's `last.totalTokens` against Codex's `modelContextWindow`.
  Nothing is published when Codex reports no window or a count above it, a sample equal to the last one
  is dropped, and a lower one waits until a completed compaction is published, since the runtime accepts
  a decrease only after one.

### Optional turn selection evidence

The ordinary driver keeps the native `turn/completed` attachment by default. Set `turnSelectionEvidence: true`
on the driver to replace just this attachment. Verified sessions always use the selection report. Read
`output.evidence` on `turn.completed` with `parseCodexTurnSelection` from the portable package root. Preserve the
original event, native references and approved pair in a private, authenticated journal. Exclude the
binding and authority revision. The event-only callback omits evidence. Legacy evidence retains its
original format and cannot establish a selection retroactively.

`parseCodexTurnSelection(output.evidence)` validates the complete `codex.turn_selection.v1` attachment
offline and throws `TypeError` on malformed input. Correlate the SDK session and turn separately from
the report's native `threadId` and `turnId` in `event.providerRefs.conversationId` and
`event.providerRefs.turnId`. A `reported` observation from `settings_update` or `active_thread_read`
can differ from the outgoing request. When the thread becomes inactive, the SDK keeps earlier
observations and stops attributing new thread-wide settings to the turn. A live read containing
history can contradict a selection but cannot prove it. A missing effort remains unknown. Contradictory observations
produce `conflict`. Missing, ambiguous, protected or oversized evidence can yield `unavailable`.

Admission describes the original task at the time the SDK publishes its terminal. A pending
steering recheck blocks new grants and steering writes. By itself it leaves the original
`checked_before_send` admission intact. Revocation, expiry or a detected account change
before publication yields `invalidated` even during a recheck. For a controlled session,
a downgrade at delivery also invalidates the launch receipt. It preserves the native turn
outcome and any earlier invalidation reason.

For strict evaluation, require a successful outcome and cleanup, `checked_before_send` admission,
matching approved, requested and observed pairs, the expected provider and no reroutes. Treat
`unchecked`, `invalidated` and absent evidence as insufficient. The report leaves the terminal
outcome intact and cannot attest to backend execution.

## Display policy

The credential guard applies by default. Without a `displayPolicy`, unmasked text keeps Codex's surrounding
whitespace and interior newlines subject to each Agent Protocol field's own rules. A value longer than its
field's bound is cut there (marked `truncated` where the field allows), and fields the protocol requires
to be canonical (names, command and query summaries, error and warning messages, subagent objectives and
progress) drop surrounding whitespace and are omitted when blank. An application that shows harness
text to other people can pass `displayPolicy`, for example `createRedactingDisplayPolicy()` from
`@agen-ai/provider-kit/node`. The policy sees each raw Codex value exactly once, with its field role,
before any normalization: item text, titles and summaries, streamed deltas, plans, command, tool, hook
and subagent text, warnings and errors, request text (approval reasons, questions and options, MCP
elicitations), configuration-catalog labels and environment metadata. A value the policy omits shows
as `[REDACTED]`. If the policy throws on a display label, the item or option stays with that same
placeholder. A display path it changes is withheld. The policy receives display text only.
Identifiers, references, digests, option values, enum tags and media types stay outside the policy.

Before opening an approval or elicitation, the provider emits `codex_request_display_changed` for
altered, hidden or truncated text. The warning's request reference matches the upcoming request ID
and its message names the affected fields. A file-change preview arrives on the file-change item.
An exec command and its working directory or an MCP URL are available as an `application/json`
artifact before the prompt opens. Its reference carries the request ID and its bytes hold `command`
and `cwd` when available, or `url`. Display text is bounded and selections use the original native values.
The provider reports fields or choices moved or omitted by the protocol limits before the prompt
opens. For an MCP form, the event budget goes to whole required fields first. The final `Additional
answers` field accepts a JSON object when the form exceeds the field limit or a required field
cannot fit directly. Its description names the fields, types and constraints within the description
limit. The provider checks the JSON against the native fields before sending it. Protected names and
choices use public aliases in the JSON field, and the reply restores their native values. Optional
fields that cannot fit in the form can be left unanswered, including forms with no direct fields.

### Limiting credential discovery

Set `credentialDiscovery: 'declared-only'` on `createCodexProviderDriver` to stop the Node adapter
from searching local credential files, plugin caches and configuration layers for masking. This
option applies to every instance of the driver, including probes, session homes and turn refreshes.
Readiness reports `diagnostics.data.maskingMode` as `'declared-only'`. The default is `'ambient'`.

In declared-only mode the guard covers the supplied API key, known credential variables in an
explicit `env`, and `extraSecretValues`. Supply a minimal environment and declare any other secrets
that could appear in output. A child can still inherit the parent environment if you omit `env`.
Codex continues to read its own settings and login. The adapter still requests native configuration
and requirements for normal operation. Secrets from inherited variables, native replies and files
can reach output, diagnostics or stderr unless you declare them. Decide what is safe to show or
retain before enabling this mode. The credential discovery rules below describe the ambient default.

### What masking covers

The provider replaces learned credentials by value with `[REDACTED]` in published text, including readiness,
authentication state, configuration labels, thrown errors, events, diagnostics and stderr. The guarantee covers string
credentials at sources the provider traces, in fields Codex or a library it uses writes, documents or treats as secret.
Each source's admission rule below also applies to a hand-written file in the vendor's format.

#### Environment and declared values

The provider learns the configured API key and the documented credential values in the environment
Codex receives, whether the driver inherits it or receives an explicit `env`. The built-in names are
`OPENAI_API_KEY`, `CODEX_API_KEY`, `CODEX_ACCESS_TOKEN`, `AWS_BEARER_TOKEN_BEDROCK`,
`CODEX_CONNECTORS_TOKEN`, `CODEX_GUARDIAN_DECISIONS_API_KEY`, `AZURE_CLIENT_SECRET`,
`CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN` and `NODE_REPL_AUTH_TOKEN`, at any length. The credential variables
only aws-config reads, `AWS_SECRET_ACCESS_KEY`, its fallback `SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`,
`AWS_SECURITY_TOKEN` and `AWS_CONTAINER_AUTHORIZATION_TOKEN`, are learned at eight or more characters, so
LocalStack's `test` and moto's `testing` stay ordinary text, and so are `GH_TOKEN`, `GITHUB_TOKEN`,
`GH_ENTERPRISE_TOKEN` and `GITHUB_ENTERPRISE_TOKEN`, which Codex's network proxy brokers, and
`CLOUDSDK_PROXY_PASSWORD`, which the `gcloud` Codex runs reads. So is the userinfo password, as written and
decoded, of each proxy URL Codex's HTTP clients and network proxy read (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`,
`WS_PROXY`, `FTP_PROXY` and their lowercase, npm, Yarn, Bundler, pip and Docker forms), and each header value of an
`OTEL_EXPORTER_OTLP_HEADERS` list and its `TRACES`, `METRICS` and `LOGS` forms, as written and URL-decoded, at eight or
more characters. opentelemetry-otlp 0.31.0 adds those headers to every exporter Codex builds, and a value from the
environment fails closed: it is a secret, a key under a name such as `x-honeycomb-team` included, unless its name
carries an identifier or configuration category (region, project, account, org, version, content type, user agent,
trace, span, request id) and no credential term. The token after an auth scheme counts under any name.

#### Configuration fields

Codex types a value `RedactedString` where it may hold a secret, and the provider judges each such value by one rule. In a named
map such as `config.toml`'s exporter headers or a model provider's `http_headers` and `query_params`,
values use an eight-character floor and the name rules below. Managed browser request headers from
`configRequirements/read` and network injection headers in readable `/etc/codex/requirements.toml` use that floor
under every header name. Every process reads system policy before launch and requests effective requirements during its opening hold. Effective browser
header names and values identify authored TOML spellings. Readable local fields supply credentials when either configuration request
fails, including a refusal during the handshake. A local read deadline reports the unread policy sites in readiness even when the
effective requirements request succeeds. For network injection, the provider reads `network_proxy.header_injections[].headers`, its
`experimental_network` alias and `permissions.network.header_injections[].headers`. One rule, keyed by the header's name, decides which token after a scheme word is a secret
alone, at every header source (a model provider's `http_headers`, an MCP server's literal `http_headers` and its
`env_http_headers`, `OTEL_EXPORTER_OTLP_HEADERS`, and the headers of `environments.toml` and Google's external
accounts). In an `Authorization` or `Proxy-Authorization` header the token after the first word, whatever that word is
(HTTP's grammar: Discord's `Bot`, Azure's `SharedKey`), is a secret at eight or more characters. The first word counts as
a scheme only if it is a reference, a genuine scheme or shorter than 8 characters, and a reference is never measured:
only then does a first word followed only by references teach nothing, and only then is the prefix excluded when measuring a partial match. Spaces and tabs between references, including inside a nested default, still leave a run of references.
For example, `Negotiate ${A} ${B}` and `Bot ${X:-${A} ${B}}` teach nothing from their configured spelling.
A literal anywhere after the first word makes the value subject to the whole-value rule. Any other first word is a secret
alone at eight or more characters, whatever follows it (two or more literal tokens included), so
`Authorization: <long literal> ${REF}`, `SharedKey ${X}` and `tv0000raw-first-0034 tok-a tok-b` are protected whole,
the literal and `SharedKey` alone besides, at every header source. A genuine scheme is one of
`CODEX_GENUINE_SCHEMES` (`src/node/credentialNames.ts`), the one list: the IANA HTTP Authentication Scheme Registry
(`Basic`, `Bearer`, `Concealed`, `Digest`, `DPoP`, `GNAP`, `HOBA`, `Mutual`, `Negotiate`, `OAuth`, `PrivateToken`,
`SCRAM-SHA-1`, `SCRAM-SHA-256`, `vapid`) and the widely deployed `AWS4-HMAC-SHA256` and `Signature`, so
`Signature keyId=…` leaves `Signature` visible. Genuine scheme names and credential terms compare case-insensitively
within ASCII. Unicode lookalikes such as `ſignature` and `PrivateToKen` are ordinary words. A service's own word (Dynatrace's `Api-Token`, Opsgenie's `GenieKey`)
is protected alone in either Authorization header. Process environment entries and model query parameters use
the genuine-scheme and single-token rules even when their entry name is `Authorization` or `Proxy-Authorization`. For example, OTLP protects `Api-Token ${REF}` in both its
decoded and encoded spellings and leaves the reference alone visible. Partial matches in that header value are measured
against its whole length, including when the token after `Api-Token` is also protected on its own. Under
another name with a credential term, a genuine scheme in any case teaches its token at eight or more characters.
`X-Auth-Mode: Api-Token inventory` protects the whole value and leaves `inventory` visible on its own.
The exact spellings `Bearer`, `Basic`, `Token`, `ApiKey`, `Api-Key`, `Api-Token` and `DPoP` also teach a
single token of 16 or more characters under any name. For example, `X-Auth-Mode: Api-Token test-value-0000x`
protects the token on its own and the whole value. Many scheme words are
English words: `X-Title = "Basic Assistant"` and `X-Release-Note = "Digest summarizer-for-release-notes"` are hidden
whole in a map Codex marks secret, never a word of them alone. Any other first word is ordinary text, so
`X-Title = "Codex Assistant"` teaches no word alone. Whichever branch learns a token, a reference's non-empty default in
the value stays a secret, and under a credential-term name (`Authorization` included) the whole value stays one beside
the token, so `DB_PASSWORD = "mutual octopus-river"` hides `mutual` too. A value whose trimmed text is exactly a
genuine scheme name, in any case, is a public word and never learned, written literally or filled from a variable,
whatever names it: `AUTH_TYPE = "negotiate"` in an MCP server's `env`, `CURL_AUTH = "Negotiate"` in
`shell_environment_policy.set` and `X-Auth-Mode: Negotiate` mask no word. For the scheme branches a location name
(`…_FILE`, `…_PATH`, `…_DIR`, `…_URI`, and a header's `…-File`, `…-Path`, `…-Dir`, `…-Uri`) or a system variable's is
no credential name, so `API_KEY_FILE = "Digest …"` and `X-Api-Key-File: Digest …` teach no token alone; a value Codex
types `RedactedString` stays a secret whole under such a name, unless it is exactly a scheme name. That holds except for an entry whose name carries one of the categories above and no
credential term: Azure's `api-version = "2025-04-01-preview"` and a `content-type` stay visible, and a short value
such as `on` does too. Only a category exempts an entry there, and a credential term always wins: a location suffix
(`api_key_file`) or a system variable's name (`PWD`) exempts none. A value made only of `${NAME}` references, which
Codex sends unexpanded, holds no secret. The same rule applies after a qualifying scheme. A default containing literal text follows the
entry's rules. A default for a credential-named variable is protected even under an ordinary header name. A bare
genuine scheme default and a bare variable reference stay visible on their own. Reference syntax applies only to configured text (Codex's configuration, `environments.toml` and a
Google external account's `headers`): a raw token a store holds (`auth.json`, `.credentials.json`, the AWS and Google
files, the gateway and token files) is learned whole whatever its shape, so a stored `${NAME}`, `$UPPER_NAME`,
`${A} ${B}` or `Bearer ${NAME}` is a secret. So is a value Codex substitutes from the environment it inherited (a
filled `env_http_headers` entry, `bearer_token_env_var`, or `env_key`), which Codex never
expands again: its token and a long first word are learned alone whatever their shape, where a configured literal of
that shape keeps the reference-only rule. The exporter parses `OTEL_EXPORTER_OTLP_HEADERS` as a configured header map.
Its decoded values determine which tokens and first words are credentials, including their original percent-encoded spellings.
Reference-only tokens stay visible in both forms. The unnamed values, a model provider's `model_catalog_url` and each argument of its `auth`,
`aws.credential_export`, `aws.auth_refresh` and (since 0.172.0) `gateway_oauth.credential_export` commands, are secrets whole at eight or more characters, as Codex marks
them, and so are the catalog URL's password and each of its query values, unless that part is made only of
references. A model provider's `gateway_oauth` and a readable requirements file's `config_server.oauth` protect
the userinfo password and query values in `authorization_url`, `token_url`, `device_authorization_url` and `resource`
by the same component rules. Their public URL parts stay visible. For a catalog query value with a classified scheme and token, the token is also protected on its own.
Only its token positions count toward a partial match, so a scheme word such as `Signature` stays public on its own.
Codex 0.167.2's `config/read` shows every exporter header as `[redacted]`, so the provider reads each of these
values, as the file holds it and with the raw form an escape gives it there, from the `config.toml` of the layer
`config/read`'s `origins` names for it (user, system, project or a managed file), whatever `config/read` shows. At
the opening and again before each turn it reads whole every layer file `origins` names, and the system, managed and
user layers (`/etc/codex/config.toml`, `/etc/codex/managed_config.toml`, `$CODEX_HOME/config.toml`), which Codex opens and rebuilds its exporters from on every
account change, a routine token refresh included. So a header added mid-session to any of them is learned too, even to
a layer that set none of these values when `config/read` ran. A successful configuration read only learns a
literal site's written spelling when its decoded layer value matches the effective value. After a refused
configuration read, the guard also learns literal-site strings from parseable system, managed, user and discoverable
project layers. A turn after an opening whose bound ran out before the layers were read reads them. An exporter header from a layer with no file the provider reads (MDM, a cloud
requirements bundle, `-c` flags, a legacy managed configuration from MDM), or in a file it cannot parse or that no
longer holds it, stays untraced, whatever `config/read` shows for it. The driver option `extraSecretValues` declares literal secret
values the application supplies through configuration the provider cannot classify itself, such as
an MCP `env` value under a name with no credential term. For example, use
`createCodexProviderDriver({ extraSecretValues: [mcpToken] })` when the application's MCP configuration
supplies `mcpToken`. The option only registers the values with the publication guard. Codex receives
its own configuration and environment through the normal routes. From Codex's `config/read`, the
provider learns each model provider's `env_key` variable and `experimental_bearer_token`, every other value Codex
types `RedactedString` by the rule above, each MCP
server's `bearer_token_env_var` variable and `oauth.client_secret`, the enterprise identity
provider's `mcp_enterprise_managed_auth.idp.client_secret`, and the remote message board's
`features.multi_agent_v2.message_board_remote` `bearer_token` and `bearer_token_env_var`.
Enabled plugins' MCP servers (each entry of `config/read`'s `plugins` whose `enabled` is not `false`)
are read where and as Codex reads them, with the same site rules. Codex loads one cached version from
`CODEX_HOME/plugins/cache/<marketplace>/<plugin>/`; the provider reads every cached version, at most 64,
whichever one Codex loads. With more than one cached version, and for every cached remote plugin, each value
keeps the literal rule's floor of eight characters, a documented credential field included, as Codex may not load
it. A root `plugin.json` with the Agent Plugins 1.0.0 schema comes first (one that does not parse is no such
manifest, and the Codex manifests are read as if it were absent): its `mcp.json`, which must carry the 1.0.0 MCP schema,
holds `stdio` servers with a literal `env`, in which Codex expands `${PLUGIN_ROOT}` (the version's real
path) and `${PLUGIN_DATA}` (`CODEX_HOME/plugins/data/agent-plugins/` and the SHA-256 of the marketplace,
a NUL and the plugin) and nothing else, and `streamable-http` servers with literal `headers`; legacy SSE
servers are not started. A `.codex-plugin/plugin.json` beside it only forwards the `local` `env_vars`
of its servers into the stdio servers of the same name (Codex drops a `remote` one); its other fields
and servers, and a `.claude-plugin` or `.cursor-plugin` beside it, are ignored. Otherwise the first of
`.codex-plugin`, `.claude-plugin` and `.cursor-plugin` holds the servers in `config.toml`'s fields (a
`headers` map there, which Codex ignores, stays ordinary): an object under its `mcpServers` holds them,
a path that starts with `./`, is not `./` alone, has no `..` segment or backslash and is not absolute
names their file, and any other string, `null`, an array, a number or a boolean falls back to
`.mcp.json`, as Codex's `resolve_manifest_path` does. A plugin with none of these manifests has no
servers. Each file must be a regular file of at most 1 MiB, opened without blocking and kept inside the
plugin by name and real path, for at most 64 enabled plugins. Where an enabled plugin's definitions
cannot be read, readiness reports partial output protection and `onDiagnostic` reports
`codex_configuration_credentials_untraced`.
Variables named by `env_http_headers`, and the `local` variables an MCP server's `env_vars` forwards,
are protected by default at eight or more characters. Metadata terms anywhere in the header or
variable name exempt fields such as region, project, account, organization, version, content type,
user agent, trace, span and request ID. A name that contains `key`, `token`, `secret`, `auth`, `pass`,
`pwd`, `cred`, `cookie`, `signature`, `jwt`, `bearer` or `dsn`, the header's or its variable's, marks
the value a secret even with a metadata term, at eight or more characters. The same name rule makes
a literal value a secret, at eight or more characters, in an MCP server's `http_headers` and `env`, and
`shell_environment_policy.set` (a
literal `PRIVATE-TOKEN` header or `GITHUB_TOKEN` entry, for example); a literal that is an auth
scheme and its token contributes the token alone. `PWD`, `OLDPWD`, `HOME`, `USER`,
`LOGNAME`, `SHELL`, `PATH`, `TMPDIR`, `LANG` and names ending in `_FILE`, `_PATH`, `_DIR` or `_URI` (a header's
`-File`, `-Path`, `-Dir` or `-Uri`) are configuration, and literals under names with no credential term stay ordinary.
Explicit native credential positions and `extraSecretValues` protect credentials at any length. Blank values and
standalone genuine authentication schemes such as `Negotiate` remain visible, even when explicitly declared.
The guard protects each admitted declared value whole, and so is each private-key block it holds, alone and in every form a tool converting it prints (PKCS#8, and
PKCS#1 or SEC1 where the key type has one), so `openssl pkey` output of a declared key stays hidden. Each converted
form is the text the tool prints, its final LF included, so the form without that LF is a reading with the printed
form's half-length threshold. An encrypted
block is also protected in each of those forms decrypted, with any protected value up to 1,024 characters as its
passphrase, whether the provider learned the key or the passphrase first. The decrypted key is the PKCS#8 export the
worker posts, final LF included, never a second value without it. Those attempts (an scrypt key costs tens of
milliseconds each) start after each learning call returns (an opening's read, a turn's read of the stores and layers,
a probe) and run in a worker thread, at most one at a time, and nothing waits for them: reads, replacement and Codex's
work go on with the values known so far, and a decrypted form is protected from the moment its attempt succeeds. Each
run of attempts has its own bound, `limits.keyDecryptionTimeoutMs` (10 seconds by default). At its expiry
`onDiagnostic` hears `codex_decrypted_key_forms_untraced`, without content, and the values the run did not reach wait
for the next run, which the next read starts; each turn reads again. A value counts as tried on a key only once the
forms that key decrypted to are protected, so a run its bound cuts short keeps every key it opened protected and
leaves the keys still deriving pending. A turn warns `codex_decrypted_key_forms_pending`
once: as it starts while attempts are pending, or, when a run begins while it runs (another session of the instance
learning a passphrase, say), before what it publishes next. The worker runs the attempts alone, with an empty
environment and none of the host's Node options or preloads, and never keeps the process alive. The instance's
`dispose` ends it: a run going stops, no later one starts, and nothing more reaches `onDiagnostic`.

Each reader supplies the exact credential its native consumer uses. That value decides admission and the length used for partial matches.
An admitted credential also protects its whole trimmed reading and its whole reading without one final LF, CRLF or CR.
Trimming removes Unicode whitespace and format characters, including U+FEFF. Blank and public-scheme readings remain
visible. Both alternate readings inherit the original admission and half-length threshold, including the original
scheme-token range. A whole reading can therefore be protected even when it is shorter than the inference floor.
JSON escapes and authored TOML, dotenv, URL and form spellings come from the exact value. The decoded readings
do not create additional encoded matches.
An echo of a whole token file or a file containing only a private-key block includes its final line terminator in the
replacement. A bundle that also contains a certificate protects its private-key block and leaves the certificate visible.

Codex 0.167.2 reports `${VAR}`, `$VAR` and `${VAR:-default}` literally in every configuration value and
passes them literally to a stdio MCP server's environment, from `config.toml` and from a plugin; the
provider reads them the same way. `credentialSources.ts` declares the origin, spelling layers, credential length
and header grammar for each source. A reader supplies the decoded value and available exact file spelling.
`credentialValues.ts` classifies that value, and `credentialSpellings.ts` projects the protected spans into each
spelling, including a TOML escape around a percent-encoded URL component. Each JSON or TOML spelling belongs to its own
field occurrence, including Google subject tokens and plugin definitions. Two credential fields can contribute different spellings of the same value.

`credentialConsumers.ts` assigns a native consumer to every source. The release censuses identify which consumer
receives each route. gcloud is resolved from the launch environment and brings its own Python libraries. The parser
audit records line endings, whitespace, decoding, names, escapes and position units. [Consumer table](src/node/credentialConsumers.ts)
[0.167.2 census](tests/support/releases/0.167.2/ambientSweep.json) ·
[0.172.0 census](tests/support/releases/0.172.0/ambientSweep.json)

| Source | Consumer and value boundary |
| --- | --- |
| Launch environment and named variables | Codex's auth and model provider readers and the library paths in the release censuses. Sites with unverified downstream trimming use the raw value for admission and the partial match threshold. |
| `CODEX_HOME/.env` | Codex arg0 invokes dotenvy 0.15.7. Rust Unicode whitespace bounds an assignment and its comments. Quotes preserve literal characters, quoted values can span lines, and the dotenvy value parser uses ASCII space and tab within unquoted input. U+FEFF is a BOM at the start of the file and literal inside an assignment. [Codex 0.167.2](https://github.com/openai/codex/blob/rust-v0.167.2/codex-rs/arg0/src/lib.rs) · [Codex 0.172.0](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/arg0/src/lib.rs) · [dotenvy 0.15.7](https://docs.rs/crate/dotenvy/0.15.7/source/src/) |
| Configuration and environments TOML | Codex's TOML and Serde readers use exact field names and space or tab in assignment syntax. Decoded strings preserve their contents, including U+FEFF inside quotes. Environments preserve authored basic and literal strings. Basic strings decode escapes and multiline continuations. Literal strings keep backslashes. Both normalize multiline CRLF to LF. smol-toml 1.6.0 validates the entire document and supplies decoded values. It accepts multiline arrays and Unicode comment text and rejects duplicate keys and tables. A strictness layer then rejects what TOML 1.1 and Codex's `toml_parser` reject and smol-toml lets through: control characters other than tab in comments, escapes of non-scalar values, days a Gregorian month lacks, integers beyond signed 64 bits, and whitespace TOML does not define. Two forms go the other way: one leading byte-order mark, which `toml_parser`'s lexer skips and `read_to_string` keeps, is skipped for every TOML source, and a leap second (TOML 1.1 Offset Date-Time and Local Time take RFC 3339's `time-second`, 00 to 60) is accepted, with smol-toml decoding a copy that reads 59 there. A local scanner only recovers authored positions from accepted files. If no position is found, the guard still protects the decoded value. The environment reader also checks record and transport types, and takes a WebSocket URL only where Codex's `validate_websocket_url` does: trimmed, `ws://` or `wss://`, parsed as http 1.4.0's `Uri` (its `URI_CHARS` table, its authority rules for `%`, brackets, colons and `@`, and its path and query bytes, UTF-8 included), with tungstenite's non-empty host after the authority's first `@`. A rejected environments file reports partial protection and contributes no values. [Codex 0.167.2](https://github.com/openai/codex/blob/rust-v0.167.2/codex-rs/exec-server/src/environment_toml.rs) · [Codex 0.172.0](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/exec-server/src/environment_toml.rs) |
| Codex auth, OAuth and gateway stores, and plugin JSON | Serde and the plugin loaders select exact decoded keys and strings. Each classified occurrence retains its source spelling. Downstream consumers with unverified trimming retain both readings. [Codex auth storage](https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/login/src/auth/storage.rs) |
| AWS shared config and credentials | Both releases use aws-config 1.8.12 and aws-runtime 1.5.17. The profile parser trims space and tab beside `=`, keeps literal quotes, and folds ASCII property names. U+212A keeps its own code point. [AWS loader](https://docs.rs/crate/aws-config/1.8.12/source/src/profile/parser.rs) · [AWS parser](https://docs.rs/crate/aws-runtime/1.5.17/source/src/env_config/parse.rs) |
| AWS token files and JSON caches | The web identity reader strictly decodes the whole UTF-8 file. The ECS reader passes file bytes to HeaderValue, which accepts HTAB and rejects CR, LF and other forbidden control bytes. Cache readers select their exact JSON fields. Cache token uses with unverified trimming retain both readings. [Web identity](https://docs.rs/crate/aws-config/1.8.12/source/src/web_identity_token.rs) · [ECS](https://docs.rs/crate/aws-config/1.8.12/source/src/ecs.rs) |
| External-account Google subjects | Python google-auth 2.62.0 from the recorded gcloud core, 2.62.1 and 2.63.1 open the selected filename as written. A missing or falsy format type selects the whole text subject, including outer whitespace. Python strictly decodes UTF-8 and translates CRLF and CR to LF. A JSON member name is used as written, including an empty name or a single space. The guard projects the decoded text back to its authored line endings. [google-auth source](https://pypi.org/project/google-auth/2.63.1/) |
| Google account and executable JSON, private keys | Google-auth uses Python JSON, including duplicate keys with the last value winning and the numeric literals NaN, Infinity and -Infinity. It chooses the account type and its supplier before opening any named subject or cache. Executable caches require executable opt-in, a supported response version, a successful response and a current expiration. JWT and ID-token responses select only the ID token. SAML responses select only the SAML field. A record a constructor refuses teaches nothing, its `client_secret` included: an external account whose universe domain is no string, whose audience is no string, or whose workforce user project sits on a workload audience; an identity pool with both a record `subject_token_supplier` and a credential source, with neither, or with a falsy file and URL; an authorized user missing `refresh_token`, `client_id` or `client_secret`, or whose truthy expiry `datetime.strptime` refuses; an impersonated account whose authorized-user source is refused or whose URL names no target principal. A credential field google-auth sends through `urlencode` or a Basic `"%s:%s"` (a user's `refresh_token` and `client_secret`, an external account's `client_secret`, the selected JSON subject and the cached executable token) is learned as Python's `str()` of a number there: an integer's exact digits, a float's repr. The client mTLS configuration and the GKE bundle go through `_extract_private_key`, which takes exactly one private-key block after a valid chain; the identity pool's certificate supplier validates the chain and hands the key path to `ssl.load_cert_chain`, whose PEM reader loads the first block. [google-auth source](https://pypi.org/project/google-auth/2.63.1/) |
| Named gcloud configurations and installation properties | Python configparser strips by physical line, with U+001C–U+001F in its whitespace set and U+FEFF as data. Sections are case-sensitive. Option names use Unicode lowercase. Indented continuations are joined with newlines and the joined value is only right-stripped, so a value that starts on a continuation line keeps its leading LF, as `_join_multiline_values` leaves it; gcloud then opens such a token path as written. Inline comment text remains part of the value. Valid section names can contain U+2028 or U+2029. Malformed files yield no credentials. The offline differential executes CPython JSON, string operations, `str()`, `datetime.strptime`, `re` and RawConfigParser, and mirrors the supplier dispatch and constructor checks from archived google-auth 2.63.1. On a CPython whose `unicodedata` isn't 13.0.0, the tables' version, it skips only the `repr` cases whose printability depends on that version, and the printability-table check skips, each naming the version. The TOML corpus checks the provider against TOML 1.1 documents, valid and invalid, with the leading byte-order mark and leap second cases smol-toml itself refuses. [CPython configparser](https://github.com/python/cpython/blob/v3.14.0/Lib/configparser.py) |
| gcloud access-token file | The frozen releases delegate this route to gcloud. The exact token-file trimming step of the external consumer is unverified here. The raw file supplies the length used for partial matches. The whole Python-stripped fallback, the trimmed reading and the reading with one final line ending removed each inherit it. |
| URLs, OTLP and workload identity | The URL parser supplies decoded component boundaries and authored encodings. OpenTelemetry 0.31.0 trims each pair, then the name and candidate value. It drops empty header names and uses the original right-hand side when percent decoding fails. Azure's exact downstream trim remains unverified, so the raw file supplies the exact value for the guard's whole readings. [OTLP exporter](https://docs.rs/crate/opentelemetry-otlp/0.31.0/source/src/exporter/mod.rs) |

The six native proxy variables retain the authored and decoded password forms from the readers Codex uses.
The raw HTTP URI reader accepts UTF-8 paths and queries and registered hosts such as `proxy.42`. The URL reader
also accepts paths with spaces, and the managed network proxy reads values after trimming Rust Unicode whitespace.
Rama's managed proxy counts the literal password toward the eight-character floor. The percent-decoding readers
apply the same floor to their decoded value. The provider keeps the literal span through dotenv interpolation.
Other URL credential components use a successful WHATWG parse of the whole URL. The other library proxy variables
also support explicit HTTP spellings without `//` and bare authorities with an implicit `http://` scheme.
The component spans retain their positions through URL whitespace
handling and percent encoding. Catalog query values use form decoding. A `+` becomes a space, malformed percent
escapes stay literal, and valid escapes supply bytes decoded as UTF-8 with replacement for invalid sequences.
The decoded text and its original spellings carry the same scheme-token classification. Proxy and environments query values stay public.
The existing bounded layer reads
recover the spelling of effective MCP headers, environment entries and OAuth secrets, shell policy values, and
model, message-board and enterprise credential fields. The store writer requires branded source evidence, and
the set's sole writer accepts classified values. A literal made only of references (`${NAME}`, `${env.NAME}`, the empty operator forms
`${NAME-}`, `${NAME:-}`, `${NAME=}`, `${NAME:=}`, `${NAME?}`, `${NAME:?}`, `${NAME+}` and `${NAME:+}`, nested ones,
and a brace-less `$NAME` only where `NAME` is an upper-case variable name, so `$ecret…` is text) holds no secret and
is never learned, nor is a scheme's token made only of them (`Bearer ${TOKEN}`). A value mixing literal text with a
reference (`DB_PASSWORD = "hunter2 $SECRET"`) is a literal judged whole under its entry's rules, and every literal a
reference holds (a non-empty default after `-`, `:-`, `=` or `:=`, the innermost of nested defaults, an alternate
after `+` or `:+`, a message after `?` or `:?`) is a literal judged like one and protected alone too, so
`API_TOKEN=${API_TOKEN:-<secret>}` protects the value and its default wherever the entry is, while
`LOG_LEVEL=${LOG_LEVEL:-info}` stays ordinary. The typecheck and credential learning census require the source key and written evidence at the readers and
reject direct registration of a spelling. The census also drives assistant messages through the public provider
to check that every selected spelling reaches redaction. The public credential source matrix compares the table with an independent
source inventory and checks normal assistant output at both sides of the partial match threshold. A literal header can also supply a
token under the name-specific scheme rules above. In an MCP server's headers `X-Team: platform` and `X-Note: Token budget` stay ordinary, as does
the `[redacted]` Codex 0.167.2's `config/read` shows for exporter header values. A literal `[redacted]` in a managed
header or a recovered local value remains eligible for masking. Some configured
values only Codex sees: a model provider's `auth` command, `credential_file` (whose path Codex passes to
`gcloud`, which prints the access token Codex sends), `gateway_oauth` token (since 0.172.0 also one its
`credential_export` command prints) and Bedrock credentials Codex obtains at run time or from a
command, an MCP server's `http_headers_helper` and its `remote` `env_vars` (in `config.toml` or a
plugin), OTel's `headers_helper` (since 0.172.0), a `secret_file`, or a SigV4 or body-substitution secret's `file` source, in a permission profile, an exporter
header from a layer the provider cannot read, and the stores below that only
Codex can read. When any is configured, every process's opening read, a session's included, makes
`onDiagnostic` report `codex_configuration_credentials_untraced`, and readiness reports partial output
protection with that reason; declare such values through `extraSecretValues`.

Beyond its configuration and plugins, a launched Codex reads stores of its own. The provider learns every
credential field of every entry each store holds, whichever entry a route would select, field by field as
the store's own library names them, at eight or more characters. A credential written to the user's
store is a secret wherever it appears, and the short placeholders of local emulators stay ordinary text. Each JSON
store's fields are classified from its writer (`src/node/storeSchemas.ts`: Codex's `auth.json`, `.credentials.json`
and `secrets/gateway_oauth.json`, Google's credential files by `type`, and the AWS CLI's SSO cache, its tokens and
client registrations, and its login cache). A field the classification does not list, and an object under a
configuration field, fails closed: every string it holds, at any depth, is a secret at eight or more characters until
it is classified. A Google file of a type no writer produces fails closed but for its `type`.
Each credential is also learned as its store writes it, which is what a tool printing the store shows. That
includes the escaped form a JSON or TOML string gives it (a service account's `private_key` holds `\n`), every
credential learned included. For each JSON store the provider reads, and `environments.toml`, it also learns the
exact spelling the file holds, including Go's `\u0026`, Python's `\u00e9` or a `\/`. Written spellings follow
the decoded value's classification. AWS cache fields keep their original JSON escapes. URLs use the exact password or query substring from the written
URL, including punctuation a URL serializer would escape. A default containing a scheme and token keeps its own
token range, projected through the default's TOML or JSON interval. A token or secret default stays protected on
its own in each spelling, and a public scheme such as `Negotiate` stays visible in each spelling. The
Google files are read in the snake_case spellings gcloud and Python google-auth accept (checked against gcloud's
`core` 2026.11.21 and google-auth 2.62.0 and 2.63.1). Node google-auth-library's camelCase fallbacks aren't on
Codex's path.

- `CODEX_HOME/.env`, which Codex loads into its own environment as it starts, over the one it was given (dotenvy
  0.15.7: `export`, quotes, escapes, comments and `$NAME` and `${NAME}` substitution, a line it cannot parse
  skipped, a line that is not UTF-8 skipped with the entry it was part of, and every `CODEX_*` name, in any case,
  refused): each entry is learned by the variable rules above, and the configuration and plugin sites that name
  one are learned again with its value. When a credential is assembled from dotenv substitutions, the values
  supplied to its credential fields are also learned as raw credentials, with the exact dotenv escapes they came from.
  For proxy URLs and header lists this covers the userinfo password and the credential portion of an OTLP or
  `env_http_headers` entry. Substitutions confined to a proxy user name, host, public scheme word or ordinary header
  stay visible. Single quotes preserve a literal reference as part of the value. Double quotes expand it and
  protect the resulting credential and its contributing values under the same rules.
- `CODEX_HOME/environments.toml`, the exec-server environments Codex reads as it starts and again as it lists
  connectors: each `[[environments]]`
  entry's `auth_bearer_token`, a documented credential, at any length, its `env` under the literal rule and its
  `url`'s userinfo password. Quoted fields can span lines. Other declarations outside the supported grammar,
  such as multiline arrays, leave the file partially unread.
#### Codex stores

- `CODEX_HOME/auth.json` under the default `cli_auth_credentials_store = "file"`, as Codex's `AuthDotJson`:
  `OPENAI_API_KEY`; `tokens` `id_token`, `access_token` and `refresh_token`; `agent_identity`, either the
  JWT Codex's access-token login writes (learned whole, with the `agent_private_key` claim Codex decodes
  from it) or a record's `agent_private_key`; `personal_access_token`, the string Codex writes; `bedrock_api_key.api_key`;
  and `bedrock_access_keys` `secret_access_key` and `session_token`. Each store here is learned by its credential
  fields alone: its configuration (`auth_mode`, `last_refresh`, account ids, server names and URLs, client ids,
  scopes, regions, expiries) stays visible, and the tests classify every field the stores' writers produce.
- `CODEX_HOME/.credentials.json` under `mcp_oauth_credentials_store = "file"`: each flat
  `FallbackTokenEntry`'s `access_token` and `refresh_token`.
- `CODEX_HOME/secrets/gateway_oauth.json`, the model-provider gateway OAuth tokens Codex stores under the file
  store: every `access_token` and `refresh_token`.

#### Third-party stores and token files

- The AWS chain's files, `~/.aws/credentials` and `~/.aws/config` (which `AWS_SHARED_CREDENTIALS_FILE` and
  `AWS_CONFIG_FILE` move): every section's `aws_secret_access_key` and `aws_session_token`, so every hop of a
  role chain is covered, and the text of each token file a section's `web_identity_token_file`,
  `AWS_WEB_IDENTITY_TOKEN_FILE` or `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` names. Also aws-config's token
  caches, the first 64 files by name of each: `~/.aws/sso/cache` (`accessToken`, `refreshToken`, `clientSecret`)
  and `AWS_LOGIN_CACHE_DIRECTORY` or `~/.aws/login/cache` (`accessToken`'s `secretAccessKey` and `sessionToken`,
  `refreshToken`, `idToken`, `dpopKey`). As aws-runtime does, a file the provider cannot read counts as empty and
  every other file and entry is still read; the chain is then reported unread.
- Each Google Cloud file Codex may hand to the `gcloud auth application-default print-access-token` it runs:
  a provider's `credential_file`, `GOOGLE_APPLICATION_CREDENTIALS`, the Application Default Credentials file in
  `CLOUDSDK_CONFIG` or `~/.config/gcloud`, and a credential file override, as Google's library reads them: a
  key's `private_key`, a user's `client_secret`, `refresh_token` and `rapt_token`, an external account user's stored `token`,
  and an external account's subject token file. A text subject includes its outer characters. In JSON format the
  guard protects the selected subject field and leaves the surrounding fields and structure visible. It also
  protects the URL supplier's header credentials, the executable supplier's selected cached token and the mTLS
  private key named by the certificate config, including its PKCS#8 and PKCS#1 or SEC1 forms. Certificates and
  public keys stay visible. The certificate config supplies both paths. The reader validates the public certificate chain before learning the private key. For the client mTLS configuration and the GKE bundle it takes the key file's single private-key block and learns nothing from a file with several; for an identity pool's certificate supplier, whose key path reaches the TLS stack, it takes the first block. The environment
  can select the default config. Gcloud's default is the fallback when that config has no workload entry, and
  the GKE workload bundle is the fallback when the selected default config is missing. The impersonated account's
  supported authorized-user, service-account and external-account authorized-user source records contribute their
  own stored credential fields. From each of
  gcloud's named configurations, the first 64 by name, and, when a provider runs gcloud, the `properties` file of
  the installation `PATH` finds: `[proxy] password`, and the files `[auth] credential_file_override` and
  `access_token_file` name, which `CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE` and `CLOUDSDK_AUTH_ACCESS_TOKEN_FILE`
  also name. The token `gcloud` mints stays untraced.
- Each OTLP exporter's `tls.client-private-key` (`exporter`, `trace_exporter` and `metrics_exporter`, `otlp-http` and
  `otlp-grpc`), the PEM key Codex reads into its TLS identity as it starts: each private-key block and its derived
  forms, as above; its `ca-certificate`, `client-certificate` and any certificate in the key file are public.
- The OpenAI workload identity token file `OPENAI_IDENTITY_TOKEN_FILE` names, and the federated token file
  `AZURE_FEDERATED_TOKEN_FILE` names.
- Every remote plugin cached in `CODEX_HOME/plugins/cache/` under `openai-curated-remote`,
  `created-by-me-remote`, `workspace-directory` and the three `workspace-shared-with-me` marketplaces, under
  the plugin site rules, whatever the login.

#### Derived spellings

- For a configured MCP or enterprise OAuth client pair, the provider learns the RFC 6749 Basic credential token.
  Each part is form-encoded before joining with a colon and encoding as padded Base64. The client secret's form
  spelling is also protected. An absent client ID contributes no derived spelling.
- Native form spellings apply to refresh tokens in `auth.json`, the MCP token file and the file-mode gateway store.
  This includes the account refresh token used as an enterprise exchange subject. Google uses its Python form
  encoding for authorized-user refresh tokens, client secrets and RAPT tokens, and for external-account
  authorized-user refresh tokens. Google also sends configured external-account client pairs as Basic credentials.
- For `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and their lowercase forms, the provider learns the Basic credentials
  each HTTP proxy consumer can send. Hyper-util splits at the first `@` and percent-decodes userinfo with UTF-8
  replacement, both on the raw value and after reqwest serializes it. Rama splits at the first `@` and retains the
  pair as written. Tungstenite splits at the final `@` and sends Basic only for valid UTF-8 percent escapes. Each
  consumer splits its pair at the first colon and Base64-encodes it with that colon. SOCKS credentials use a separate
  authentication format, so their would-be Basic spelling stays visible.

A relative store path resolves in the working directory Codex runs in, as aws-config, google-auth and gcloud open
it. Each of these is read again before each turn, as Codex writes refreshed tokens, re-reads its identity token at
each exchange, and caches remote plugins while it runs; a read that fails, or leaves a file unread, keeps what was
known and learns what it did read, the turn warns `codex_credential_stores_not_reread`, and `onDiagnostic` reports
the same code.

Codex 0.167.2 reads no Azure identity chain, netrc file or git credential helper, and reports a thread's git
origin without its userinfo; the census records the evidence.

Each recorded release's `tests/support/releases/<version>/ambientSweep.json` (darwin-arm64) and
`ambientSweep.linux-x64.json` record, for each build (the x86-64 compiler keeps some names only in pieces), every environment variable name and file or directory path the
binary holds, found mechanically by `tests/support/binarySweep.ts` (Rust's literals run together, so a
name is split into ones the binary also holds alone, and both readings of an ambiguous end are kept), every name
the release's tagged sources read (each `env::var`, `var_os`, `vars` and `vars_os` call, and each name the `aws-*` crates
read through their `Env`, in the workspace and every crate its `Cargo.lock` pins, outside tests and build scripts, a
computed name resolved from its crate's constants and lists, and a name whose literal the binary lacks counted as code
not compiled in), and what the `gcloud` Codex runs reads. Each is a credential store, a credential variable, ordinary or not applicable, with its
evidence, by the rules in `tests/support/ambientSweepRules.ts`; each credential names what protects it (Codex's own
variables at any length, a library's at the floor, the proxy and OTLP parsers, or a census site), and its tests
check each against the provider. A name that extends a classified one at an underscore, and a file named for a
credential wherever it lies, count as credential-shaped until a rule covers them. With `AGEN_AI_CODEX_SCHEMA=1` the
tests extract and classify the installed binary again, classify its own release's recorded source names against it, and
require that release's record for its target unchanged, a credential-shaped name no rule covers failing, and rerun the
git-origin probe; an installed release with no record fails as drift, while the provider runs it all the same; `node --import ./tests/support/homeGuard.mjs --import tsx
tests/support/ambientSweepGenerate.ts` rewrites the record (`--binary`, `--version` and `--target` read another
target's build, which it never runs).

Each recorded release's `tests/support/releases/<version>/ambientTrace.json` records every file and program that
release touches at run time, under `strace -f` on Linux with every connect and send failed, in throwaway homes with
both stores pinned to `file` and every proxy blackholed. 0.167.2 checks out its curated plugins in
`$CODEX_HOME/.tmp/git-<random>` where 0.172.0 uses `$CODEX_HOME/.tmp/.staging`, and only 0.172.0 ships the
`create-statusline` system skill. The scenarios are:

- startup, `config/read`, and a thread start with a stdio and an HTTP MCP server;
- a Bedrock turn over a profile whose `credential_process` the AWS chain runs through `sh`;
- a Vertex turn on the built-in `gcp` provider, whose token Codex asks a stand-in `gcloud` for;
- a turn with `CODEX_HOME/.env`, an agent role file, a declared role's `config_file`, and a cached plugin and its
  MCP server;
- an OTLP exporter's TLS client certificate and key.

The parsers read a confined launch's trace as `strace` writes it inside the launch's PID namespace: padded process
IDs, Codex run as the launch's own `PATH` link to the binary (`tests/support/installedCodexTrace.ts`'s
`codexTracePrograms`), and calls another thread interrupted. A scenario fails when the program it exists for never
ran, and a trace from which the parsers read no file or no program of Codex fails too. Each path is normalized and classified by
`tests/support/ambientTraceRules.ts`, and each credential store names its census site or `config/read`. Its tests check each record against the rules and, with
`AGEN_AI_CODEX_SCHEMA=1` on Linux with `strace`, trace the installed Codex again and fail on any file or program its
own release's record lacks (an unrecorded release is compared with the newest record); they also check that Codex
starts no MCP server of a plugin package it works in or under. `tests/support/ambientTraceGenerate.ts` rewrites the
installed release's record.

`tests/support/nativeSubstitutionCensus.json` records every such site of the recorded releases,
configuration, plugin and store sites alike, with its syntax, what it blanks and the provider's
handling; a site only some releases have names them (0.172.0's `gateway_oauth.credential_export` and OTel's
`headers_helper`), and each release's struct counts and field runs are in `tests/support/releases/<version>/census.json`. Its tests check each site, a plugin site through a throwaway plugin cache and a store site
through a throwaway home, and, with
`AGEN_AI_CODEX_SCHEMA=1`, compare the installed Codex against its own release's record: the field names of its credential
stores (`AuthDotJson`, `TokenData`, `AgentIdentityAuthRecord`, `AgentIdentityJwtClaims`, `StoredToken`, the
Bedrock auth structs, `StoredOAuthTokens` and `FallbackTokenEntry`) and the names aws-config reads, its configuration structs and the
structs holding plugin MCP definitions (`PluginMcpServersFile`, `AgentPluginMcpFile`,
`PluginManifest`, `RawAgentPluginManifest`, the `AgentPluginMcpServer` variants and the other plugin,
project and remote MCP server structs), its own `config/read`, and, for each plugin site, the servers
its `plugin/read` names once its own `plugin/install` has installed the plugin, against what the
provider reads from the cache it wrote. The same lane runs the installed Codex offline over plugin
layouts (two manifests, every `mcpServers` form, `null`, an unparsable root manifest, several versions,
`local`, a dot-led and a mixed set of names, expansion and a non-empty default) and requires the servers
it starts and the values it sends them to match what the provider reads and learns, every other cached
version learned too. It also checks that a running or resumed thread keeps its approval policy and sandbox
when `config.toml` changes, that Codex reads its login from `auth.json` under the file store, takes
`CODEX_ACCESS_TOKEN` ahead of it and an unparsable login as none, and loads no plugin when
`features.plugins` is off. Every
installed-Codex run has a throwaway home, both credential stores pinned to `file` and every proxy
blackholed; the launch helpers refuse a home without the pinned stores, and a test enforces both. The helpers also
launch it loopback-only (`tests/support/installedCodex.ts`), its unix sockets allowed as an allowlist, never a list
of places to mask: each launch gets a fresh temporary directory in its throwaway home, only it uses, as its `TMPDIR`.
On macOS a Seatbelt profile refuses every network operation but the unix sockets in that directory and, on this
machine's loopback, the ports of the test's own listeners: no other process's listener, no socket another process
made (in the shared per-user `TMPDIR`, a browser's, an editor's, Docker's or a proxy's, any of which could relay), and
not the system resolver's, so no name is looked up. On Linux bubblewrap shows each
launch an allowlist, never the host's root with parts masked (`tests/support/linuxLaunchView.ts`). Read-only it sees
exactly these system trees: `/usr`, `/etc`, and `/bin`, `/sbin`, `/lib`, `/lib32`, `/lib64` and `/libx32` where they
exist, as the directories or, on a merged-`/usr` system, the links into `/usr` they are; and the installs of the
command, of Codex and of Node. It gets a fresh `/dev` (an empty `shm`), `/proc` and `/tmp`, and writable, its own home,
Codex's home, working directory, temporary directory and the files it writes. Nothing else of the host is there: not
`/run`, `/var` (so not `/var/run`), the host's `/tmp` or its `/dev/shm`, a shared temporary directory, or any `PATH`
entry. A binary's install is the npm package whose manifest's `bin` names it, or the Codex release directory whose own
`codex-package.json` names it as its `entrypoint` (beside its `codex-path` and resources, as a platform package ships
it), else its own file, never a computed ancestor or a project that merely holds it; no bind is `/`, the real home or
a directory above either. The launch's
`PATH` is its own directories, links in its fresh `/tmp` to what it runs by name (the command, Codex and Node, each in
its install), and the system's command directories, never the `PATH` it inherits; a `PATH` entry under a home (Ubuntu's
`~/.local/bin`), the home the run began with included (the home guard records it before it rewrites `HOME`), is not even
searched, and bubblewrap itself is looked for in the system's command directories alone. A launch refuses to run when an install it would see read-only holds a socket it
did not make (a read-only bind does not stop `connect()`); the system trees are not walked, and none holds one in the
documented environments. A bind is a live view, so a socket another process makes in a bound install after the check is
reachable: a residual only a private copy of the install would close. Every launch, the opt-in lane's included, runs in
network and process namespaces of its own, whose loopback bubblewrap brings up and which end with it, so it reaches no
port and no abstract unix socket (those belong to a network namespace, not a directory) of the tests or of any other
process. A listener a test runs for Codex (`installedCodexListener`: a local Responses endpoint, a plugin's MCP server)
belongs to one throwaway home. On Linux each launch from that home gets it as a unix socket the test makes in the
launch's own directory, which `tests/support/launchRelay.mjs`, run first in the launch's namespace, serves on
`127.0.0.1:<port>` there before it runs the launch's command; on macOS it is a port of this machine's loopback, the only
kind the launch's profile admits. Only that direction is relayed: a test cannot reach a listener Codex or its children
open (a login or MCP OAuth callback), on Linux because it lies in the launch's namespace, so no opt-in does, and one
that would is unsupported. On macOS the profile admits outbound only the ports of the test's own listeners, so an
opt-in fits it only when every loopback connection Codex and its children make goes to one of those: every current one
does (their MCP servers are stdio or the test's listener, and their model and proxy addresses are closed ports, refused
either way); one where Codex connects to a port its own child opens is refused there and runs on Linux alone. A stop
reaches Codex as the provider sends it: a Linux launch leads a process group of its own, which a test's `kill` signals
whole; bubblewrap, behind `trap "" TERM INT HUP`, ignores what a stop sends but SIGKILL, so it neither dies first nor
passes anything on; the relay, first in every Linux launch, gives Codex the default handling of those signals back,
keeps it in the launch's group, stays out of its standard streams and ends with it, so the launch's exit is Codex's, and nothing
of a launch outlives it (`installedCodexSignals.test.ts`). The lane is the opt-in suite run on a Linux with bubblewrap and strace, its tests
unconfined beside their homes and every launch confined as above (no namespace nests in bubblewrap's on the documented
host, so the tests run in none): `ambientSweep`, `ambientTrace`, `credentialCensus`, `credentialCutRoutes`,
`installedCodexDrift`, `nativeSurfaceInventory`, `nativeSurfaceSources`, `installedCodexLoopback` and
`installedCodexDisposal` and `installedCodexSockets` (each `tests/<name>.test.ts`). Every installed-binary launch, a traced one included, goes
through these helpers. Anywhere else, or on a Linux without bubblewrap, no installed binary runs.
`installedCodexLoopback.test.ts` proves it through the same launch helpers, against the same probe run unconfined: a
launch reaches the listener the test gave it, end to end, and neither a loopback port the test listens on beside it nor,
on Linux, an abstract socket the test made, with targets that cannot leave the machine even unconfined.
`installedCodexSockets.test.ts` proves that a launch reaches the socket it makes in its own directory and none another
process made beside it, wherever the tests' `TMPDIR` is, in `/tmp`, in `/var/tmp`, in `/dev/shm` on Linux or in the
user's `TMPDIR` on macOS. With no namespace of their own, the tests sit in the host's: every test process's network
guard (`tests/support/networkGuard.mjs`) refuses every unix socket outside the tests' temporary root, where every
throwaway home and launch directory lies (a host daemon's, Docker's or a proxy's), by `path`, `socketPath` or a string
alike, and an abstract address. It compares real paths, every link followed as the connect is made, so a link in the
root to another process's socket is refused too. A traced launch's every `connect`, `sendto` and `sendmsg` target is classified by its
address family (`tests/support/traceConnects.ts`): `AF_UNIX` a socket under the launch's own roots, another socket, or
an abstract address; `AF_INET` and `AF_INET6` loopback or off the machine; `AF_NETLINK` the kernel's; `AF_UNSPEC` a
disconnect; none, a send on a connected socket. Another socket, an abstract address, an address off the machine or a
family or shape no rule reads fails the trace. What remains: a socket another process makes in a bound install after
the check, and, in the tests' own processes, any loopback port of the host, which the guard admits as loopback. This is test hermeticity only: the provider launches Codex as shipped. The guard reads `network.mitm.actions` environment references in permission profiles visible in
`config/read`. It takes `inject_request_headers[].secret_env_var`, `aws_sigv4.{secret_access_key,session_token}.env_var` and
`body_secret_substitution.replacements[].secret.env_var`. It reads each provider's `env` list under
`features.network_proxy.credentials` at the top level or in a settings profile. AWS access key IDs,
regions, gateway IDs, project names and base URLs stay visible as configuration metadata.
The proxy settings explicitly name credential values, so any nonempty value they name is protected.
Declare secrets from managed requirements profiles through `extraSecretValues`. Codex 0.167.2 can select a profile in `config/read`'s `default_permissions`
or name it through `configRequirements/read`. If the profile definition is missing from
`config/read`, readiness reports partial output protection and `onDiagnostic` reports
`codex_managed_permission_profile_credentials_undiscoverable`. Replacement runs before the display
policy or any other callback sees a value and before a field's bounds apply. The guard matches raw
text in two views, each native string and each public field or stream. Summaries, titles, labels
and other complete text values use the same end-of-value rule as streamed text. The guard
settles a complete value before trimming or fitting it to a display limit. The fit keeps each
replacement whole using the spans recorded at settlement. Literal placeholder spelling is ordinary
text. Application-owned session and turn IDs retain the values the caller supplied. One public stream
belongs to an item, a stream kind, and its owning thread. A whole match in either view is replaced.
A prefix that diverges in its view stays literal. At the end of either view, a pending prefix is
replaced if it reaches half the protected value. A protected value made of a genuine scheme and a token counts
only the token at a cut, including inherited keys, stored credentials, and URL passwords. Header rules can also
identify a scheme such as `Bot` in `Authorization: Bot S0-1234`. The source rule still decides whether the token
is protected on its own. The classifier locates the token in the decoded value and projects those positions into
each admitted spelling. Scheme recognition uses Unicode White_Space, including U+0085 (NEL). The source
consumer determines whether outer NEL is literal data. U+FEFF inside a decoded credential remains literal.
When a consumer retains a final LF, CRLF or CR, the credential with that terminator and the spelling without
that one terminator each contribute their own partial matches. The measured spans survive TOML, JSON, dotenv and
percent encodings. If independent credentials share a spelling, each retains its own measured spans. For example, an opaque key expressed with percent escapes still uses its whole
length even when those bytes also spell a proxy password whose decoded value has a scheme and token.
A value that merely ends with another value still uses half of itself. At the start of a native value, a run that starts inside a protected value is replaced once it holds at least half of the value, and of a scheme
value half its token. Only positions inside the token count, including when the run crosses the space after the
scheme. An opaque value with an unrecognized first word uses its whole length.
This applies wherever the run stops: at the value's end (a suffix), at its view's end, or where other text in
the same piece follows it (28 of a 32-character key's characters are replaced, cut there or followed by `next line`). Every piece published apart from its guarded stream is a native value of its own: a divergent final copy (in
the item's `finalContent`), a divergent patch, a piece that arrives after its item ended, a second process's stderr.
A final copy that extends what streamed is no separate piece: only its suffix is published, as the stream's own
continuation, judged with the run it continues. A value read from Codex's environment has its scheme decided on its
trimmed text, as does a header list's value (`" Bearer <token>"` under `X-…-Mode`); any other literal is read as written. Text waits for both views and leaves in arrival order. The placeholder changes what leaves
the queue and matching continues against the original text. A native string also ends before any
separator or label the provider adds, including in composed plans and approval previews. A process's
stderr uses the same rule over its byte stream. Every Codex process the instance starts (readiness,
catalog, account and configuration probes, quota, environment, login and sign-out processes, and every
session process, opened, resumed or forked) sends one `config/read` right after `initialize` and waits
for it before its real work (`thread/start`, `thread/resume`, `thread/fork`, `account/read` and the
rest). The start deadline (`limits.processStartTimeoutMs`, measured from spawn) covers only the
handshake: `initialize`, or with an API key Codex's confirmation of the key. The read's wait has one
timer, started when the read is sent, for the request timeout (`limits.requestTimeoutMs`, else
`processStartTimeoutMs`), however much of the start time the handshake used; it never fails the
process. The same wait covers the reads that follow the answer, of the plugins and stores its
configuration names; the timer, an abort and the close settle the opening at once, a configuration
Codex already gave is kept, and what those reads did not cover counts as unseen, with partial
protection. A `limits.requestTimeoutMs` that is not a positive safe integer fails each process as it
starts, as an invalid `processStartTimeoutMs` does. If Codex refuses the read, answers it with `Not
initialized`, fails or has not answered by then, the process goes on with the credentials known, and its
real work runs under the same request timeout, for a session opened, resumed or forked and for every
readiness, catalog, account and configuration probe alike. Each opening also sends `configRequirements/read`
under the same hold. Before spawning, the provider prepares the readable system requirements file, which
also protects local policy values when startup fails.
`onDiagnostic` then receives `codex_app_server_configuration_unread` without content, and the
session's first turn carries the same code as a `runtime.warning`. Readiness reports partial output
protection with that reason. A handshake that fails sends no read and goes on the same way. A Codex
that does not offer `config/read` names nothing there, so it goes on without a warning. Abort,
interrupt, steer and request answers that arrive during the wait take effect at once. Close, dispose
and abort end the wait and its timer, and an abort that comes before the read is written sends no
read. No native work starts once teardown has begun. Nothing
else waits on the opening read: a probe uses what it read, and a settings read, such as Codex's own
value for a restore, is an ordinary request with the session's request timeout.

From spawn until the opening reads settle, stderr and process diagnostics wait, then leave through the
credential guard in arrival order. The start deadline covers the handshake, and the opening's timer
covers the reads. If Codex exits with a policy request pending, an answer already sent can still
protect that output before the hold releases. One
byte budget covers the whole hold. It publishes at most 1 MiB of stderr; bytes past that are dropped
and counted, never published, and the hold goes on. `onDiagnostic` receives
`codex_app_server_held_stderr_truncated` once, with `droppedBytes`. The guard keeps 64 KiB of the
dropped bytes on each side as unpublished context, so a credential of up to 64 KiB across either edge
of them is replaced whole. Dropped bytes are never part of what is matched as published, so pieces
they join are read as joined and replaced. Closing cancels the opening wait and releases the held
output with the credentials already learned. If its read never settled while output waited,
`onDiagnostic` receives `codex_app_server_configuration_unread_at_exit` without content. Nothing of
the process's output reaches the application after a close returns; only a sent call's settlement
(below) is reported when Codex's exit settles it.

An error Codex answers while the opening read runs waits for it, then leaves through the guard with
what the read taught, and with the warning if the read did not succeed. The caller's abort, and the
client's close, end that wait at once.

Every call to Codex goes through one primitive, the client's `request`; a census
(`tests/sendCensus.test.ts`, by symbol over `src`) proves nothing else writes to Codex but the
handshake's `initialized` notification and the replies to Codex's own requests. A caller's abort, or
its timeout, ends its own wait at once. A call not yet written is withdrawn; one written is never
withdrawn (Codex has no request cancel), nor one whose write failed, which is no evidence Codex did not
receive it. Each stays in the client's ledger until Codex's answer or the process's observed exit settles
it, a sign-out's `account/logout` included; a lost output stream settles nothing. The client's close reads
every accepted frame before it ends the connection, including notifications after the last RPC reply.
If the process outlives bounded close, notifications already received remain available to reconciliation.
For a joined interrupt, sign-out or login cancel, the ledger checks how many callers
are still waiting when the RPC settles. An internal RPC deadline can expire while callers still await
login reconciliation or process shutdown. A reply or observed exit during that wait belongs to the
operation. A logout acknowledgement during bounded close gives waiting callers `completed`, and
a native refusal gives them `failed`. If close returns while the logout is still unconfirmed, waiting
callers receive `accepted`. The moment the last caller leaves decides who observes the outcome. A call is a close's
or disposal's own when, at that moment, the runtime's close ended the caller's wait (with the session's close reason),
or a close or disposal had already joined that same call as its own cleanup: a close's interrupt joining a public
interrupt in flight, or a disposal joining a sign-out, or a login's start or cancel, it ends. Its callers then decide
it, with nothing reported while one waits and one report if they all leave. A disposal's join waits for the disposal's
callers, not its own work: once they have all returned, a deadline included, a call it took reports when it settles.
A close never makes a call its own by watching the session alone. A caller that left before any of that (its abort, its reader's `return()`, its deadline,
or with its receipt) keeps its report whatever follows: a close whose caller stays or leaves, the runtime's automatic
close, or disposal. A caller whose call joins a write only after it left, an interrupt asked before Codex named the
turn, is judged at the moment it left. Separate public writes never share callers: a login's start and its cancel each
have their own. Close's own writes, its restore, belong to every close call's callers, a later close's included, and
to the instance's disposal, which waits on that close: nothing is reported while any of them waits, and one report
follows only once all have left, a deadline return counting as having left, whatever order they left in. Once every application caller has left, one diagnostic reports the native outcome of a call that had one.
That includes callers who leave after the RPC settled and before the operation hands over its receipt: a sign-out's
bounded close, or a login cancel's grace, close and account read.
A written call whose caller stopped waiting (its abort, its timeout, or a control's
provisional return) holds no request capacity. When it settles with no caller waiting, and no close or disposal still
observing a call that was its own, `onDiagnostic` hears, once,
`codex_call_answered_after_wait`, `codex_call_refused_after_wait` or `codex_call_unanswered_at_exit`, with
the call's native method as `operation`, even when the exit that settles it comes during or after the
client's close. Only callers still waiting count against the 64-call cap, so a call past it is refused
before it is written and no late outcome is lost to it. Request ids only grow, so any other reply
to an id the client issued, however many came before it, is a late reply and is dropped. Every
application callback the provider calls (`onDiagnostic`, a `stderr` function, the clock, the display
policy, and the runtime's binding and execution observers) is observed: a rejected promise it returns,
or its throw, never reaches Codex's lifecycle or goes unhandled. Closing the session from a
compaction output callback ends the application operation with `AbortError`. The close owns the
native cleanup. The caller's abort and the seal are checked again immediately before each
request is written, after everything that ran since it began: once closing has begun, no request is
sent, except the step that runs before the seal, which sends only its own requests: a session's close
interrupts a running turn there, then restores the settings. The
instance owns every probe from its
spawn, so `dispose` closes, or retries closing, a probe that outlived its termination.

Codex reports a native channel's text
through its deltas and through the item's copies of the whole text so far: at the start, while it runs
(an `item/completed` with a status the provider does not know leaves an item that has a status, such as a command, open; an agent message, a plan and reasoning have none, so their `item/completed` is their outcome), and at its outcome
(an agent message's or plan's `text`, a reasoning item's numbered `summary` and `content` parts, a
command's `aggregatedOutput`). Each native channel has one position, which every source advances.
Every source uses its own native channel’s hold, so text is published once and in order, and a
credential split between a delta and a copy is replaced whole. Codex's deltas follow the text it
started an item with. A copy that extends the text publishes only its suffix through the channel's
hold. Evidence that mirrors a stream uses the published text. Reasoning evidence retains native
part boundaries when they preserve publication order. If pieces of different parts interleave,
the evidence uses the assembled public text. An independent native progress message is settled
as one value, and its evidence repeats the bounded published message. A divergent terminal copy is
guarded in its own public field. It can prove a pending match complete by restating the original
view through that run at the same position and then continuing the protected value. The original
delta stream settles its own pending prefixes independently. The separate copy appears only on
`item.completed.payload.finalContent`. Its entries are ordered by stream kind, native part number
when present, and zero-based chunk index. Codex retains up to 1 MiB of UTF-8 final text per item,
with at most 1,024 chunks of up to 4,000 UTF-16 code units. The guard settles the retained raw
text at the byte or chunk cut before the provider appends the ellipsis. Truncation also emits
`codex_item_final_content_truncated`. Display the final field as the
item's final value and keep the deltas as live history. A completed plan may revise its draft, and a
command's `aggregatedOutput` can retain a stdout tail
and order stdout ahead of stderr. A later snapshot of a reasoning part continues from that part's native position.
The provider publishes live patch changes and their diffs as Codex reports them. An extending diff contributes
only its suffix. A revised diff ends the previous native value while the public stream continues.
A child stream can carry held text across parent turns even before its attribution arrives.
When Codex retries a response, the failed attempt's sampled values settle at the retry boundary.
A regenerated plan can reuse the same item ID while starting a new native value. Its earlier
deltas remain part of the public stream's history.
When Codex exits or the session closes with a reader still active, teardown resolves held text from all open
streams before settling their items. Cached request, item and catalog text is checked against the
credentials known when it is published. Returning a published collaboration observation again
preserves it verbatim. When a newly learned credential affects a published field, the provider
reports the node and field once per newly learned value through `onDiagnostic`. A later native update carries the same
structured identity and guarded provider references in a `runtime.warning`.
Machine identifiers and digests pass verbatim. The app-server schema identifies those fields in
native evidence, including nested arrays and map values. Evidence omits undeclared fields in typed
objects at every depth and reports each path through `onDiagnostic`. Opaque JSON goes through the
text guard. For model-authored question keys, the guard protects every published copy and the live
request maps its local field ID back to Codex's exact answer key.
In MCP schema evidence, `const`, `enum` members, property names, `type`, `format` and `required`
entries pass verbatim. A `default` does too when it matches a choice offered for that field, or when
every entry in an array default matches an offered choice. Free-text defaults, patterns, references,
examples and other schema content go through the credential guard. The display policy applies only
to human-readable schema wording in `title`, `description` and `enumNames`.
Session bindings and history anchors work across provider instances, and catalog option IDs go
back to Codex as listed. History anchors remain available when they equal a protected value.
This also covers generated resources' producer IDs and SHA-256 digests.
If an optional reference equals a protected value,
the provider omits it with `codex_credential_optional_reference_omitted`. Optional MCP media types
follow the same whole-value rule and report `codex_credential_media_type_omitted`. Replacement is a single
pass that takes the longest credential first and never reads replaced text again, so a placeholder
cannot form a credential with the text beside it; a credential learned later is replaced even where
it runs into a placeholder, since Codex could have written it there. The credentials Codex's configuration names are
learned from its `config/read`, so before the instance starts a Codex process for a session, a login, a
quota read or an environment read, Codex's configuration for that process's home and working directory
(project layers included) has been read once, in a short probe of its own when nothing has read it yet;
a failed read is reported to `onDiagnostic` and tried again before the next process, and a Codex without
`config/read` is not asked again. Every process also reads its own configuration right after
`initialize`, as described above, so a configuration changed since that first read is learned before
the process does its work. A Codex that does not offer `config/read` is not asked again in that
process; any other failure lets a later read, such as one at the next turn, ask again.
Credentials Codex obtains itself
(its own login, command-backed provider auth, header helpers, stored OAuth) never pass through the
provider and are not in the set; the `spawn` option receives the real environment, since that is how
Codex receives its credentials. Configuration warnings show Codex's summary and details as Codex's client joins them (`summary: details`), and deprecation notices the summary with the details on the next line; guardian warnings and Codex's notices that it is signing in to its model provider again show Codex's message. A model reroute shows Codex's client's line (`model rerouted: <from> -> <to>`, with Codex's reason as the status), a strict auto-review notice Codex's client's sentence, an MCP server that failed or stopped starting Codex's error or Codex's client's line (with its `failureReason` as the status), and a failed MCP sign-in Codex's error; a thread `systemError` status and a lost environment connection are reported in a sentence saying so. Each is a `runtime.warning`, and the turn keeps Codex's outcome. A generated image is available only when its item ends
`completed` and Codex saved the file; an image whose outcome is unknown stays `pending`, and one that
failed or that Codex did not save is `unavailable`.

## Diagnostics and stderr

When Codex configuration reveals a credential in a published collaboration observation,
`onDiagnostic` immediately receives the public `collaborationId` and the affected `field`.
The code is `codex_collaboration_identity_credential_learned` for `title` and `objective`,
or `codex_collaboration_observation_credential_learned` for `progress` and `outcome.error.message`.
The diagnostic also works between turns. `inspect` returns the last published observation exactly
as it appeared in the stream, including its progress, timestamps and outcome. A subsequent native
update carries the pending `runtime.warning` and renders mutable wording against the current
credential set. The title, objective and published outcome, including a failure message, stay fixed.
Diagnostic and stderr observers are called without awaiting them. Their throws and rejections
do not interrupt Codex. Display policies are synchronous. A failure or a non-string result
causes the affected text to be hidden.

Codex's stderr is drained and counted, and kept only while the startup hold above waits. `stderr: 'inherit'` also writes each chunk, with the
instance's credentials replaced, to this process's stderr, and a callback receives the same chunks; a
credential split across one process's stderr chunks is replaced whole. A cut stderr stream protects
whole credentials and prefixes at least half their length anywhere in its final held text.
Every Codex process failure reaches
`onDiagnostic` exactly once as `{ reasonCode, exitCode, signal, stderrBytes, harnessLogs }`, with no
Codex output, where `harnessLogs` is Codex's `log_dir` or `<CODEX_HOME or ~/.codex>/log`. That covers a
Codex that cannot be found, a spawn that throws, an exit, invalid output, a start timeout and a close
that cannot stop Codex (`codex_app_server_shutdown_timeout`, reported once however often the close is
retried). `processStartTimeoutMs` bounds every process, session or probe, until `initialize` is
answered or, with an API key, until Codex confirms the key. After that, each step of a session's
opening (`thread/start`, `thread/resume`, `thread/fork` and the reads around them), each read of a
probe, a login's `account/login/start`, the quota's `account/read` and `account/rateLimits/read`, and
each request of the instance's environment read have `limits.requestTimeoutMs`: one Codex does not
answer in time ends that work with
`codex_app_server_request_timeout`, which `onDiagnostic` hears once per process. Anything that follows
from an earlier failure, such as the exit a kill causes, is not reported again. Output Codex wrote
before it exited is read before the exit fails its session. An error on Codex's process or any of its
pipes (`codex_app_server_process_error`, `codex_app_server_stdin_failed`,
`codex_app_server_stdout_failed`, `codex_app_server_stderr_failed`) fails its session through the same
path, is reported once, and is never thrown into the application. Codex stdout carries one JSON-RPC
message per line. Optional envelope fields such as `jsonrpc`, `emittedAtMs` and `trace` are
accepted. Additive fields never fail the session. JSON-RPC
1.0 nulls (`error: null` beside a result, `result: null` beside an error, `id: null` on a notification)
are read as the message they accompany; blank lines are skipped. JSON that is no JSON-RPC message, and
notifications or requests of kinds no recorded release declares (codex-cli 0.167.2 and 0.172.0, whose
`thread/search/partial` passes as Codex sends it; `currentTime/read`, which 0.172.0 no longer asks, is still
answered for a release that does), are tolerated (undeclared
requests are answered method-not-found) and reported once per Codex process to `onDiagnostic` as
`codex_app_server_message_ignored`. The diagnostic carries no content and the evidence keeps only the
JSON-RPC id. Undeclared fields on recognized wire shapes, including `initialize`, `turn/start` and
`model/list` receipts, report `codex_app_server_field_ignored` once per path per process. Array
positions use `*` so a field shared by list entries has one diagnostic. The
diagnostic includes the guarded path and excludes the field's value. Only a line that is not JSON
fails the session
(`codex_app_server_invalid_stdout`, with the line's byte count, never its text). A response to none of
the provider's requests is reported by the next turn as a `process.error` lifecycle output and fails
nothing; none of these closes the connection. Codex warnings addressed to
no thread (`warning` with `threadId: null`), `configWarning`, and an MCP server's failed start or sign-in
are published as `runtime.warning` by a turn or compaction (also while the session's environment is
watched) and never fail it; hook, goal and other MCP-server notifications without a thread or turn never
fail one either.
A Codex failure fails only its own session or turn; nothing is thrown into the application outside the
session's outputs.

## What the host relies on

The provider implements the obligations documented by `@agen-ai/agent-host`.

- An opening that fails holds no Codex process; if closing it fails too, the opening throws the
  runtime's `AgentProviderSessionCleanupError`, whose `retryCleanup()` closes the process.
- Instance reads (`authenticationState.read`, `listConfiguration`, `checkReadiness`) run in their own
  short-lived Codex processes and never wait on a login; readiness, state and session openings wait
  until a sign-out in progress in their home finishes, then read the account Codex left there. An aborted
  readiness check stops waiting at once, for that sign-out or for the probe, which still answers other checks.
- Aborting the turn reader's signal ends that reader's publication, including any output buffered
  behind a warning. Calling `return()` releases the reader with `done: true`. The raw reader's
  `throw(error)` releases it and rejects with the supplied error. Native cleanup, including an
  interrupt or plan-mode restore, continues under provider ownership. Session close can end the
  native session while a reader stays attached.
- Keep reading turn output for Codex to progress. If unread output fills the backlog, the provider
  pauses stdout so the OS pipe applies backpressure. Reading again resumes delivery in order. Stdin
  stays available for interrupts and replies. While stdout is paused, Codex's answers wait behind the unread
  output. Once the session's close begins, the provider reads Codex's output again past the backlog, whatever the
  application left unread, so the close sees Codex end a running turn or compaction and answer its interrupt and its
  restore. The close's restore proceeds independently of the application reader. A raw reader
  that stays attached can still read the output queued for it.
  When the session closes, the provider processes all
  complete frames in Node's readable buffer, the frame decoder, and the transport queue. It settles
  its streams before terminating the process group.
  An incomplete trailing frame is reported with a content-free diagnostic.
- A login reader can leave on abort or return while the provider continues to observe Codex's
  cancel reply, login completion and process close. The cancel and completion waits have separate
  `limits.cancelGraceMs` bounds.
- Results are definitive only when Codex has finished: a login cancel resolves `canceled` only as
  described under Authentication, and sign-out `completed` only after Codex answers; interruption sends
  Codex's `turn/interrupt` first and returns `accepted` once Codex acknowledges it, or once the write
  succeeds with the receipt blocked by unread output or lost. A deferred receipt remains correlated
  and a later refusal is reported as a diagnostic. The turn, its items and its requests stay owned
  until Codex's own turn end or session close. A request remains answerable while Codex holds it.
  Repeated interruptions join the first, and a refusal
  before the result is returned comes back as `failed`. An interruption after Codex has ended the
  turn, even before anything read that end, is `failed` (`codex_turn_interrupt_turn_ended`) with
  nothing sent. Steering returns `accepted` after a successful write if unread output blocks the
  receipt or the native record. The connection keeps both correlated. Steering is `delivered` only
  once the running turn records the input. Codex's `turn/steer` answer only admits it to
  the turn's pending input, and Codex records it as a `userMessage` item. The first `userMessage` item a
  Codex process sends shows whether that Codex records the `clientUserMessageId` the provider sends: when
  the item has a `clientId` member, whatever its value, only an item carrying the steer's own id delivers
  it; when it has none, the steer is delivered by the next `userMessage` item the same turn records after
  the turn's own input and after the steer was written. Text is never compared. While a steer awaits that
  later item, and before the first `userMessage` item shows which rule applies, another steer is
  `rejected` (`codex_turn_steer_pending`) with nothing written. A steer Codex refuses is `rejected`, as
  are a steer never written to Codex, for example because the connection had already ended
  (`codex_turn_steer_not_sent`), one whose turn ends without the item carrying its id
  (`codex_turn_steer_not_recorded`), and one whose turn ends before a later item confirmed it
  (`codex_turn_steer_unconfirmed`). The provider also returns `rejected` when Codex's receipt names
  another turn (`codex_turn_steer_receipt_mismatch`) or when the connection ends after the write and
  before confirmation (`codex_turn_steer_delivery_uncertain`). These codes report missing confirmation
  and leave the session usable. A caller that stops waiting after the write receives `accepted`: its
  own abort ends only its own wait, and the steer stays Codex's. Codex's answer to `turn/steer` is reported once if the
  caller left before it arrived; a caller that leaves after Codex answered gets no report, whether the turn then records
  the input or ends without it. A written input still occupies its
  append position until Codex records it or ends the turn. A request resolution is `delivered` once the reply's write to
  Codex completes while the request is still open, and `delivery_uncertain` when the write fails or Codex
  resolves or withdraws the request first. A request Codex no longer holds is `rejected` with nothing
  written. Codex retires a request when it resolves it and when the turn it belongs to ends, and the
  provider records both as Codex's messages arrive, whether or not the turn's outputs are being read. A
  request a subagent sends belongs to the parent turn running when it arrives; Codex's turn end drops
  only its own thread's requests, so the provider writes Codex's own cancel for the subagent's request
  under that request's JSON-RPC id, and its `request.unavailable` carries the subagent's thread, turn and
  request ids. A session's close retires every request it holds.
- Every item a turn opens reaches a terminal: an item Codex leaves open closes `failed` (`canceled` on
  interruption) before the turn's terminal or failure; an item that is only an approval (a permissions
  request, a command checkpoint or an MCP tool approval) closes as the member answered it, `completed`
  when approved and `canceled` when refused or canceled, and `canceled` when Codex withdraws it; a compaction Codex does not complete closes
  `canceled` or `failed`, and an unknown compaction or turn status is never success. Events Codex sends
  before the `turn/start` reply are published in order before any later failure. A canceled turn or
  compaction gets Codex's interrupt. A start canceled after it was written stays owned until Codex
  answers, and the interrupt follows once Codex names the turn; a start canceled before it was written is
  not sent. Codex takes a `turn/start` sent while a turn runs as input to that turn, so a turn whose
  outputs nobody read to its end delays the next one: its `turn/start` is written only once Codex's
  `turn/completed` for the earlier turn arrives, never on that turn's interrupt acknowledgment. The
  provider sets no time limit on that wait, and `onDiagnostic` hears
  `codex_turn_waiting_for_previous_turn` once per waiting turn, without content. Canceling or
  interrupting the waiting turn, or closing the session, ends the wait: the turn ends not started
  (`ProviderTurnNotStartedError` with outcome `canceled`) with nothing written to Codex, an interruption
  returns `canceled`, and Codex's later end of the earlier turn still frees the session. Steering the
  waiting turn is `rejected` (`codex_turn_steer_active_turn_unavailable`), because the turn Codex runs is
  the earlier one. Every reply the provider writes itself, Codex's own cancels and callback answers
  included, goes through the same check, so nothing is written for a request Codex has retired.
- Each Codex process leads its own POSIX process group. A close first returns the session's settings
  (see Configuration), then ends Codex's input and waits up to
  `terminationGracePeriodMs` for Codex to exit, so Codex can stop the tool process groups it created. If
  Codex or anything in its group still runs, the provider sends SIGTERM to the group, waits up to
  `terminationGracePeriodMs` again, then sends SIGKILL; the close resolves once Codex has exited, or fails
  with `codex_app_server_shutdown_timeout` if Codex still runs `terminationKillWaitMs` later. A Codex that outlives
  its kill keeps its output open: what it still answers, a restore already sent included, is read and settles that
  request, and only its observed exit, or a later close that stops it, ends the rest. Every call on the wire Codex may
  still answer, the close's restore and interrupts among them, settles only by that answer or the process's observed
  exit: its timeout, or the output stream lost while the process runs, settles nothing. A failed stdin write ends
  Codex's input, never its output: the transport reports `codex_app_server_stdin_failed`, sends nothing more and
  shuts Codex down, and what Codex still answers, the failed write's own request included, is read and settles its
  call until the exit fails the rest; a restore the exit leaves unanswered is sent again through a new process while
  the close's deadline remains. A session's close
  returns by its one deadline: a shutdown still in its grace then, Codex's own or one a reopen began, goes on after
  it, whole, so Codex can stop the tool groups it started, and the provider keeps reading Codex's answers through it,
  so a request already sent still takes Codex's answer. Until the deadline, a Codex that fails under any of the close's
  reads or writes (its exit observed, or its output stream lost), whoever began its stop, or one a failed turn
  discarded before the close, is reached again through a process of its own, opened once the old one's exit is
  observed, which resumes the thread and lands the restore; only Codex's refusal or the deadline ends the attempt. The reopen
  waits for the old process's observed exit alone: what that process's stop does after, the application's session home
  `release` among it, goes on, owned, and the close joins it, reporting it owed until it ends; a release that fails
  then fails that close (or the failed opening) once, and the next close tries it again. The deadline
  ends the close's wait, never a request already on the wire: Codex's answer, a refusal during the shutdown grace
  included, settles it. A reopen the close takes over is the close's: no cancel of the turn that started it and no
  disposal ends it. An interrupt Codex refuses is sent again, for a turn and a compaction alike, until Codex ends the
  turn or its process's exit is observed. While an interrupt is in flight, repeated callers join it and
  wait with their own signals. After Codex acknowledges it, another interrupt on that same running
  turn receives `accepted` without another native write. A caller whose wait ends while
  `turn/start` is pending gets `accepted` immediately. Once Codex names the
  turn, the provider sends its interrupt, joining one already dispatched for that turn, close's included. That caller's
  departure is judged at the moment it left, not when its interrupt joins: one that left before any close joined the
  interrupt keeps its one report. If start fails after every caller leaves, or the session's close seals the client
  before the interrupt is written, `onDiagnostic` receives `codex_call_not_sent_after_wait` once with operation
  `turn/interrupt`, and only when no caller of that interrupt still waits: a repeated caller still waiting, whether or
  not it joined the interrupt yet, receives its `failed` instead, and nothing is reported. On the registry the runtime's stop dispatches the returned reader's interrupt first, which the seal
  refuses, so a caller that left before Codex named the turn hears this one report there. On the raw driver its
  interrupt joins close's when close has a restore due, and Codex's answer is reported; with none due, it hears the
  same one report. Cancellation before the start
  write returns `canceled`. An interrupt whose receipt was lost after its write stays owed, so a later
  interrupt sends it again rather than reusing an earlier `accepted`. Sign-outs on one Codex home, and cancels of one
  login, are joined the same way. Once a native write has been or will be sent, aborting ends only that caller's
  wait with `accepted`. After the last caller leaves, Codex's answer or the receiving process's observed exit produces
  one operation-outcome diagnostic. A login iterable owns progress from the call to `start`, including before its first
  pull and between pulls. A cancel before that first pull prevents the native start and the retained reader receives
  `canceled`. Cancel callers receive a command receipt. If a reader returns while waiting, the provider finishes the
  attempt and reports its outcome once, whatever a cancel caller receives, unless the instance's disposal had already
  joined the attempt to end it. Cancel callers wait in a group of their own, never the reader's.
- A turn reader abort ends its pull at once. An abort before dispatch leaves the turn unstarted. After dispatch,
  Codex's late acknowledgement and any needed interruption remain owned through close and disposal. An approval reply
  caller that leaves during a pipe write receives `delivery_uncertain`. A compaction caller that leaves after dispatch
  receives `accepted`, including while an application output callback is pending. The compaction's output still reaches
  its `onOutput` after that, in native order: Codex's interrupt drains the turn, so a started item gets its closing
  `item.completed` and the usage follows; only the session's stop ends that output. At that stop, each item the
  application received as started and never saw end completes `canceled`, from the last snapshot it received, whether
  or not its caller still waits. On the raw driver the provider delivers it, after the job that stopped the session
  when the caller had left; on the registry the runtime's stop has delivered it already and refuses the provider's, so
  the item completes once. An application observer that throws
  or rejects is reported with `codex_application_callback_failed` and the callback's name. Native work keeps its own
  result.
- A close returns nothing once its work completes. Its caller can leave early with `agentCleanupOwed`. At the shared
  cleanup deadline, the same result names what is still owed, including process or session home cleanup and any open
  settings receipt. A later `close` joins or retries that work. Each caller of a joined close has its own wait: a
  caller whose signal aborts leaves at once, and the close's work stays owned. What that departing caller receives
  depends on the route. Codex's raw driver returns `agentCleanupOwed` naming the work still running, while the
  runtime's registry rejects that caller's `close` with its own abort reason. Neither claims completion. On both
  routes the callers still waiting get the close's real outcome: nothing once its work completed, or
  `agentCleanupOwed` at the deadline. When Codex refuses the restore within the deadline after every close's caller
  and the disposal's had left, close's `codex_settings_not_restored` is the one report, in place of the call's own
  late outcome. A restore with no
  matched answer is unconfirmed and reports `codex_settings_restore_unconfirmed`. A later answer can confirm restoration or refusal,
  reported once as `codex_settings_restored` or `codex_settings_not_restored` in place of the call's own late outcome,
  unless a later close's caller or the disposal's still waits, which receives it instead. The receiving
  process's exit settles the outstanding receipt while leaving the restore unconfirmed, reported once as
  `codex_call_unanswered_at_exit`. Close's own interrupt, settled after a deadline at which close gave up its restore and
  reported it not restored, adds no report. The instance's `dispose` starts
  every stop and every join at once. It ends the input
  of every Codex process no registered close holds, joins every close under way and each reopen it makes, every
  client being built, every stop and the login's end, and stops whatever turns up meanwhile, until none remains. A
  close, registered before its settle begins (which may open that process at once), keeps the right while disposal
  runs to open a process of its own for its restore until every step
  of the instance's disposal that owns a process has ended (the environment discovery's, the quota's and the probes'
  processes included) and every close registered by then has ended. A step that failed (a stop or a session home
  `release`) is owed work, never the end of that right: while a failed stop is owed, a close registered later, past
  the seal and the disposal's return included, still opens a process of its own, and the probes for the account, the
  environment source, the session homes and the passphrase attempts a reopen uses stay for it; the next `dispose`
  drives the owed work again. The turn that finds no close, client or stop pending and nothing owed refuses the next,
  so no close is admitted and then missed, and those go after. One that begins once disposal completed opens none and
  reports the setting not restored. Each `dispose` call returns by a deadline of its own, `limits.requestTimeoutMs` plus the termination
  grace twice (after Codex's input ends and after SIGTERM) and the kill wait, counted from the call's entry: like each
  close, it enters the runtime's shared step (`enterCleanupAttempt`), which arms the deadline before the disposal runs
  anything, so no synchronous step inside it moves the return. What still runs then (a shutdown in its
  grace, a late close's or a probe's process, a session home's `release`) goes on, owned and observed, and the call
  returns `agentCleanupOwed` naming it; a later `dispose` drives that work again. A stop that fails, then succeeds
  under a close's retry before the seal ends admission, is owed to no one: the disposal fails only for a client it
  still owns. Each shutdown that fails reaches `onDiagnostic`. Through the runtime's validated adapter, the
  close joins the provider's operations and turns, never the application's own paused `onOutput` observer: the
  provider's promise for that output rejects with `session_closed` once the session stops.
  `tests/support/closeCensus.ts` lists, from each exported `close` and `dispose` (the runtime's and Codex's) down
  through every wrapper and the work each join waits on (behind `joinOperations()`, the operation catalog wait, the
  provider's invocation and the races against the session's stop, and behind disposal's join, each session close
  registered through `joinClose`), each wait, race, abort, process acquisition, promise chain left to settle in the
  background (the restore receipt's report) and call whose implementation lies outside the sources (the application's
  session home, spawner and callbacks); `closeCensus.test.ts` checks that Codex's two entry points wait on nothing
  themselves and enter the runtime's shared step, under which every wait lies; that no cleanup owner, the runtime's or
  Codex's, arms a timer, races a deadline or runs an abort listener outside that step, each recognised by behaviour
  (a timer by its type, a race, an abort), never by name, where a function is part of an attempt only when every use
  of it is an argument handed to the step; the runtime's return at the deadline its shared step arms (by running the
  runtime's own deadline proofs on its sources); each wait of Codex's it follows by its behaviour (a client still
  being built joined, the seal's drain of what stdout accepted after an earlier cutoff, the session home's release);
  that each disposal reaches a registered close only through that registration; that every join it follows is one
  the code holds (its tracker writes a collection the join awaits); and that no runtime cleanup owner fires an abort
  before its attempt is published (every stop runs through the shared step). A reply to a Codex request is written while its session is open; once the close began it is
  refused (`Codex provider session is closed.`), and one already written reaches Codex as its input ends. A Codex
  that fails is ended the same way. Tools Codex runs in process groups of their own are Codex's to stop,
  and a Codex that is killed or crashes cannot stop them. A custom `spawn` owns its process's
  descendants. An active provider iterator flushes held text, open items and known native details at
  teardown. The runtime's abortable iterator stops delivering output when its caller aborts or closes it.

## Testing without Codex

`@agen-ai/provider-codex/testing` provides `createScriptedCodexSpawn()` (a `spawn` option that runs a
scripted Codex in-process), `writeScriptedCodexExecutable({ directory })` (a `codex` executable for
`binaryPath`) and turn fixtures they replay. The subagent fixture is synthetic and follows the 0.167.2
schema. The package includes Codex model and reasoning descriptions, recorded app-server traffic,
and native message text. Codex text is distributed under Apache-2.0. See the
[third-party notices](THIRD_PARTY_NOTICES.md).
The scripted Codex advances on any reply whose id matches and does not check the reply's content, so
assert the exact wire payloads Codex receives in your own tests, as this package's tests do. Scripted
processes shut down when their input ends, as Codex does. Every method, notification, server request
and client capability in each recorded release's generated app-server schema, and every request method its own
decoder accepts (three legacy ones are outside the schema), has a disposition in the package's native
surface inventory, which names the elements only some releases have; the runtime's field shapes and evidence
identifiers are generated from every release's schemas together. With `AGEN_AI_CODEX_SCHEMA=1`, the tests ask the
installed Codex for both (offline) and fail on any method it adds or removes against its own release's record, or, for
a release with no record, against the newest record as drift. The opt-in lane also compares the documented environment
credential census with the installed executable.

`pnpm test` runs the representative matrix and the planting replays. Run `pnpm test:exhaustive` from this package
before merging a change to credential source code. It runs the full public source and scheme matrices.

### New harness releases

The provider finds the installed Codex and adapts to its version at run time. Record each reviewed release under
`tests/support/releases/<version>/`.

1. In the monorepo run `pnpm docs:agents:upstream:sync --provider=codex`. Check the mirror under
   `docs/integrations/agents/codex/` against the credential source table in `src/node/credentialSources.ts`.
2. Check the release's credential fields and store writers in `codex-rs/config/src`, `model-provider-info/src`,
   `login/src` and `rmcp-client/src`. Recheck the MCP, enterprise, and gateway OAuth form and Basic encoders and
   the proxy Basic encoder.
3. Check whether the OTLP header reader expands references such as `${OTLP_TOKEN}`. The recorded implementation
   sends the text as written. If it begins expanding them, trace the variable.
4. Add any new string credential field with a public planting test and run `pnpm test:exhaustive`.
5. When the release becomes the recorded release, set `CODEX_RECORDED_APP_SERVER_RELEASE` in
   `src/recordedRelease.ts`; the readiness advisory and `CODEX_PROVIDER_DESCRIPTION` both read it. Regenerate the
   capability matrix, whose "Recorded against" row comes from the description. The generator reads the built
   packages: in the monorepo, `pnpm agent-sdk:docs:capabilities` builds them first; in the public repository, run
   `pnpm build`, then `pnpm docs:capabilities`, then `pnpm check:capabilities`. Then update the copies written by
   hand: the version paragraph under Install in this README, the Codex harness guide (`docs/harnesses/codex.md`)
   and this package's entry in the public `CHANGELOG.md`.

## Platforms and limitations

macOS and Linux, x64 and arm64 where OpenAI ships Codex, Node.js 22 or newer. Windows is not supported.

### Known limitations

Codex 0.167.2 publishes command `outputDelta` without a stream label. A stderr read between
two stdout reads is part of the combined native text, including when it lands between the halves
of a credential. The provider preserves that order. Reasoning parts are adjacent in the public
stream with no separator. Codex 0.167.2 returns no credential in a login response. The provider
guards the values it already holds.

A delta stream that ends with less than half of a protected value can publish that prefix.
If a separate divergent final value starts with only the remainder, it can publish that
remainder. Codex 0.167.2's final copies restate the value, and the source census found no
remainder-only copies.

On the ordinary driver, per-model efforts come from the first page of `model/list` in
`catalogWorkingDirectory`, including when listing a session's configuration. The session's working directory can resolve different
settings, and a resumed thread can carry another model or effort. A missing, incomplete or over-limit
menu is unknown and has no dependent entry.

Usage is one session total rather than a total per subagent; Codex's
`granular` approval policy and `untrusted` are shown under `codex-default` but not offered as choices;
profile options follow the catalog's option-id order rather than Codex's (Codex's order decides which
profiles fit the option limit), and a profile whose id is not a valid option id is not offered;
Workspaces-managed integrations are unsupported. Codex features the Agent Protocol cannot carry yet are
not offered, among them review mode (`review/start`), audio input, realtime voice, thread goals, the
user's own shell commands, MCP server OAuth logins and per-turn setting changes; every method,
notification, server request and client capability Codex's generated schema defines has a recorded
disposition in the package's native surface inventory.

### Remaining test and compatibility gaps

These cases cover test gaps and Codex behavior absent from the recorded 0.167.2 and 0.172.0 releases.
- **Item frames without a native ID.** An ID-less lifecycle frame or text delta can fail its turn.
  Both recorded releases supply item IDs. Supporting anonymous streams requires a local correlation rule for
  interleaved starts, deltas and completion snapshots, including credential-held text, while preserving the
  absence of a native ID in source evidence.
- **A longer final after an item ended.** It opens a piece of its own, but that piece publishes the final whole
  rather than only the part past what the ended item published, because a new piece's channels start empty. No
  release completes an item twice.
- **Settlement by Codex's events or a read-back.** A call whose response Codex loses while its process runs settles
  only by the process's verified exit, after its output drained, never by Codex's events showing the work ran (a
  turn's start and terminal) or by a read-back showing its effect. Codex answers every request it receives in both
  releases.
- **The census's run-time half.** The static censuses resolve symbols, aliases and computed keys and count timers,
  races and aborts by type, but none proves that each public call's promise is the request primitive's own result,
  and no run-time census over the suite covers what static resolution cannot (`as any`, reflection).
- **Signal provenance has no static proof.** Public behavioural tests fail for every non-equivalent substitution of a
  caller's signal found so far; a wait added later without a caller-departure test relies on review.
- **A departure in the receipt's last microtasks.** A sign-out or login cancel decides whether to report late when it
  hands its receipt over. A caller whose abort lands after that decision and before its own wait observes the receipt,
  within the same microtask checkpoint, receives `accepted` and no report. Only an application callback the provider
  calls inside that step, its `now` or its `environmentAuthority`, can abort there; timers, I/O and the account-quota
  observer's next snapshot all run after the receipt. Making the hand-over itself synchronous means reworking the
  joined waits every public write shares.
- **The owner trace stops at the owner-carrying client methods.** It follows each method and the helpers it calls to
  the write, destructuring and parameter defaults, and a literal owner an input spread after it may leave in place,
  included, but an owner arriving at those methods is checked only by the call-site
  type tag, so a cast (`as`) at a caller, or an owner a caller reads back through a standard-library call such as
  `Reflect.get`, is trusted to the type system. Public departure tests failed for both shapes when they were found.
  Sign-out now decides its late report from its own callers' group, whatever group its call carries, so an owner read
  back through `Reflect.get` there changes only when that one report is made, and no public test fails for it.
- **Refusal handling on the binding and dispatch observers** has no public regression: making the runtime refuse
  `onBindingCreated` or `onProviderExecutionStarted` needs a repeated binding or a late dispatch, which Codex doesn't
  produce.
- **A sign-out the disposal took, settling after every disposal caller returned,** has no public regression. Its
  disposal join waits on those callers, as a login's does, but the disposal's deadline outlasts the sign-out's own
  bounded wait and process close, so no public sequence settles the logout after the disposal returned.
- **A restore Codex accepts within close's deadline that still leaves a setting on the thread,** with every owner
  gone, gives two reports. This case was identified by reading the code.
- **A turn reader on the raw driver ends without its terminal event** when Codex answers close's restore only after
  close's deadline: Codex's `turn/completed` has already arrived, but the reader holds it until that answer. It needs
  Codex to withhold the answer for the whole deadline, which no recorded release does.
- **A settings write left unanswered past close's deadline is reported as not restored.** When Codex stays alive and
  leaves a sent `thread/settings/update` or `turn/start` unanswered until close's deadline, close reports
  `codex_settings_not_restored` rather than `codex_settings_restore_unconfirmed`, and a later acceptance doesn't
  correct it. Only `onDiagnostic` is affected, and no recorded release withholds a reply.

### Documented limitations

#### Formats outside the guarantee

- AWS SSO and login cache records with a repeated member are outside the vendor-written format.
- Google URL suppliers can use a string URL and a map of string headers. Values represented as numbers, arrays,
  booleans or objects, and headers supplied as a list of pairs, are outside the guarantee. The private-key reader
  covers PEM string keys. JWK, DER and private keys represented as objects are outside the guarantee.
- Outside the vendor format, a Google credential written as a number, list or dict may be covered by its exact
  literal and Python `repr`. For characters Unicode 13.0 had not assigned, the two known printability conventions
  can differ from a third Python version's spelling.
- If Codex quotes a value that it refused for its type in `configWarning.details`, the guard masks any credential
  already learned from another source. The same rule applies to stderr showing the offending line of malformed
  TOML or a refused `environments.toml` URL.
- An undocumented `environments.toml` URL password that the native URI reader accepts but the WHATWG parser
  refuses is outside the guarantee.

#### Accepted over-masking

- A parseable layer can contribute protected strings even when Codex refuses its configuration or never opens
  that layer. A command argument such as `print-access-token` can also be hidden wherever it appears.
- The provider can learn from records that google-auth later rejects, including a service account key it cannot
  load, missing fields, invalid certificate DER, an invalid or expired external-account authorized user, or a
  user refresh guard that stops on a missing value. The external-account authorized-user expiry is outside the
  provider's Python `strptime` admission checks.
- Some native TOML and WebSocket acceptance rules are replicated from documented behavior. The provider can learn
  a bearer header the native transport later refuses. Its TOML reader accepts leap-second syntax without
  consulting a leap-second calendar.
- The gcloud ADC writer strips `token`, `token_uri`, `scopes` and `expiry` from its typed authorized-user record.
  The standalone google-auth JSON retains fail-closed masking. Unknown fields in a typed record can also mask
  ordinary endpoints.

#### Untraced sources

- Codex keeps a login in the keyring (the `keyring` or `auto` store; for MCP OAuth, only when an HTTP server
  has no static authorization, an `Authorization` header counting only when its variable is set and not
  blank, as Codex counts it), or `CODEX_HOME/secrets` holds its encrypted secrets (`*.age`), whose key the
  keyring holds.
- A permission profile has a `network.mitm` table, whose `network.mitm_ca.private_key_file` `config/read` never
  reports.
- A login lives only in Codex: an `ephemeral` store the provider's API key did not fill, or a personal access
  token or agent identity, from `auth.json` or `CODEX_ACCESS_TOKEN`, that Codex exchanges at run time.
- Codex obtains credentials at run time: an AWS chain that holds a role, `credential_process`, SSO, web
  identity, login session or container route, or no static keys at all, for a route that may use Bedrock;
  `gcloud` for a Vertex or the built-in `gcp` provider; the token exchanged for a workload identity or from
  the enterprise identity provider.
- Codex runs a command: `aws.credential_export` or `aws.auth_refresh`; or gcloud runs the `cert_provider_command`
  of a SecureConnect `~/.secureConnect/context_aware_metadata.json` to mint its mTLS key.
- Codex has an agent role file, a configuration layer it gives the subagents of that role and `config/read` never
  reports: a declared role's `config_file`, or a `*.toml` under the `agents` folder of the system, user or a
  project layer (each `.codex` from the project root Codex's markers find down to the working directory), a
  symlinked file or folder followed as Codex follows it.
- The provider cannot read or parse a store or one AWS file, list a token cache, gcloud's configurations or an
  `agents` folder, or read all of one past its limit.
- The remote catalog may be in use: with a backend login (ChatGPT, an agent identity or a personal access
  token, from `auth.json`, `CODEX_ACCESS_TOKEN` or a keyring store), unless `features.remote_plugin` or
  `features.plugins` is off, because which cached plugins Codex enables lives only in its memory and its
  sync or `request_plugin_install` can cache more during a turn.
- Managed config-server OAuth and gateway OAuth keyring tokens live in an encrypted store. Readiness names
  these sites when the provider can trace their configuration. Config-server endpoint credentials and managed
  header injections in an unreadable requirements document are untraced. Readiness names managed network headers
  when it sees managed network requirements without a readable local policy.
- Helper command output, including a gateway credential-export command, an MCP header helper or an OTLP header
  helper, and credentials only the harness's backend resolves are untraced.

The downstream trimming that could change the partial match threshold for gcloud's access-token file
and the Azure federated token file is unverified.
The guard learns both relevant readings. The raw file supplies the token value used for admission and accounting.

From the SDK repository:

```sh
pnpm --filter @agen-ai/provider-codex build
pnpm --filter @agen-ai/provider-codex test
AGEN_AI_LIVE_SMOKE=1 pnpm --filter @agen-ai/provider-codex test:live   # paid; uses the installed Codex
```

Both commands load `tests/support/homeGuard.mjs` before tsx and every test file, and every test file, the live ones
included, refuses to load without it (`tests/support/requireHomeGuard.ts`), except `codexLive.live.test.ts` on its
harness-login route alone, below; it is plain
JavaScript so that nothing, tsx's cache included, writes under a `TMPDIR` inside the home before it
runs. It gives each test process, and every subprocess it starts, a throwaway `HOME`, `CODEX_HOME`,
`CLAUDE_CONFIG_DIR` and XDG base directories, clears every other `XDG_*` variable and every variable
but `PATH` whose value, or an entry of its path list, lies in the real home, and moves a `TMPDIR`
inside the home outside it. A test file fails if it touched the real home, compared by real path,
through the filesystem or through a subprocess's executable, directory or environment (every value,
or path-list entry, but `PATH`'s, which is checked through the executable it finds); a subprocess
given an explicit environment without `HOME` and `CODEX_HOME` fails it too.
The only exemptions are the repository root (found by `pnpm-workspace.yaml`), another checkout of the
same workspace that its `node_modules` resolves into (an archive copy linked to a worktree), module
resolution's lookups in the `node_modules` of those checkouts' ancestors (an SDK finding its
platform package walks up as Node does), and the executable files the tests run: `node`, and `codex`
in each `PATH` directory, as finding it looks there. Without a repository root, nothing is exempt.

The guard redirects fixed host inputs before each test loads (`tests/support/hostInputs.mjs`). The fixture's
host root provides `/etc/codex` for system configuration, roles and requirements, the GKE workload bundle under
`/var/run/secrets`, the `gcloud` found on the replay's `PATH` (`/usr/bin:/bin`), absolute fixture paths
under `/census`, and the three fixture homes the tests name under `/home` (never `/home` itself, which can hold
the account's home and the checkout; a fixture home that overlaps either stops the run). It also keeps
`/package.json` absent for the absolute project marker test.
Each input is absent until a fixture writes it. The replay's working directory
contains a `.git` directory with a `HEAD` file, so project discovery ends there. A replay or differential test
fails if it reads other paths outside the temporary fixture directories and the repository.

The logged-in route needs your own Codex login, which the guard's throwaway home hides, so it is the one run
allowed outside the guard, from this package's directory, and only with `AGEN_AI_LIVE_SMOKE_CREDENTIALS=harness-login`
(any other route of that file, and every other live file, refuses to run unguarded):

```sh
AGEN_AI_LIVE_SMOKE=1 AGEN_AI_LIVE_SMOKE_CREDENTIALS=harness-login \
  node --import tsx --test tests/live/codexLive.live.test.ts   # paid; uses your Codex login
```

It never writes Codex's login. Codex records the session in its own `sessions` directory; once its
Codex has ended, the test removes exactly the session files created during the run whose first line
records its own working directory, and leaves every other file alone. Codex also keeps its own record of
the thread in its home's `state_5.sqlite`, which the test leaves as it is.
