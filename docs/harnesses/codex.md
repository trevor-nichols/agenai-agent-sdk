# Codex

`@agen-ai/provider-codex` runs OpenAI's Codex through the SDK. It starts the installed `codex app-server` exactly as
OpenAI ships it, talks to it over stdio, and turns what Codex does into Agent Protocol events. Codex keeps its own
tools, approvals, subagents, skills, plugins, MCP servers, configuration, login and self-updater; the provider
never replaces or disables any of them.

The [package README](../../packages/provider-codex/README.md) is the full reference. The
[capability matrix](../provider-capabilities.md) compares Codex with the other harnesses.

## Install

Install Codex with OpenAI's installer and check it runs in your application's environment:

```sh
curl -fsSL https://chatgpt.com/codex/install.sh | sh
codex --version
```

Use matching local archives for the 0.5.5 candidate. Once published, install the packages together.

```sh
npm install @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-codex@0.5.5
```

To work from source, use a built checkout of this repository or its matching local archives, as
[getting started](../getting-started.md#2-install-a-harness-and-its-provider) describes.

The provider uses `binaryPath` when you give an absolute path, and otherwise the first executable `codex` on the
child's `PATH`. It reads the version Codex reports when it starts and runs any version. The tests are recorded
against Codex 0.167.2 and 0.172.0; a newer release adds a `compatibilityAdvisory` to readiness, and anything Codex
adds that the provider does not know becomes an `unknown` item that keeps everything Codex sent.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import { createCodexProviderDriver } from '@agen-ai/provider-codex/node';

const instanceId = parseAgentInstanceId('codex');
const host = await createAgentHost({
  drivers: [createCodexProviderDriver()],
  instances: [{ providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
});
```

By default Codex inherits your application's environment unchanged, so it finds its own login and configuration.
Codex, and every command it runs, can read that environment; pass an explicit `env` if your process holds
unrelated secrets.

## Sign in

For Docker, [choose the appropriate route](../../examples/sandbox/authentication.md).
The CLI task example takes an OpenAI key. A separate Linux x64 test signs in with ChatGPT
by device code inside a fresh guest and verifies the same account across later guests.

### API key

```ts
driverConfiguration: { credentials: { apiKey: process.env.OPENAI_API_KEY! } }
```

By default the key goes to Codex in `OPENAI_API_KEY`, and the provider signs in through Codex's own API-key login with
Codex's in-memory credential store, so the key never replaces a login saved in Codex's home. An `OPENAI_BASE_URL`
in the environment becomes Codex's `openai_base_url`. `getAuthentication` reports method `api_key` once Codex has
accepted the key. Login flows and sign-out are unavailable on this route.

Set `apiKeyDelivery: 'stdio-only'` on the driver to use only the ephemeral login request.
Omit competing credential variables from an explicit `env`. Trust the process spawner,
which can read stdin. The ordinary driver still allows custom destinations.

### The logged-in harness

With the default `credentials: 'harness-login'`, Codex uses whatever login its home holds, usually a ChatGPT account
from `codex login`. The provider reads it through Codex's own `account/read`: `getAuthentication` reports method
`harness_login` with the ChatGPT plan as the label (never an email), or `unauthenticated` with reason
`codex_login_required`.

To sign in from your application, start one of Codex's two logins:

| Flow | What Codex does | What you show |
| --- | --- | --- |
| `browser` | Starts its ChatGPT login and listens for the browser's redirect on its own local callback. | The `browser` interaction's URL. |
| `device_code` | Starts its ChatGPT device-code login. | The verification URL and user code. |

The provider confirms a success by reading the account back in a fresh Codex process. `cancel` sends Codex's own
`account/login/cancel`. The `terminal` flow is not offered. See [Getting started](../getting-started.md#3-sign-in)
for the host code.

### Where the login lives

Codex keeps its login in its home, `CODEX_HOME` (default `~/.codex`): in `auth.json` or in the operating system's
credential store, as Codex's own configuration decides. Set `homePath` to give an instance its own `CODEX_HOME`; the
provider never rewrites `HOME`. The ordinary driver can use `sessionHome` to give each session its own home.

### Sign-out

`signOut` sends Codex's own `account/logout`, the same as `codex logout`. It removes the login from that Codex home.

### When the login changes during a session

A completed login or sign-out makes every instance on that Codex home follow Codex's new account (readiness, the
configuration catalog, quota and environment snapshots). Ordinary sessions keep running.
Verified sessions check the account again before sending work. A login started from the SDK
replaces the login stored in that home, as `codex login` would.

## Verify the account and selection

The [0.5.4 walkthrough](../../UPGRADING-TO-0.5.4.md#approve-a-session) shows how to bind one
session to a fresh account check and a specific model and reasoning effort. Before relying on
any new option, use a static named import of `CODEX_VERIFICATION_VERSION` from
`@agen-ai/provider-codex/node` and require `1`.

The ordinary driver lets you select `credentialDiscovery: 'declared-only'`,
`apiKeyDelivery: 'stdio-only'` and `turnSelectionEvidence: true` independently. Declared-only mode skips adapter
credential-store searches and reduces masking. Use a minimal environment and declare additional
secrets in `extraSecretValues`. Codex still reads its login and settings.

Both `createVerifiedCodexProvider` and `createCodexControlledProvider` check admission and enforce all three options. Trust
the executable, spawner, home and synchronous host callbacks. Verified ChatGPT requires both
user and workspace evidence. A matching plan alone is insufficient. Verified keys require the
built-in provider at exactly `https://api.openai.com/v1` before key delivery. Profiles, custom
endpoints and missing route evidence can prevent verification.

After materializing the driver, call the factory’s `discover` with the instance ID and
real project directory. Approve a concrete model and an effort from its own menu and keep the binding in memory for that
session. Stop on an unavailable result. A detected account or menu change before dispatch
prevents the task write. Never fall back automatically.

Selection evidence replaces the ordinary `turn/completed` attachment. Retain the full
`turn.completed` output through `onOutput` and [parse it offline](../../UPGRADING-TO-0.5.4.md#read-a-saved-terminal).
A successful turn can still have a mismatch, reroute, conflict or missing observation.
The report describes the primary turn's native settings. Backend routing and billing remain unknown.

## Approve a single Local Task

Use `createCodexControlledProvider` from `@agen-ai/provider-codex/node` when a
caller needs to choose permissions, tier or collaboration alongside a model and
effort. The [one-launch walkthrough](../../packages/provider-codex/README.md#approve-one-codex-launch)
covers preparation, scoped consent and cleanup. Check the [evidence table](../native-controls.md#codex)
before requiring a value. A confirmed model at opening says nothing about an effort
that takes effect only on the turn. A missing explicit tier stops input.

For a new read-only session, choose an offered dispatch model and effort,
`access: { kind: 'sandbox', mode: 'read-only' }` and `approvalPolicy: 'on-request'`.
Keep native approval handling active. To select a named tier, use
`serviceTier: { kind: 'listed', id }` from that model's list. Choose
`{ kind: 'standard' }` only when the list includes `default`. Omit the field to
inherit. Discovery checks the server's speed settings. Older servers can use
`fast_mode` for both Fast and Ultrafast. A Plan preset can constrain the effort.
Refused launches require a new discovery and approval.

After disposal, read `launch.receipt()` and use `parseCodexControlReceipt`
from the package root for offline replay. Keep the host's consent record separate
from the receipt. The existing `codex.turn_selection.v1` reader is unchanged.

### Choose a named permission profile

For a built-in profile, select an offered `:read-only` or `:workspace` ID with
`access: { kind: 'profile', id }`. For a custom name, choose the exact row from
`menu.permissionProfileAliases` and use `access: { kind: 'profile', ...row }`.
The row includes the ID and its direct built-in parent. Only an optional description
can accompany `extends`. One enabled user or system layer must own the declaration
and every origin. Project layers disqualify it. Workspace profiles also require
existing trust for the exact directory. The driver never inherits a custom name.

The driver sends only the ID in `permissions` at opening and on the first turn.
It checks the returned name, parent, roots and network scope before input.
Codex control receipt revision 3 records the parent. Revision 2 and untagged records
remain readable with their original restrictions.

### Choose preferences for one Task

Select from the dispatch model's `preferences`, `menu.webSearchModes` and the
active mode's `menu.tools.default` or `menu.tools.plan`. The
[example](../../examples/native-controls/codex.ts) checks each choice and
requires the selected thread flags before sending input. A disabled flag still
requires an explicit `false`. Leave a setting out to preserve the native default.

The picker lacks some [model metadata](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/protocol/src/openai_models.rs#L447-L516).
For positive shell selection, verbosity or a summary other than `none`, give the
factory a synchronous `readModelCatalog({ instanceId, workingDirectory, route, version })`.
Return the private JSON string from an approved [debug models invocation](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/cli/src/main.rs#L2331-L2372)
on that exact binary, home, account, route and configuration. Bind the source and
revision to `readAuthority`. Keep the snapshot private and stable through dispatch.
Acquiring it can contact the service or fall back to cached or bundled data.
Omit the reader if you cannot establish the origin or keep credentials isolated.
Do not copy an API key into a new environment to populate this menu.

The SDK compares the dispatch slug, effort list, default and input modalities.
Only a matching eligible row can add choices. It checks selected shell, viewer
and image generation flags on the [opened thread](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/catalog_processor.rs#L376-L449)
and again before input. This verifies configuration. Keep tool availability,
actual use and billing separate. The primary turn may report its own summary.
A silent turn leaves it unconfirmed. Revision 2 receipts preserve these distinctions.
The reader still accepts earlier untagged records.

### Open a fresh writable workspace

For either ChatGPT or an API key, create and isolate the directory before discovery.
Keep the home, executable, credentials, sources and canonical directory stable through cleanup.
Use a new discovery and approval for each workspace, even if a preview offered the same values.
For a writable run with human review, require the following selection alongside an offered
model and effort. If any choice is unavailable, stop the run.

```ts
const permissions = {
  access: { kind: 'sandbox', mode: 'workspace-write' },
  approvalPolicy: 'on-request',
  approvalsReviewer: 'user',
} as const;
```

When there is no exact trust grant, this choice needs a base-only configuration. An unrelated
trust entry grants nothing. An explicit untrusted decision stays in force. A project layer
(including a disabled one), unknown source, policy denial, extra writable root or network
access disqualifies this path. Keep any required additional filesystem isolation outside
the adapter. The native sandbox includes its usual temporary directories.

The local app-server uses its [process directory by default](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/core/src/config/mod.rs#L1729-L1745).
Sending that same directory in [thread/start](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/app-server/src/request_processors/thread_processor.rs#L1654-L1729)
can persist trust and reload project settings. The controlled driver omits that override for
the explicit writable sandbox. It verifies both opening directories, reported runtime roots,
permissions and sources before sending input. The turn keeps the approved directory.
No trust override or private-home edit is necessary. A replacement spawner must honor the
approved process directory. Codex [resolves an explicit sandbox independently of trust](https://github.com/openai/codex/blob/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs/config/src/config_toml.rs#L932-L955).

## Configuration

The ordinary driver offers `model`, `reasoning_effort`, `approval_policy`, `sandbox_mode`, `approvals_reviewer` and
`permission_profile`, read from the installed Codex. Every field starts at `codex-default`, which sends nothing and
keeps the user's own `config.toml` value or Codex's default. Read the options, then choose values when opening a
session:

```ts
const catalog = await host.listConfiguration(instanceId); // the options the installed Codex lists
const session = await host.openSession({ instanceId, cwd, configuration: { model: chosenModelOptionId } });
```

Each model option also carries that model's own efforts in `dependentOptions`: an entry for `reasoning_effort` with
Codex's descriptions, and the model's advertised default as `defaultOptionId` when the menu lists it. A picker can
show every model's efforts before a session, and the host opens `{ model, reasoning_effort }` with an effort only
that model lists. The `codex-default` model, and a model whose menu Codex does not report completely, carry no entry;
offer the `reasoning_effort` field's own options for them.
[Getting started](../getting-started.md#choose-a-model-and-its-effort) shows the code.

A selection rides on the next request that carries it, and Codex keeps a value on the thread once it accepted it.
An effort the session already set stays when the model changes, and the provider keeps sending it. In Codex 0.168.0
and later, Codex corrects an effort the new model lacks itself, against the thread's own refreshed catalog, and
leaves it as sent in the cases the `@agen-ai/provider-codex` README lists; earlier stable releases make no
correction. So when the user switches models, propose an effort from the new model's menu with the switch. Codex does not combine a permission profile with a sandbox mode, so
choosing both is refused before anything is sent.

## Permission modes and approvals

Codex's own permission settings are the `approval_policy`, `sandbox_mode` and `permission_profile` fields above.
Its prompts reach `onRequest` one at a time, with exactly the options Codex's own interface offers, in Codex's order:
command prompts offer every decision Codex lists (for example `accept`, `acceptForSession`, an exec-policy
amendment, `decline`, `cancel`), file-change prompts offer `accept`, `acceptForSession` and `cancel`, and MCP tool
approvals offer Allow, each remembered answer Codex lists, and Cancel. Answers Codex remembers itself are marked as
harness-managed remembrance; Codex decides what they cover. Returning `null` sends Codex's own cancel.

## Questions

Codex's `requestUserInput` questions and MCP elicitations become elicitation requests, answered in Codex's own reply
shapes. Each question is optional, as in Codex's own client, and a secret question is a sensitive field. The Agent
Protocol carries up to 16 fields and 100 choices per field; questions past that get Codex's own empty answer, with a
`codex_request_choices_limited` warning.

## Subagents

Codex's subagents appear as `collaboration.updated` nodes, nested as Codex nests them, with `collaboration_tool_call`
items. Their items, text and requests publish in the turn being read, attributed with the subagent's own thread,
turn and item ids. The only control is `inspect`, because Codex spawns and steers its subagents itself.

## Usage

One authoritative series, `codex-thread-usage`: the latest cumulative total of every thread in the session's tree,
so subagents are included. Context usage (`context.usage.updated`) comes from Codex's own token-usage reports against
the model's context window. ChatGPT accounts also report account quota from Codex's own rate-limit read; API-key
instances report quota as inapplicable.

## Resume, branching and steering

- **Resume:** sessions resume Codex's thread.
- **Branching:** a branch is Codex's own `thread/fork` through the chosen turn, leaving the source thread as it was.
- **Steering:** `steer` sends input to the active turn, with the same text, images and content references a run
  accepts.
- **Interrupt** uses Codex's own interruption. The `compact-context` operation asks Codex to compact the thread.
- **Plan mode:** a `plan` turn runs in Codex's own plan collaboration mode, and the provider returns the thread to its
  previous mode when the turn ends.

Which of these the running Codex offers is learned from Codex itself, never from its version.

## Images

Runs and steers accept up to 6 local PNG, JPEG or WebP images: 10 MiB each, 25 MiB in total, 6,000 pixels per side.
They reach Codex as `localImage` inputs. Codex also reports images it generates as generated resources.

## Platforms

macOS and Linux, on x64 and arm64 where OpenAI ships Codex, with Node.js 22 or newer. Windows is not supported.

## Limitations

- Ordinary model menus come from the first page of Codex's model list, read for `catalogWorkingDirectory`. A session whose
  working directory configures Codex differently, or a resumed thread, can run another model or effort than the
  catalog shows.
- Usage is one session total, not a total per subagent.
- Codex features the Agent Protocol cannot carry yet are not offered, among them review mode, audio input, realtime
  voice, thread goals, the user's own shell commands, MCP server OAuth logins and per-turn setting changes.
- Workspaces-managed integrations are unsupported.
- Ambient masking covers documented credential formats. The README's
  [documented limitations](../../packages/provider-codex/README.md#documented-limitations) list what is outside it.

The package README lists every known limitation.

## Troubleshooting

| Code | Cause | Fix |
| --- | --- | --- |
| `codex_login_required` | Codex's home holds no login on the logged-in route. | Run `codex login`, or start the `browser` or `device_code` flow. |
| `codex_api_key_refused` | Codex refused the configured key. | Check the key and its project. |
| `codex_account_unknown` | Codex's account read could not be verified. | Update Codex, or check its home. |
| `codex_login_in_progress` | Another login or sign-out is changing the same Codex home. | Wait for it, or cancel it. |
| `codex_app_server_request_timeout` | Codex did not answer within `limits.requestTimeoutMs`. | Check Codex's logs; raise the limit for slow machines. |
| `codex_plan_mode_unsupported` | The installed Codex lists no plan mode. | Update Codex, or run a `default` turn. |
| `codex_permission_profile_with_sandbox_mode` | A configuration chose both a permission profile and a sandbox mode. | Choose one. |
| `codex_image_input_unsupported` | The installed Codex cannot read the image input. | Update Codex, or send text. |

Every Codex process failure reaches `onDiagnostic` once, with the reason code, exit code or signal, the number of
stderr bytes and Codex's log directory (its `log_dir`, else `<CODEX_HOME>/log`), never Codex's output. To see
Codex's stderr while debugging, pass `stderr: 'inherit'` to `createCodexProviderDriver`. See
[troubleshooting](../troubleshooting.md) for codes shared by every provider.
