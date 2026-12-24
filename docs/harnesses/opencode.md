# OpenCode

`@agen-ai/provider-opencode` runs OpenCode through the SDK. It starts `opencode serve`, or attaches to a server you
run, and talks to it over OpenCode's HTTP API and event stream. OpenCode runs as shipped: its own tools, agents,
plugins, MCP servers, permissions, logins and self-updater stay exactly as OpenCode configures them.

The [package README](../../packages/provider-opencode/README.md) is the full reference. The
[capability matrix](../provider-capabilities.md) compares OpenCode with the other harnesses.

## Install

Install OpenCode with its own installer and check it runs in your application's environment:

```sh
curl -fsSL https://opencode.ai/v2/install | bash
opencode --version
```

Use matching local archives for the 0.5.3 candidate. Once published, install the packages together.

```sh
npm install @agen-ai/agent-host@0.5.3 @agen-ai/agent-protocol@0.5.3 @agen-ai/provider-opencode@0.5.3
```

To work from source, use a built checkout of this repository or its matching local archives, as
[getting started](../getting-started.md#2-install-a-harness-and-its-provider) describes.

The provider uses `binaryPath` when you give one, and otherwise the first executable `opencode` on the child's
`PATH`. It reads the installed version at run time (`opencode --version` for readiness, `GET /api/info` from each
server) and runs any version; it speaks OpenCode's 2.x HTTP API. The tests are recorded against OpenCode 2.2.5,
and a newer version adds a readiness advisory. Optional features (fork, revert, usage limits) are found from the server's own OpenAPI document,
never from a version number.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { OPENCODE_PROVIDER_KEY } from '@agen-ai/provider-opencode';
import { createOpenCodeProviderDriver } from '@agen-ai/provider-opencode/node';

const instanceId = parseAgentInstanceId('opencode');
const host = await createAgentHost({
  drivers: [createOpenCodeProviderDriver()],
  instances: [{ providerKey: OPENCODE_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
});
```

`server` chooses how OpenCode runs. `{ kind: 'spawn' }` (the default) starts one loopback `opencode serve` per
session in the session's directory, with a fresh random password, and stops it when the session closes.
`{ kind: 'attach', url, password? }` uses a server you run and never stop. A spawned server receives your
environment (or `env`) plus any `providerEnv`, and every tool, plugin and MCP server OpenCode runs can read it.

## Sign in

The [sandbox example](../../examples/sandbox/opencode/README.md) takes a key for the selected
provider and model. Use the local integration for native sign-in. Leave its account database,
history and permissions on that machine.

OpenCode keeps every credential itself, for each model provider it can use.

### API key

```ts
driverConfiguration: { credentials: { providerEnv: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY! } } }
```

`providerEnv` adds variables to the spawned server's environment under the names OpenCode reads, for example
`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, or `OPENCODE_API_KEY`
for OpenCode Zen and Go. OpenCode's provider catalog (`opencode models`) lists the names. `getAuthentication`
reports method `api_key`. An instance on `providerEnv` offers no sign-out, because the key belongs to your
application. Attach mode refuses `credentials`, because the server you run already has its own.

### The logged-in harness

With the default `credentials: 'harness-login'`, OpenCode uses the accounts it already saved with
`opencode auth login` or `/connect`. `getAuthentication` reports method `harness_login` with OpenCode's account
label when a single saved account matches. After a login, the instance follows the exact selected
integration and credential. Otherwise, it uses the configured or default model's integration.
Ambiguous saved accounts can yield `unknown`. Free models can be ready in an empty home, so
readiness alone cannot establish account identity or which account will be billed.

To sign in from your application, start one of OpenCode's own provider logins:

| Flow | What OpenCode does | What you show |
| --- | --- | --- |
| `browser` | Starts the OAuth login of a model provider and gives an authorization URL. | The `browser` interaction's URL. |
| `device_code` | Starts a device-code OAuth login. | The verification URL and code. |

Only OAuth methods that finish without typing into OpenCode are offered. Key, form, pasted-code and command methods
are finished with `opencode auth login` or `/connect`. Use `host.listAuthenticationMethods(instanceId)`
and pass the selected `{ flow, methodId }` to `host.startAuthentication`. The provider checks
the live catalog before starting. Completion requires successful OAuth and a single new
matching account. Avoid concurrent account changes by other clients during login.

### Where the login lives

A spawned OpenCode keeps its accounts in its data directory, `$XDG_DATA_HOME/opencode`, else
`~/.local/share/opencode` (including its native database on v2). Set `homePath` to give an instance its own home: it becomes `HOME`, and
inherited `XDG_*` directories are dropped so OpenCode derives its own. With an attached server, the store is that
server's.

### Sign-out

`signOut` removes at most one saved credential using OpenCode's API. It targets the credential
selected by login. Without a selection, it checks the configured or default model's integration
and refuses to guess between multiple accounts. Use `opencode auth logout` to choose manually.

Repeated requests on the same instance share the pending sign-out. A different instance can join if
it already participated in that removal or its login identifies the same integration, credential ID
and method. A new sign-out fails if the method is missing or conflicts with the login.

If a removal returns `accepted`, retry on the original instance or an unbound instance on the same
store. Once another instance confirms removal, your next sign-out returns that result without
removing another account. This also applies to cleanup during host disposal. A successful new login
on your own instance makes that login the target of its next sign-out.

If the ID is still present with a changed or missing method, the retry returns `accepted` and keeps
the store reserved without sending another removal. Inspect the account in OpenCode. If you choose
to remove it with `opencode auth logout`, call `signOut` again to confirm it is gone. The SDK cannot
distinguish a replacement that reuses the same integration, ID and method.

### When the login changes during a session

Logins and sign-outs are serialized per OpenCode auth store across every instance in the process. When a native
login attempt ends, even if OpenCode saved credentials the SDK cannot identify, every instance on that store
refreshes its account and model information on the next read. Only a confirmed login sets a new sign-out
target. After sign-out, earlier lookups cannot restore a stale sign-in.
The host lets sessions that are already running continue.

## Configuration

`listConfiguration` returns three fields from OpenCode's own catalog: `agent`, `model` and `variant`. Each starts
with `opencode-default`, which leaves the choice to OpenCode's own configuration, followed by the options OpenCode
lists, at most 100 per field. Choose them when opening a session:

```ts
const session = await host.openSession({ instanceId, cwd, configuration: { model: chosenModelOptionId } });
```

Each model option also carries that model's own variants in `dependentOptions`: an entry for `variant`, where an
entry with only `opencode-default` means the model has no variants. OpenCode reports no default variant per model, so
entries carry no `defaultOptionId`. A picker can show every model's variants before a session, and the host opens
`{ model, variant }` with a variant only that model lists. The `opencode-default` model, and a model whose variant
list OpenCode does not report completely, carry no entry; offer the `variant` field's own options for them.

Every write of the session's model checks the variant it would carry against that model's variants as the session's
OpenCode server lists them. A variant the model lacks is not sent: the model is written with OpenCode's `default`
variant, so OpenCode applies its own, and the write reports `opencode_variant_not_sent`. For the application's own
choice that warning comes once per session, model and variant, the first time a selection's result or a turn hands
it over; later writes that leave the same variant out for the same model do not repeat it. Its message names the
model and variant only by option IDs the catalog publishes and the display policy permits, and in generic words
otherwise. The
selection itself stays, so the catalog keeps showing it whatever OpenCode holds, and switching back to a model that
lists it writes it again if OpenCode does not already hold that pair.

A plan turn's end and close put the session's settings back the same way: a variant the model no longer lists is left
out of the write, reported with `opencode_variant_not_sent`, while whether the put-back itself succeeded is reported
as before, for example `opencode_plan_mode_not_restored` or `opencode_settings_not_restored` when OpenCode refuses it.

Selecting a different variant that the target model's current list lacks, when the selection checks it, fails with
`opencode_variant_not_offered` and writes nothing. Selecting the current variant again while the model lacks it
completes without a write; where the model lists it, the pair is written if OpenCode holds a different one.
Where the model's list is unknown, the variant is written as before. Proposing a variant from the new model's menu
with the switch, or `opencode-default` to let OpenCode choose, still gives the user the clearest result.
[Getting started](../getting-started.md#choose-a-model-and-its-effort) shows the code.

## Permission modes and approvals

OpenCode's permissions are its own configuration; the `agent` field selects among OpenCode's agents. A permission
prompt offers OpenCode's own replies, "Allow once", "Always allow" and "Reject" (`once`, `always`, `reject`), and
OpenCode keeps an `always` answer itself. A plan turn (`interactionMode: 'plan'`) runs with OpenCode's own `plan`
agent, and the session gets its previous agent back when the turn ends.

## Questions

An OpenCode form becomes an elicitation request with OpenCode's title, message and fields, keeping each field's
optionality and answer type. A form with more than 16 fields gives required fields the first 15 slots and reserves the
last for an "Additional answers (JSON object)" field, which the provider checks against the native form before
sending. Canceling a form uses OpenCode's form cancel.

## Subagents

OpenCode's child sessions become `collaboration.updated` nodes. Everything a subagent does is published as its own
items in the running turn, attributed with its OpenCode session. A running subagent can be steered (OpenCode's own
steer delivery into its inbox) and stopped (OpenCode's interrupt); OpenCode lets an application neither start nor
close a subagent of its own.

## Usage

One authoritative view, `opencode-session-tree-bound`: a lower bound that includes child sessions. An interrupted
turn still reports what OpenCode had counted. Account quota reports OpenCode Go usage with `OPENCODE_API_KEY`, and
otherwise the usage limits of the OpenCode Console workspace OpenCode is signed in to.

## Resume, branching and steering

- **Resume:** sessions resume, and a resumed session finds its existing subagents.
- **Branching:** `branch` through a turn is OpenCode's own fork, refused when the server does not publish the route.
- **Steering:** OpenCode's own steer delivery into the running turn, taking what a prompt takes; it is `delivered`
  once OpenCode delivers it into that execution.
- **Revert:** the `revert-last-turn`, `undo-revert` and `keep-revert` operations use OpenCode's own revert.
- **Compaction:** `compact-session` runs OpenCode's own compaction; OpenCode also compacts on its own.

## Images

Up to 6 local PNG, JPEG or WebP files per turn or steer: 3,932,160 bytes each, 23,592,960 in total, 2,000 pixels per
side and 4 megapixels. A turn with images fails with `opencode_image_input_unadvertised` when the session's model
lists no image input.

## Platforms

macOS and Linux with Node.js 22 or newer, and an OpenCode that serves the 2.x HTTP API. Windows is not supported.

## Limitations

- At most 100 options per configuration field.
- Logins that need typing into OpenCode are not offered, and sign-out targets one credential.
- A spawned `opencode serve` runs in its own process group and survives an application killed without disposing the
  provider: dispose the host on `SIGINT` and `SIGTERM`, and prefer attach mode for long-lived servers.
- OpenCode's terminals, its TUI, session deletion, user shell commands and managing remembered approvals are outside
  what the Agent Protocol carries.
- Credential masking covers the formats OpenCode and the tools it uses write and document; the README's
  [documented limitations](../../packages/provider-opencode/README.md#documented-limitations) list what is outside it.

## Troubleshooting

| Code | Cause | Fix |
| --- | --- | --- |
| `opencode_version_unreported` | `opencode --version` failed, timed out or printed no version. | Readiness stays `ready`; check the installation if sessions fail. |
| `opencode_login_in_progress` | Another login owns the same auth store. | Wait for it, or cancel it. |
| `opencode_sign_out_in_progress` | A sign-out owns this store and the request cannot join it. | Finish the original sign-out and try again. |
| `opencode_sign_out_account_ambiguous` | Several credentials could be removed. | Choose explicitly in `opencode auth logout`. |
| `opencode_sign_out_integration_undetermined` | OpenCode's configuration names no model whose integration the provider can tell. | Run `opencode auth logout`. |
| `opencode_sign_out_connection_unrecognized` | OpenCode still lists a connection of a kind the provider does not know. | Run `opencode auth logout`. |
| `opencode_image_input_unadvertised` | The session's model lists no image input. | Choose a model that accepts images. |
| `opencode_plan_agent_unrestorable` | A plan turn has no agent to give back afterwards. | Choose an `agent` for the session first. |
| `opencode_session_busy` | A turn, operation or selection is already running on the session. | Wait for it to finish. |

`onDiagnostic` receives one diagnostic per OpenCode failure, with the reason code, exit code or signal, stderr and
stdout byte counts and OpenCode's log directory (`$XDG_DATA_HOME/opencode/log`, else
`~/.local/share/opencode/log`), never OpenCode's output. Pass `stderr: 'inherit'` to see OpenCode's stderr, with the
instance's credentials replaced. See [troubleshooting](../troubleshooting.md) for codes shared by every provider.
