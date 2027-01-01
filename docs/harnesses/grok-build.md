# Grok Build

`@agen-ai/provider-grok-build` runs xAI's Grok Build through the SDK. It launches the installed `grok agent stdio`
in each session's working directory, speaks ACP (the Agent Client Protocol) with it, and turns Grok's native tools
and events into Agent Protocol events. Grok owns its tools, hooks, skills, plugins, MCP servers, account state and
self-updates.

The [package README](../../packages/provider-grok-build/README.md) is the full reference. The
[capability matrix](../provider-capabilities.md) compares Grok Build with the other harnesses.

## Approve one reserved session

For an application-owned workspace, use the [controlled factory](../../packages/provider-grok-build/README.md#reserve-a-single-controlled-session)
with either an explicit key or an existing cached login. Require a stable account and approved
source revision on each callback. Discovery creates and closes one empty native session.
After approval, the Trial uses a separate UUID and its own process.

By default, pass a fresh `reservationId` in the selection. If the installed daemon assigns
its own ID, use an isolated home and workspace and set `sessionIdentity: 'provider-assigned'`
when constructing the provider. Repeat that choice in the selection, omit `reservationId`
and require `sessionIdentity` before input. The [example](../../examples/native-controls/grok-build.ts)
shows both policies. The SDK verifies an empty roster before creation and one new local idle
resident in the approved directory afterward. Record its verified binding before input.
Only pre-reserved direct Trials can answer a native trust request during opening.

```ts
const discovery = await provider.discover({ instanceId, workingDirectory });
if (discovery.kind === 'unavailable') throw new Error(discovery.reason.code);
const row = discovery.menu.models.find(item => item.id === model);
const choice = row?.efforts.find(item => item.id === effortId);
if (!row || !choice) throw new Error('This pair was not verified.');
```

Use the returned option ID, even if the wire value differs. Check
[GB01–GB17](../native-controls.md#grok-build) for the evidence behind each control.
A successful initialization leaves live session ownership and settings unverified. If the
session ID changes or Grok drops a setting, retain the refusal and cleanup status.
A retry requires a fresh driver instance, discovery, identity and approval. Never switch policies automatically.

## Control updates during an isolated Trial

Grok [documents a process switch](https://docs.grok.com/build/cli/headless-scripting)
for automated ACP. For a reproducible Trial create separate, application-owned directories
for `env.HOME`, `homePath` and the workspace. Use canonical POSIX paths and mode 0700.
Keep state outside the checkout. When `homePath` is separate from `HOME/.grok`, the
isolated driver reserves a missing `HOME/.grok` directory with mode 0700 before
discovery and checks its identity through dispatch. The installed CLI can otherwise
create it during startup. This creates no settings or trust file. The application
owns removal of its disposable home after cleanup.
Keep configuration empty or explicitly authorize
[private settings](#approve-private-settings).

```ts
const provider = createGrokBuildControlledProvider({
  ...options, version: 1, noAutoUpdate: true,
})
// Materialize the driver, discover and verify the model and effort with this provider.
if (discovery.kind !== 'available' || discovery.menu.noAutoUpdate !== true) {
  throw new Error('Isolated update policy unavailable')
}
const selection = { ...approvedPairAndIdentity, noAutoUpdate: true } as const
```

The factory choice authorizes the earlier discovery probes. Review the same choice in
the one-use proposal before opening the Trial. Omit both inputs for vendor defaults.
Do not pass a raw argument. The SDK prefixes the version and help probes, the discovery
ACP process and the approved Trial with `--no-auto-update`. An unsupported option stops
the attempt. The SDK never retries without it or writes an update preference.

A successful launch records `launch.noAutoUpdate` as sent. It cannot confirm that the
updater did nothing. Do not require this field as a before-input observation. Receipt
revision 6 retains the update marker introduced in revision 4. The reader accepts earlier inventories.

## Approve private settings

Use a disposable, application-owned Grok home and project. Prepare any approved plugin
list before discovery. This example expects a project `.grok/config.toml` containing only
`[plugins]` followed on the next line by `disabled = []`. Omit `project` if that file is
absent. Use private directories and files (0700 and 0600 on POSIX).

```ts
const percent = 65;
const provider = createGrokBuildControlledProvider({
  ...options, version: 1,
  approvedSettings: {
    project: { disabledPlugins: [] },
    profile: { autoCompactThresholdPercent: percent },
  },
});
// Materialize and discover in the final workspace. Choose an offered model and effort.
if (row.autoCompactThresholdPercent !== percent) throw new Error('Percentage unavailable');
const prepared = provider.prepare({
  discovery, sessionId, expiresAtMs: Date.now() + 60_000,
  selection: {
    reservationId: randomUUID(), model: row.id, effort: effort.id,
    autoCompactThresholdPercent: percent,
  },
  requireBeforeInput: ['reservationId', 'model', 'effort', 'samplingModel', 'autoCompactThresholdPercent'],
});
if (prepared.kind === 'rejected') throw new Error(prepared.reason.code);
```

For any explicit threshold, including zero, follow the
[private directory rules](#control-updates-during-an-isolated-trial) even when updates
remain enabled. Keep all three directories separate from your personal `~/.grok` and
configured `GROK_HOME`, including their symlink targets. The SDK checks these paths
before discovery and rechecks them before writing the profile.

The profile is `config.toml` under the private Grok home. You can supply the matching
`[session]` value `auto_compact_threshold_percent = 65` in advance. For a missing profile
and an explicitly approved threshold, the SDK creates a new file exclusively at Trial
opening. It never overwrites an existing file. Dispose the SDK owner before removing the
private home. Keep the same sources throughout discovery, opening and dispatch.

Omission inherits the native configuration. Zero requests zero. An explicit choice requires
two matching idle reports on the owned session. The setting alone cannot establish that
compaction ran. Permission modes remain independently selectable when the approved sources
have no competing mode writer. A delivered permission argument cannot confirm an approval.

### Register web settings and instructions

Use the same private directory rules as for isolated discovery. The two registrations
are independent of update suppression. Prewrite the exact user profile before discovery,
review it with the operator and bind its contents to the host authority. For example,
this profile requests a search allowlist and a disabled fetch tool.

```toml
[features]
web_fetch = false
[toolset.web_search]
allowed_domains = ["example.invalid"]
```

Set `approvedSettings.profile.webSettings` to
`{ webFetch: false, searchAllowedDomains: ['example.invalid'] }`.
Require `menu.webSettings === 'registered'` and include `webSettings: 'registered'`
in the selection. The SDK rejects missing files, extra keys and altered profiles.
This is delivery only. Requiring a web report before input fails.

- Set `approvedSettings.profile.webSettings.disableWebSearch` to the Boolean
  recorded in the top-level TOML key `disable_web_search`. Place that key before
  any table header. Omit the property when the key is absent. The 2.0.31
  configuration guide describes search alone for this key. Its CLI help
  associates the separate `--disable-web-search` switch with both tools.
  Never infer the status of either tool from delivery.
- Use `webFetch` for `features.web_fetch`. When requesting disabled search,
  omit both search domain lists. Otherwise use either `searchAllowedDomains` or
  `searchExcludedDomains`. The latter corresponds to `excluded_domains`.
  `fetchAllowedDomains` uses `[toolset.web_fetch]` and `allowed_domains` and conflicts
  with an explicit `webFetch: false`. A fetch list can replace a native default.
- This SDK registration accepts one to five distinct lowercase ASCII domain
  names per list. It rejects empty lists, wildcards, IP addresses and URLs.
  Do not combine a web registration with the combined CLI switch, web inventory
  filters or web deny rules. Keep domain values in the private approval record.
- To register instructions, put a single plain UTF-8 Markdown file such as
  `rules.md` (0600, at most 64 KiB) in its own private directory (0700) outside
  the workspace and Grok state. Use no frontmatter or leading whitespace.
  Set `[paths]` with `extra_rule_dirs = ["/absolute/private/rules"]` to that
  directory in the prewritten profile. Supply `approvedSettings.profile.instructionFiles`
  as `{ file, sha256 }` with its canonical absolute filename and lowercase hex
  digest. Require and select `instructionFiles: 'registered'`.
- Both sessions need a fresh native primary `prompt_context.json` for the exact
  workspace, listing exactly that file, content and configured source. The SDK
  checks the Trial context again before input. Use a short workspace path whose
  percent-encoded name fits in 255 bytes. Hashed buckets are unsupported.
  No file body, digest or path appears in the receipt. The report establishes
  context inclusion. It cannot demonstrate compliance with an instruction.

### Register private native sources

Set `approvedSettings.profile.nativeSources` only for a trusted, disposable home.
Discovery itself may start a configured server. Review the executable and its dependencies
before granting `allowDiscoveryAndTrial: true`. The SDK does not install software or grant
folder trust. Supply at least one optional entry in the following example. Each digest
is the lowercase SHA-256 hex string of the exact file.

```ts
const nativeSources = {
  allowDiscoveryAndTrial: true,
  plugin: {
    name: 'local-review',
    skills: [{ name: 'review', sha256: skillDigest }],
    agents: [{ name: 'inspector', sha256: agentDigest }],
  },
  postToolUse: { name: 'after-tool', sha256: hookDigest },
  stdio: { name: 'local-server', sha256: serverDigest },
} as const;
```

Create only the declared files under `$HOME/approved-sources`. Keep directories at 0700.
Use distinct lowercase names starting with a letter, followed by letters, digits or
hyphens, up to 48 characters. Use an absolute path without spaces or shell metacharacters.

- Use `local-review/skills/review/SKILL.md` and `local-review/agents/inspector.md`
  (0600, up to 64 KiB each). Both lists are required with at most eight entries each.
  One may be empty. Use LF frontmatter with exactly `---`, `name: review` or
  `name: inspector`, `description: Local review` and `---` on separate lines.
  Start the body on the next line. Omit a manifest, inline commands and other files.
- Put the two executables directly under `approved-sources` as `after-tool` and
  `local-server` (0700, up to 1 MiB each). Provide no arguments or environment overrides.
- Prewrite the private profile with the following entries for the example. Replace
  `/trial/isolated-home` with the canonical private home. Omit tables for omitted sources.

```toml
[plugins]
paths = ["/trial/isolated-home/approved-sources/local-review"]
[[hooks.PostToolUse]]
[[hooks.PostToolUse.hooks]]
type = "command"
command = "/trial/isolated-home/approved-sources/after-tool"
[mcp_servers.local-server]
command = "/trial/isolated-home/approved-sources/local-server"
```

Require `menu.nativeSources === 'registered'` and select `nativeSources: 'registered'`.
Discovery, Trial opening and final admission compare the plugin, hook and MCP lists
by session ID and the skills list by workspace. Each reply must contain the complete
list in one page. A conflicting session or workspace in a response header, a partial
list, missing or extra entries, disabled sources, unresolved servers or changes to
the approved files prevent dispatch. A session header reporting activity or contradicting
the approved selection also stops input, even if the next idle read would agree.
The agent names come from the plugin inventory. Receipt evidence records delivery
only. It cannot prove the agent loaded, a hook ran or a child inherited a tool.
The SDK does not supply a client MCP transport. These cases use scripted ACP peers.

## Verify a native sandbox

To require a native profile, pass `sandbox: { profile, verify }` to the controlled
factory before discovery. Check `menu.sandboxProfile` and approve that exact
`sandboxProfile` in the Trial. Omission leaves ordinary native behavior unchanged.
The provider passes `--sandbox <PROFILE>` before `agent --no-leader stdio` on
both ACP launches. The separate version and help checks do not open sessions.

Use only an isolated private home, Grok home and working directory. Additional
`sandbox.toml` profiles and inherited Claude settings are refused. The executable must
advertise the flag. The reviewed built-ins are `workspace`, `read-only`, `strict` and
`minimal` on macOS and Linux. The SDK excludes `off`, `devbox`, custom names and
Windows. In particular, `devbox` can initialize after warning that setup failed.

The SDK calls `verify({ pid, platform, profile, workingDirectory, phase })`
synchronously after ACP initialization, before authentication, and during later
admission checks. Use current OS or supervisor evidence for that specific process
and the commands it launches. Check the expected writable paths, including the
profile's state and temporary directories. Return `{ process, tools }` with each
Boolean derived independently. Return `null` if evidence is absent, stale or cannot
be attributed to the actual process. A wrapper PID alone cannot establish coverage.
The SDK refuses missing evidence, either false value, verifier errors and stderr output
before dispatch. Keep the verifier fast and free of side effects.

Record the evidence privately. The receipt records argument delivery only.
`requireBeforeInput` cannot turn a host attestation into a native report. The
[profile table](https://docs.grok.com/build/features/sandbox) distinguishes child
network limits on Linux from proxy settings on macOS. None of these options proves
that Grok itself has no network access.

## Request native launch options

Use `menu.permissionModes` and `menu.launchOptions` for the selected executable and sources.
A supplied flag must be advertised unambiguously. Inherit by omitting the field. Use the
one-way options only when the application accepts delivery without proof of enforcement.
Requiring one in `requireBeforeInput` rejects the proposal.

| Field | Native argument | Scope |
| --- | --- | --- |
| `permissionMode` | `--permission-mode` | One advertised mode. Native permission requests still require independent answers. |
| `disableWebSearch` | `--disable-web-search` | One request covering search and fetch. Other networking is independent. |
| `disableMemory` | `--no-memory` | Request no cross-session memory for this process. |
| `disableSubagents` | `--no-subagents` | Request no subagents. Workflow execution has separate controls. |
| `disablePlan` | `--no-plan` | Incompatible with `permissionMode: 'plan'`. |
| `tools` | `--tools` | Request a nonempty list of distinct built-in IDs from `menu.includedToolIds`. This grants no permission. MCP meta-tools can remain available. |
| `disallowedTools` | `--disallowed-tools` | Nonempty, distinct built-in IDs from `menu.toolIds`, joined once with commas. |
| `denyRules` | `--deny` | One argument per distinct permission filter from `menu.denyRules`. |

For example, `tools: ['read_file', 'grep', 'list_dir']` requests a built-in allowlist.
The SDK checks the installed help for each flag independently. A name cannot appear in
both inventory lists. Display names such as `Read` can be ignored with a warning.
The native camel-case `--disallowedTools` is an alias for `--deny`.

Use `denyRules: ['Read']` for a permission request. Removing `read_file` and denying
`Read` together fails before launch. The SDK also rejects duplicate rule aliases
such as `Write` with `Edit` or `Glob` with `Grep`. The fixed `Bash(git *)` rule
addresses matching shell invocations only. Arbitrary patterns and `--allow` grants
are outside this SDK selector.

The receipt records the exact request. ACP initialization cannot confirm the final
tool list or permission decisions. On the daemon route either inventory filter can
prevent workflows from starting or resuming. Removing `search_replace` can remove
Delete too. Some bundles broaden `write` to the edit tool and Delete. Removing both
`run_terminal_cmd` and `task` can affect wait and kill operations. Check these effects
separately before depending on them.

## Install

Install Grok Build with xAI's installer and check it runs in your application's environment:

```sh
curl -fsSL https://x.ai/cli/install.sh | bash
grok --version
```

Use matching local archives for the 0.5.5 candidate. Once published, install the packages together.

```sh
npm install @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-grok-build@0.5.5
```

To work from source, use a built checkout of this repository or its matching local archives, as
[getting started](../getting-started.md#2-install-a-harness-and-its-provider) describes.

The provider uses `binaryPath` when you give an absolute path, and otherwise the first executable `grok` on the
child's `PATH`. It reports the detected version at readiness and runs any version; an unfamiliar version can add a
compatibility advisory, and capabilities follow what the installed Grok reports. The tests are recorded against
Grok's ACP traffic up to release 1.0.89.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

const driver = createGrokBuildProviderDriver();
const instanceId = parseAgentInstanceId('grok');
const host = await createAgentHost({
  drivers: [driver],
  instances: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }],
});
```

Grok and the commands it runs can read the inherited environment. Set `env` to replace it.

## Sign in

The [sandbox example](../../examples/sandbox/grok/README.md) uses an explicit xAI key.
The live account catalog requires an independently verified guest account and is unavailable.
Keep Grok's local login with the native application.

### API key

```ts
driverConfiguration: { credentials: { apiKey: process.env.XAI_API_KEY! } }
```

The key goes to Grok in `XAI_API_KEY`, and the provider selects Grok's advertised API-key method. Grok also offers
an external auth provider: `credentials: { authProviderCommand }` passes `GROK_AUTH_PROVIDER_COMMAND`, and Grok runs
the command you supply. Each explicit route removes the competing credential variable from Grok's environment.
Login flows and sign-out are unavailable on these routes.

### The logged-in harness

With the default `credentials: 'harness-login'`, Grok uses its advertised method for inherited credentials, its
stored sign-in from `grok login`, or an external auth provider configured in Grok. Readiness and
`getAuthentication` confirm the advertised method with Grok over ACP, the same way session opening selects it.
When no method is usable, opening a session fails with `grok_build_login_required`.

To sign in from your application, start one of Grok's logins:

| Flow | What Grok does | What you show |
| --- | --- | --- |
| `browser` | Runs `grok login`. | The browser link Grok prints. |
| `device_code` | Runs `grok login --device-auth`, which suits SSH sessions and containers. | The verification URL and code. |

Grok performs and stores the sign-in. The provider confirms it against Grok's own CLI and reports the safe label
`Grok account`. Typed terminal input is not used for these flows. After a canceled attempt, the provider compares
Grok's account before and after the command; an inconclusive comparison leaves the cancel `accepted` until a later
read settles it.

### Where the login lives

Grok keeps its sign-in and settings in its home, `GROK_HOME`, else `~/.grok`. Set `homePath` to give an instance its
own `GROK_HOME`. Instances in the same process share sign-in ownership for each resolved Grok home: one login or
logout owns that home until Grok settles it.

### Sign-out

`signOut` runs Grok's own `grok logout`. If a logout is interrupted, a retry checks the original account before
issuing another one.

### When the login changes during a session

The host lets sessions that are already running continue. Each session runs its own `grok agent stdio` process,
and whether a running process sees a new sign-in is Grok's own behavior. New sessions use whatever Grok's home
holds when they open.

## Configuration

The instance catalog has `model`, `reasoning_effort` and `permission_mode`. The installed Grok reports the model and
effort choices; the permission choices are the ones Grok's own help advertises. `grok-default` leaves each setting to
Grok.

Each model option also carries that model's own efforts in `dependentOptions`: an entry for `reasoning_effort` with
Grok's wording, and, when Grok flags one, the model's default effort as `defaultOptionId`. A model without effort
support lists only `grok-default`. A picker can show every model's efforts before a session, and the host opens
`{ model, reasoning_effort }` with an effort only that model lists. The `grok-default` model carries no entry, and
neither does a model whose menu the provider cannot offer whole, for example one where Grok selects an effort by an
alias; offer the `reasoning_effort` field's own options for them. When the user switches models, propose an effort
from the new model's menu with the switch. [Getting started](../getting-started.md#choose-a-model-and-its-effort)
shows the code.

The provider checks each effort it would send against the running Grok process's latest model list. An effort the
target model lacks is not sent, so Grok's own handling stands (it keeps the effort for a model that supports effort,
and drops it for one that does not), and `grok_build_effort_not_sent` reports it on the selection's result or the
next started turn. For the application's own choice that warning comes once per session, model and effort; later
writes that leave the same effort out for the same model do not repeat it. Its message names the model and effort
only by option IDs the catalog publishes and the display policy permits, and in generic words otherwise. The
selection itself stays, so
the catalog keeps showing it whatever Grok holds, and switching back to a model that lists it applies it again: the
provider sends it if Grok does not already report that effort.

Selecting a different effort that the target model's menu lacks when the selection is checked fails with
`grok_build_effort_not_offered` before anything is written. Selecting the current effort again while the target
model lacks it completes without a write; where the model lists it, the effort is sent if Grok reports a different
one. If Grok's model list stops listing the effort after that check, for example while the model setter is in
flight, the effort is left out with `grok_build_effort_not_sent` instead, after the model was written.

When a failed selection is rolled back, the provider first attempts to put back the previous model if the selection
changed it. If Grok does not confirm that, the rollback stops there, as before: the changed model may still be
active, the selection ends `accepted` with its outcome uncertain, and later work on that session fails with
`grok_build_configuration_outcome_uncertain`. When the rollback reaches the previous effort and the menu of the model
then in effect lacks it, the provider leaves the effort setter out, with the same uncertain outcome and fence, and
the selection also carries `grok_build_effort_not_sent`. This can happen with no model setter at all, for an
effort-only selection whose previous effort the model does not list. A rollback that omits nothing is unchanged: when
Grok confirms it, the selection fails and the session stays usable. Where the model's menu is unknown, efforts are
sent as before.

## Permission modes and approvals

A `permission_mode` selection is passed through Grok's native launch argument, and completes when Grok reports that
mode active. Grok's approval prompts reach `onRequest` with exactly the options Grok offers. Grok owns what
`allow_always` and `reject_always` remember, including how long and for what; other actions can ask again. Grok's
workspace trust request offers Grok's own trust and decline choices. Returning `null` sends Grok's native cancel.

## Questions

Grok's own questions appear as elicitation requests. In plan mode, Grok can publish a plan artifact with its own
approval choices.

## Subagents

Grok's nested subagents appear as `collaboration.updated` nodes and support `inspect`. A permission, question or plan
review from a subagent stays answerable on the current turn.

## Usage

One authoritative view, `grok-build-turn-completed-bound`. Each main-session prompt usage report includes
descendants, and the provider counts it once. Context occupancy is reported separately. With a native Grok login,
account quota comes from Grok over ACP; API-key instances report quota as inapplicable.

## Resume, branching and steering

- **Resume:** Grok conversations resume. On builds that advertise native session close, the provider waits for
  Grok's close reply, so Grok finalizes the saved conversation.
- **Branching:** through-turn branching uses Grok's native fork and leaves the source session intact. A build without
  the fork method reports the operation as unsupported.
- **Steering:** `steer` submits input to the active turn; a delivered receipt means Grok queued it. Builds without
  the extension answer method-not-found and the turn continues.
- **Compaction:** the idle `compact-context` operation runs Grok's manual compaction; Grok also compacts on its own.

## Images

Once Grok's initialize response confirms image prompts, a session accepts verified local PNG and JPEG files in prompt
order: up to six images sharing a 5 MiB budget, each at most 6,000 pixels per side and 36 megapixels.

## Platforms

macOS and Linux with Node.js 22 or newer. The provider uses POSIX process groups for cleanup. Windows is not
supported.

## Limitations

- Native final structured output is unsupported.
- Grok's own credentials (from `model.api_key`, its stored login or an external auth command) are out of the
  provider's reach, so it cannot replace them in published text; set `credentialEnvKeys` for a custom
  `model.env_key` so its value is protected.

## Troubleshooting

| Code | Cause | Fix |
| --- | --- | --- |
| `grok_build_login_required` | Grok advertises no usable sign-in method. | Run `grok login`, start a login flow, or configure an API key. |
| `grok_build_auth_method_unavailable` | The configured route's method is not advertised by the installed Grok. | Choose another route, or update Grok. |
| `grok_build_login_in_progress` | Another login or logout owns the same Grok home. | Wait for it, or cancel it. |
| `grok_build_login_not_stored` | Grok's login command ended but no new sign-in appeared. | Run the login again and complete it. |
| `grok_build_binary_not_found` | No executable `grok` on the child's `PATH` and no `binaryPath`. | Install Grok, or set `binaryPath`. |
| `grok_build_version_newer_than_recorded` | The installed Grok is newer than the recorded release. | Nothing; it is an advisory and the session runs. |
| `grok_build_process_start_timeout` | Grok did not start within the provider's limit. | Check Grok's logs; raise `limits.processStartTimeoutMs`. |
| `grok_build_process_exited` | Grok exited during a session. | Check Grok's logs and exit status in the diagnostic. |
| `grok_build_fork_unsupported` | The installed Grok has no native fork. | Update Grok, or open a new session. |
| `grok_build_image_input_unadvertised` | Grok's initialize response did not confirm image prompts. | Update Grok, or send text. |
| `grok_build_permission_mode_not_confirmed` | Grok did not report the selected permission mode as active. | Read the session catalog; select again. |

`onDiagnostic` receives process and ACP failure codes, the exit status or signal, the stderr byte count and Grok's
log paths. Grok writes its own logs under `$GROK_HOME/logs` (else `~/.grok/logs`) and honors `GROK_LOG_FILE`. Pass
`stderr: 'inherit'` to let Grok write straight to your process's stderr; diagnostics then report zero stderr bytes.
Unfamiliar ACP methods and update kinds are reported without their content. See
[troubleshooting](../troubleshooting.md) for codes shared by every provider.
