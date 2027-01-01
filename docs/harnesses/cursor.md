# Cursor

`@agen-ai/provider-cursor` runs Cursor's local agent through the SDK. Unlike the other harnesses, Cursor runs inside
your application's process: the provider loads the installed `@cursor/sdk`, detects its version and adapts to it.
Agents use their real working directory and load the project, user, team, MDM and plugin settings, and Cursor handles
its own hooks, tools, retries, sandbox defaults and optional Auto-review classifier.

The [package README](../../packages/provider-cursor/README.md) is the full reference. The
[capability matrix](../provider-capabilities.md) compares Cursor with the other harnesses.

## Install

Install Cursor's SDK beside the provider. Use the same version of every AgenAI package.

Use matching local archives for the 0.5.5 candidate. Once published, install the packages together.

```sh
npm install @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-cursor@0.5.5 @cursor/sdk
```

Version `0.5.1` adds the `credentialDiscovery` option and `cursor.run_selection.v1` attachment.
Check the [root exports before
creating the driver](../../packages/provider-cursor/README.md#before-creating-a-driver). An older
driver may silently ignore the option and read stores during startup.

The provider declares `@cursor/sdk` as a peer dependency (`>=1.4.2`) and loads it when an instance materializes. The
tests are recorded against Cursor SDK 1.4.2 and 1.5.2, which need Node.js 22.13 or newer; a newer release is accepted
with a compatibility advisory. Cursor SDK 1.4.2's declarations may need `skipLibCheck` in projects that use
`exactOptionalPropertyTypes`.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { CURSOR_PROVIDER_KEY } from '@agen-ai/provider-cursor';
import { createCursorProviderDriver } from '@agen-ai/provider-cursor/node';

const instanceId = parseAgentInstanceId('cursor');
const host = await createAgentHost({
  drivers: [createCursorProviderDriver()],
  instances: [{ providerKey: CURSOR_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
});
```

Cursor uses your application's process environment.

## Sign in

The [sandbox command-line example](../../examples/sandbox/cursor/README.md) takes a Cursor
user API key. The browser login here belongs to the local SDK. Keep these two stores separate.

### API key

Cursor instances take no per-instance configuration, so the key is a driver option:

```ts
createCursorProviderDriver({ credentials: { apiKey: process.env.CURSOR_API_KEY! } })
```

An explicit key is passed to Cursor as its `apiKey` option. `getAuthentication` reports method `api_key`. Login and
sign-out are unavailable on this route.

### The logged-in harness

With the default `credentials: 'harness-login'`, Cursor's SDK resolves its key itself: from its environment
variables, or from the browser login stored by `Cursor.auth.login()`. Which variables it reads depends on the
installed SDK version. Readiness reports `authVariable` and `authSource` when known. Check for
undetermined routes before assuming a stored login. The package README lists the rules by release.

To sign in from your application, start Cursor's browser login:

| Flow | What Cursor does | What you show |
| --- | --- | --- |
| `browser` | Opens Cursor's login page, waits for completion, then mints and saves a key in its SDK store. | The `browser` interaction's URL. |

The provider cancels a pending login poll at the attempt's deadline. The attempt's own SDK response decides its
result. Cursor's IDE and CLI accounts have their own login flows; the SDK login is separate from them.

### Where the login lives

Cursor's SDK stores the browser login in its auth store, `~/.cursor/sdk/auth.json`. Browser logins and sign-outs are
serialized across instances that use the same auth path. The provider has no per-instance home option.

### Sign-out

`signOut` uses Cursor's own SDK logout for the instance's confirmed account. A confirmed signed-out state returns
`completed`; an unconfirmed one returns `accepted`. A refused logout returns its own error.

### When the login changes during a session

A separate client that signs in can change the account while an attempt here reports cancellation or refusal; the
provider reads Cursor's status, including expiry, rather than assuming. The host lets sessions that are already
running continue.

## Configuration

The catalog offers `model`, its parameters (`model-param.<id>`) and `auto-review`. `cursor-default` selects Cursor's
Auto model when it appears in the model catalog; when it does not, readiness reports `cursor_model_required` and lists
the available model ids. Choose a model and its parameters in the same opening request, because Cursor validates the
combination before it opens the session. After the first turn, changes apply through Cursor's native resume of the
same conversation.

Each model option also carries that model's own values in `dependentOptions`: an entry for every `model-param.<id>`
field, with the value the model's default variant sets as `defaultOptionId` when there is one. A model without a
parameter lists only `cursor-default` for it. Before a session, each parameter field offers every model's values
together, so show the chosen model's entry instead; the host refuses a value the chosen model does not list. The
`cursor-default` model, whose model Cursor picks, and a model Cursor lists without a parameter list carry no
entries; offer the fields' own options for them. Cursor still validates combinations of parameters within one model.
A model change in a session clears every parameter selection, even a value the new model also lists, so choose the
new model's parameters from its menu after the switch.
[Getting started](../getting-started.md#choose-a-model-and-its-effort) shows the code.

You can add native MCP servers (`mcpServers`), supply Cursor's native MCP authorization callback
(`onMcpAuthRequest`) and a native local agent store (`agentStore`). These add to Cursor's own setting sources, which
load by default.

## Approve one Local run

Use [the controlled driver](../../packages/provider-cursor/README.md#approve-one-local-run)
when you need to approve one complete variant and inspect the native send. Give
`createCursorControlledProvider` a dedicated SDK login or an explicit key and a
host-controlled authority revision. An optional positive safe integer `cursorTeamId` applies
to both discovery and creation.
Choose one complete advertised variant, including explicit Max when required.
Auto and routing aliases are unavailable for this flow. Repeated descriptive aliases are
never launch choices. An alias that collides with a canonical ID blocks discovery.

For example, if the catalog offers standard/slow, standard/fast and extended/slow,
a request for extended/fast fails before Cursor creates an agent. To require a
pre-input model report, pass `requireBeforeInput: ['model']`. Missing proof stops
the Task. Tool filters, source lists, shell sandbox, retries, Auto-review and Plan
are native options. The [evidence table](../native-controls.md#cursor-local)
explains what their receipts can establish.

Keep `launch.approval` private. Use `launch.configuration` with the host and
`launch.interactionMode` on the Task. After closing and disposing, check
`launch.receipt()` and use `parseCursorControlReceipt` for offline replay.
A cleanup failure can outlive a successful run.

### Limits, cancellation and structured Tasks

Use [run options](../../packages/provider-cursor/README.md#approve-run-options)
from `menu.runOptions` on a new controlled run. Set positive integer
`selection.maxSteps` or `selection.maxOutputTokens` for post-call main-loop limits.
Allow for overshoot, reconnects, child usage and possible account refusal.
`selection.abortOnCancel: true` sends the owned signal. Always drain and close.
If handoff is uncertain, reconcile the original agent before deciding what to do.

For a separately approved structured Task, select a concrete eligible model and
supply `output` to preparation and the turn. Use only a successful, correlated
`RunResult.structuredOutput` validated against the original schema.

## Permission modes and approvals

The ordinary driver leaves decisions with Cursor. For one controlled run, configure
`onToolApproval` and explicitly select `toolApproval: 'host'`. The private callback
receives selected shell, file and MCP operations. The native SDK chooses which
calls to present. Follow the [private request contract](../../packages/provider-cursor/README.md#handle-private-requests).
Return the exact request ID and honor cancellation. Decline when unknown child
scope cannot meet your policy.

## Questions

Ordinary questions have no public response channel. Configure `onMcpElicitation`
and select `mcpElicitation: 'host'` for private MCP URL challenges. This is separate
from `onMcpAuthRequest`. Accepting a completed challenge can retry the tool.

## Subagents

Cursor's subagents appear as observed `collaboration.updated` nodes, which applications can `inspect`. Child
transcript deltas stream beside the tool items, and child plans and media link to their tools. A background child
stays awaiting its outcome until Cursor reports it; when Cursor ends a run without an individual child outcome, the
node stays `waiting` with a `cursor_subagent_outcome_unknown` warning.

## Usage

The authoritative view, `cursor-run`, counts each cumulative run result once. Descendant and auxiliary inclusion are
unknown, so reported tokens are lower bounds, and the provider does not estimate missing counts. Detail views
(`cursor-native-turn`, `cursor-compaction`) are alternate views of the same activity, never added to it.

## Resume, branching and steering

- **Resume:** conversation bindings resume, including through a new instance.
- **Branching:** unsupported.
- **Steering:** a steer reports delivery after Cursor acknowledges it, and appends a follow-up message after native
  model work. Cursor may queue the follow-up with delivery still uncertain.
- **Session operations:** summarize, reload, archive, unarchive and delete, when the installed SDK offers each method.
  Delete permanently removes the local conversation, its runs and checkpoints, and asks for confirmation.
- **Compaction:** Cursor compacts automatically, and manual compaction returns Cursor's summary.

## Images

Local turns accept text, base64 images and verified local image files. You can send up to four PNG, JPEG or WebP
images with a combined limit of 768,000 bytes. The per-image limit is also 768,000 bytes.

## Platforms

macOS and Linux, with Node.js 22.13 or newer for the recorded SDK releases. Windows is not supported.

## Limitations

- Public approval and question events have no response channel. Selected private callbacks use the factory handlers.
- Branching is unavailable. Structured output requires the controlled route and an eligible peer and model.
- A background subagent can stay open when Cursor reports no individual outcome for it.
- An in-memory checkpoint fallback keeps the turn's outcome but warns that resumption after process exit is
  unconfirmed.
- Ambient masking covers supported store formats. With `credentialDiscovery: 'declared-only'`, the adapter
  skips store reads and learned login keys. Native settings and SDK access are unchanged. Unseen secrets
  can appear in output. See the [masking rules](../../packages/provider-cursor/README.md#credential-masking).

## Troubleshooting

| Code | Cause | Fix |
| --- | --- | --- |
| `cursor_sdk_not_installed` | `@cursor/sdk` cannot be loaded. | Install it beside the provider. |
| `cursor_sdk_authentication_failed` | Cursor refused the key or login. | Sign in again, or check the key. |
| `cursor_model_required` | Cursor's catalog has no Auto model for `cursor-default`. | Choose a model id from `diagnostics.data.modelOptions`. |
| `cursor_login_unavailable` | The installed SDK offers no browser login. | Update `@cursor/sdk`, or use an API key. |
| `cursor_credential_discovery_timeout` | Reading the credentials Cursor can resolve did not finish in a turn. | Declare backend-only values through `extraSecretValues`. |
| `cursor_subagent_outcome_unknown` | Cursor ended a run without a child's outcome. | Nothing to fix; the node stays open. |
| `cursor_sdk_rate_limited` | Cursor reported a rate limit. | Retry after the error's `notBefore`, when given. |

Cursor runs in-process, so there is no harness stderr to inherit. `onDiagnostic` receives content-free reason
codes, and a process guard recognizes Cursor's own asynchronous failures while passing unrelated rejections to Node.
See [troubleshooting](../troubleshooting.md) for codes shared by every provider.
