# @agen-ai/provider-cursor

Run Cursor's local agent in-process through the AgenAI Agents SDK on macOS or Linux.
Cursor SDK 1.4.2 and 1.5.2 are recorded; both require Node.js 22.13 or newer. The
provider loads the installed SDK on materialization, detects its version and
adapts to it. A release newer than 1.5.2 is accepted with a compatibility
advisory.

| Entry | Use |
| --- | --- |
| `@agen-ai/provider-cursor` | `CURSOR_PROVIDER_KEY`, `CURSOR_PROVIDER_DESCRIPTION`, `createCursorCapabilities`, configuration constants, `CURSOR_RUN_SELECTION_SOURCE`, `parseCursorRunSelection` and the `CursorRunSelection` type. Importing the root requires no Cursor SDK. |
| `@agen-ai/provider-cursor/node` | `createCursorProviderDriver`, `createCursorControlledProvider` and their options and diagnostics |
| `@agen-ai/provider-cursor/testing` | Recorded Cursor SDK runs and a scripted SDK module for offline tests |

## Before creating a driver

Version `0.5.1` adds credential discovery control and primary run evidence.
Install the same version of the host, protocol, runtime and provider used
below, with `@cursor/sdk` alongside them. Check the resolved versions in your
lockfile. Cursor SDK 1.4.2's declarations may require `skipLibCheck` with
`exactOptionalPropertyTypes`.

Resolve the root and `/node` from the same verified provider installation.
Before calling the factory, require the v1 source and parser exports shown
below. An older JavaScript driver can silently ignore `credentialDiscovery`
and read files during materialization, before readiness can report a problem.
If either export is missing, stop. Never retry with ambient discovery.
To test this guard, load the example against a legacy root missing those
exports and a factory spy. The named import must fail with zero factory calls.

## Approve one Local run

Import `createCursorControlledProvider` from `@agen-ai/provider-cursor/node` and
`parseCursorControlReceipt` from the package root. Use one private materialized
instance per proposal with `version: 1`, `readAuthority` and `readApproval`. The
authority revision must cover the account, store, team policy, environment,
backend, loader, shell helper and workspace. An optional positive integer
`cursorTeamId` sets the native `teamId` for both the catalog and agent creation. Controlled `checkReadiness()`
returns `cursor_control_discovery_required` without calling Cursor. Use `discover()`
for the workspace and team. A generic sign-in query cannot establish this authority.

1. Use an explicit `credentials: { apiKey }` or an existing SDK login in a dedicated
   process. The controlled driver uses declared-only credential discovery. For login,
   it checks authentication, stable file metadata and the absence of competing
   environment keys, mounted credentials and agent sockets. It checks the presence
   of the two default mount points without reading a key or connecting to a socket.
   Isolate changes of account in new processes because the SDK can cache credentials.
   Leave `CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON` unset. Local can consult it again
   independently of the approved model list.
2. Call `discover({ instanceId, workingDirectory })`. Choose a concrete model by
   canonical ID. Use the complete ordered `params` from one advertised variant.
   Omit parameters on a parameterized model only for an unambiguous default.
   If the row has `isMaxMode: true`, explicitly set `model.maxMode: true`.
   Omission, Boolean `false` and string `"false"` are distinct. Routing aliases
   and combinations assembled from separate variants cannot be approved.
3. Call `prepare({ discovery, sessionId, selection, expiresAtMs, requireBeforeInput })`.
   Only `model` has a possible pre-input report. Requiring it rejects a handle
   that does not report the approved model. After reviewing a ready proposal,
   keep `launch.approval` private and return it synchronously only for that
   scope while consent remains active. Open with `launch.configuration` on
   Agent Host or `launch.sessionConfiguration` with `onBindingCreated` on a
   direct adapter. Use the same session ID and `launch.interactionMode`.
4. Start one Task. The catalog and authority are checked again before creation
   and the first send. A changed selection needs a new launch. Close and dispose
   even on refusal. Check `launch.receipt()` for delivery, terminal result, field
   outcomes and cleanup independently. A stop-only handle cannot start a
   controlled run. A rejected executor release stays owed even if a later SDK
   disposal would return immediately. Retain the owner and isolate unresolved
   work. A matching `Run.agentId` confirms the first run claimed the reservation.
   If that ID is different, missing or unreadable, the driver checks the reservation
   on the agent it created. It cancels only a single verified running reservation.
   An unidentified reservation, ambiguous page or absent list method leaves cleanup owed.
   If a failed opening's cleanup retry overlaps instance disposal, both wait for
   the same reservation check and cancellation. A failed check or cancellation
   leaves the reservation available for a later cleanup attempt.
   Local can store a queued run and then reject `Agent.create` before returning
   a handle. In that case the Task was never sent, but disposal keeps reporting
   `cleanup_owed`. The driver cannot identify the reservation safely. Isolate
   the affected store and reconcile it with the store owner before reuse.
   The driver never guesses an ID, deletes records or retries creation.
   Never resend a Task to resolve a cleanup problem.

Use `tools` for the native built-in allowlist and `disallowedTools` for exclusions.
Omission inherits. An empty allowlist requests no built-ins. Cursor applies
exclusions last and expands groups such as `shell` and `mcp`. These preferences
apply to the primary agent. An observed initialization list can be partial and
cannot establish filter enforcement or child tool access. Selecting
`settingSources: []` leaves inline MCP and filesystem access independent.
Omission uses project, user, team, mdm and plugins.

Optional `sandboxEnabled`, `autoReview` and `enableAgentRetries` retain either
Boolean value. Enabling the shell sandbox requires a supported platform and
`sandboxReady: true` after the host has qualified its native helper and policy.
An option sent to Cursor cannot prove enforcement. `mode: 'plan'` selects the
native Plan send. The ordinary mode is `'agent'`. Check `menu.runOptions` before
requesting any of the following features. An unknown SDK or an unavailable
field keeps the original path available. Requesting an unavailable option
fails preparation.

### Approve run options

- Set `selection.maxSteps` (1–4,294,967,295) and/or `selection.maxOutputTokens`
  (1–9,007,199,254,740,991) to positive integers. The driver sends only those
  keys under `agent.send`'s `limits`. Provider queue and cleanup limits are
  separate. Cursor checks after main-loop model calls. The last call can
  overshoot and still finish normally. Reconnects can miss calls and children
  are outside the counters. Preserve partial output, usage, account refusals
  and `run_limit_reached`. Apply a separate spending policy.
- Set `selection.abortOnCancel: true` to pass the owner's run signal to
  `agent.send`. Cancellation before handoff sends nothing. Losing the handle
  after handoff leaves acceptance uncertain. A matching native `ABORT_ERR`
  after startup preserves already published text and available usage. Drain
  the reader and await disposal. If an aborted send lost its handle, an empty
  list cannot rule out a late executor. Keep cleanup owed until the original
  reservation reaches a terminal state and its executor is released. Retry
  cleanup only. Never replay a Task to recover a missing result.
- For a structured Task, choose an ID in `menu.runOptions.structuredOutputModels`
  and pass `output: { kind: 'json_schema', schema }` beside `selection` in
  `prepare`. Review `launch.readOutput?.()` privately and pass it as `output`
  on the one turn. The approved schema goes to `agent.send` as `outputSchema`.
  Only the original root `RunResult.structuredOutput` can supply a JSON result.
  Check terminal outcome, run identity and structured availability. Keep
  `structured_output_not_json` and `structured_output_schema_mismatch` errors.
  Never repair the text or assume children inherit the schema.

### Handle private requests

Supply `onToolApproval` or `onMcpElicitation` to the controlled factory and
select `toolApproval: 'host'` or `mcpElicitation: 'host'` respectively.
Only the selected callbacks reach `AgentOptions.local`. Cursor decides which
operations need approval. Omission preserves its ordinary behavior.

Each callback receives `(request, { requestId, scope, signal })`. Return the
same private `requestId` with `kind: 'approved'` or `kind: 'rejected'` for a
tool. A rejection can set `interrupt: true`. For an HTTPS URL challenge,
return the ID and `action: 'accept'`, `'decline'` or `'cancel'`. Accept only
after completing the interaction. Cursor may retry the challenged call.
MCP login and ordinary questions use different paths.

A callback can arrive before `agent.send` returns. Use the request ID even
when several requests share or omit a tool-call ID. Scope is `'unknown'`.
Decline if your policy requires root or child attribution. Keep the full
request private, including commands, paths, diffs and URLs. Honor the signal.
Revocation retires pending requests. Late replies, exceptions, malformed
decisions and unknown shapes cannot grant access. No raw request, response
or schema goes into the revision 2 receipt. Untagged receipts remain readable.

Without the send signal, an interrupt during `agent.send` waits for the returned handle's identity. If
`Run.agentId` is missing, unreadable or different from the created agent, the
driver returns `cursor_interrupt_unconfirmed` without calling that handle's
`cancel()`. It still reads the stream and result. Close reconciles the original
reservation on the creating agent.

If you supply `onMcpAuthRequest`, the request and your approval must both occur
during the original Task. The driver rechecks consent before forwarding approval.
Cursor can ask during `agent.send` and wait for the answer before returning a
`Run`. If your approval arrives before the driver checks the handle, Cursor
receives its default rejection immediately. A request that remains pending
until after the check can still be approved.

The driver stops forwarding new and pending approvals if `Run.agentId` contradicts
the bound agent, the Run or a primary initialization contradicts the approved
variant, or the driver cannot safely read that evidence. When you omit parameters,
the driver compares explicit claims with the advertised default without adding
parameters to the native call.

If the handle omits `Run.id`, the driver stops forwarding approvals immediately
because it cannot identify which initialization belongs to the run. If only
`Run.agentId` is absent, an initialization that names the created agent and the
same run can still block approvals. In either case the driver drains the run
and records the missing identity as ambiguous.

Cancellation also ends the approval window. If `Run.wait()` resolves, rejects
or throws, approvals stop immediately, even while the stream is still draining.
Cursor uses its default rejection for blocked approvals and expired or changed
consent. An explicit rejection still reaches Cursor.

If a transport error interrupts `agent.send` before Cursor returns a `Run`, the
receipt records an `uncertain` observation followed by a failed terminal outcome.
The failure leaves prompt delivery unknown. Check the original session before
considering another send.

`parseCursorControlReceipt` checks a serialized receipt without importing the SDK.
It preserves conflicts between the original handle, result and primary initialization
events. A primary initialization can disprove the selected variant even when both run
models are missing. It cannot confirm the variant by itself. Continue using
`parseCursorRunSelection` for the original v1 attachment.

## Choose credential discovery

Set `credentialDiscovery` once on `createCursorProviderDriver`. Keep
`driverConfiguration` empty. Invalid modes throw synchronously.

| Mode | What the adapter learns for display masking |
| --- | --- |
| `ambient` (default) | In-memory inputs plus SDK login and MCP OAuth stores, enabled project, user and plugin configuration, and browser login keys shared by ambient instances on the same auth path. |
| `declared-only` | Explicit API key, applicable inherited key values, inference proxy JWT, inline MCP credentials and `extraSecretValues`, under the [masking rules](#credential-masking). |

In `declared-only` the adapter skips credential-file reads, project enumeration,
plugin and MCP result rescans, and access to the login response's `apiKey`.
It neither sends nor receives learned login keys. An ambient instance can
still read the same stores independently. Both modes use path metadata to
coordinate sign-in and sign-out in the process.

Keep the worker's real home in production. Cursor, plugins and tools retain
their own filesystem, environment and network access. Cursor can still read
and write its login store. Native `settingSources` is independent. An empty
list still permits ambient auth-store reads.

**Unseen secrets can appear verbatim** in tool output, model text or logs.
Declare known additional values with `extraSecretValues`. If that coverage
is insufficient, withhold display, retention and grading until a trusted
redaction step has handled the output.

## Check a primary run

This example requires an existing SDK browser login, an unambiguous
[stored-login route](#authentication) and a catalog offering the requested
model and Fast setting. The host owns the instance. The example retains its
readiness check because the host exposes sign-in state separately. Read the
provider key from the trusted registration. Portable events omit it.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput, MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import {
  CURSOR_PROVIDER_KEY, CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection,
  type CursorRunSelection,
} from '@agen-ai/provider-cursor';
import { createCursorProviderDriver } from '@agen-ai/provider-cursor/node';

if (CURSOR_RUN_SELECTION_SOURCE !== 'cursor.run_selection.v1' ||
    typeof parseCursorRunSelection !== 'function') throw new Error('Unsupported Cursor provider');

const driver = createCursorProviderDriver({ credentialDiscovery: 'declared-only' });
const instanceId = parseAgentInstanceId('cursor-local');
const definition = { providerKey: driver.providerKey, instanceId, driverConfiguration: {} };
const probe: { check?: MaterializedAgentProviderInstance['checkReadiness'] } = {};
const host = await createAgentHost({
  instances: [definition],
  drivers: [{ ...driver, async materialize(input) {
    const instance = await driver.materialize(input);
    probe.check = () => instance.checkReadiness();
    return instance;
  } }],
});

try {
  const ready = await probe.check?.();
  const data = ready?.diagnostics.data;
  if (definition.providerKey !== CURSOR_PROVIDER_KEY || !ready || ready.diagnostics.truncated ||
      !data || typeof data !== 'object' || !('maskingMode' in data) || !('authSource' in data) ||
      data['maskingMode'] !== 'declared-only' || data['authSource'] !== 'stored_login' ||
      (ready.status !== 'ready' && ready.reason?.code !== 'cursor_model_required')) {
    throw new Error('Cursor admission failed');
  }

  const configuration = { model: 'tern-2', 'model-param.fast': 'false' };
  const session = await host.openSession({ instanceId, cwd: process.cwd(), configuration });
  const terminals: AgentProviderEventOutput[] = [];
  const turn = await session.run('Summarize the project.', {
    onOutput(output) {
      if (output.kind === 'event' && output.event.type === 'turn.completed') terminals.push(output);
    },
  });
  await session.close();
  const end = terminals[0];
  if (turn.outcome !== 'completed' || terminals.length !== 1 || !end ||
      end.event.sessionId !== session.sessionId || end.event.turnId !== turn.turnId ||
      end.evidence?.source !== CURSOR_RUN_SELECTION_SOURCE) throw new Error('Missing Cursor terminal');

  let report: CursorRunSelection;
  try { report = parseCursorRunSelection(end.evidence); }
  catch { throw new Error('Invalid Cursor evidence'); }
  if (report.kind !== 'reported' || report.model.id !== configuration.model ||
      !report.model.params?.some(p => p.id === 'fast' && p.value === configuration['model-param.fast'])) {
    throw new Error('Insufficient evidence for the requested selection');
  }
} finally {
  await host.dispose();
}
```

In both modes each ordinary prompt's `turn.completed` output carries
`cursor.run_selection.v1`, including failed and canceled turns. Manual
compaction is separate. Read the full attachment through `onOutput` or the
runtime's output iterator. `onEvent` sees the same portable events in the same
order, without the attachment. Full-output logs can now retain native agent,
run and request IDs, model IDs, parameter names and values, and max mode.
Keep only the comparison result when possible.

Pass `output.evidence` intact. The parser checks category, source, byte
counts, truncation and shape. It throws `TypeError` on invalid input.
`redacted: true` records runtime normalization and gives no guarantee
against unknown secrets. Parsing cannot authenticate a saved record.
The immutable result has three cases.

- `reported` binds the original send's handle to the agent, matches the run
  ID on its settled result and requires a request ID with no disagreement.
  The report's `source` is `handle`, `result` or `handle_and_result`. Both can
  reference the same model object. A consistent selection can differ from the request.
- `conflict` identifies a disagreement in agent, run, request or model.
  A matching initialization message can reveal a contradiction but cannot
  supply missing fields.
- `unavailable` gives a reason for insufficient, invalid, protected or
  oversized evidence. Neither failure case includes candidate values.

Wait for successful settlement before grading. Reject missing, foreign,
duplicate or malformed attachments and any missing or mismatched required
field. Compare any independently known native IDs as well. The example
requires only the exact model ID and the string `'false'`
for Fast. If policy requires max mode, compare `report.model.maxMode` to the
required boolean explicitly. Omission never means false. Keep observations
local to one turn. Queued follow-ups, children, usage and catalog defaults
cannot fill gaps. Even a match establishes only what the SDK reported for the
primary run. It cannot prove fresh catalog resolution or backend routing.

## Authentication

Discovery leaves account selection to Cursor. An explicit
`credentials: { apiKey }` takes precedence as the native `apiKey` option.
With the default `credentials: 'harness-login'`, inherited keys precede the
SDK browser login. Before 1.5.1 Cursor reads `CURSOR_API_KEY` exactly.
From 1.5.1 it tries `GROK_BUILD_API_KEY` then `CURSOR_API_KEY`, preferring a
nonblank exact match for each name, then the first nonblank case-insensitive
match. SDK 1.6.0 can next use a key file (including a default location),
`CURSOR_SERVICE_ACCOUNT_KEY`, the stored login and finally pod identity.

Call `checkReadiness()` on the current instance. Opt-in results include
`diagnostics.data.maskingMode` equal to `'declared-only'` even when unavailable.
Ambient results omit it. `authSource` describes the inferred route at
materialization (`api_key_option`, `environment` or `stored_login`).
`authVariable` names the selected environment key when known. An injected
`sdk` uses its `version` export or its own installed manifest when identifiable.
When version rules disagree, look for `authSourceUndetermined` or
`authVariableUndetermined`. For SDK versions from 1.6.0 and unknown versions,
`declared-only` reports `authSourceUndetermined` for an apparent stored login.
It never probes key files or sockets to decide. Ambient diagnostics retain
the earlier inference and can miss these alternate routes.

For browser-only use, start a dedicated worker with all credential overrides
excluded. Require fresh authenticated SDK status and unambiguous stored-login
readiness before dispatch, including after sign-in. On that route readiness
checks SDK status before listing models. Reject stale, changed or
uncertain routes. Recreate the instance if the key environment or auth path
changes. Neither readiness nor status identifies a particular account.
Cursor keeps the browser login in its SDK store, normally
`~/.cursor/sdk/auth.json`. IDE and CLI logins are separate.

With the stored-login route, the runtime browser login port publishes Cursor's
URL for the application to show. Cursor polls, mints, and saves the credential
using its own SDK store. The provider checks SDK status, backend and expiry
when present. Only ambient instances learn the returned key. Browser login
and sign-out serialize across both modes on the same canonical auth path.
The provider cancels a pending login poll at the attempt's `deadlineAt`.
The attempt's own SDK response decides its receipt. A separate client that
signs in can change the account state while this attempt reports cancellation
or refusal. Sign-out applies to the instance's confirmed SDK account. After
Cursor acknowledges sign-out, a confirmed signed-out state returns
`completed` and an unconfirmed state returns `accepted`. A refused logout
returns its own error. Readiness checks authentication and the native model
catalog.

## Settings and capabilities

- Agents use their real working directory. By default Cursor loads project,
  user, team, MDM and plugin settings. Callers can add native MCP servers
  and supply a local agent store and Cursor's native MCP authorization
  callback. Without a callback, Cursor applies its default. Cursor uses the
  application's process environment.
- Create and resume reapply the requested model, its parameters, Auto-review,
  and the caller's MCP servers. `cursor-default` selects Cursor Auto when it
  appears in the model catalog, including when Cursor advertises `default`
  with the `auto` alias. If Auto is absent, readiness reports
  `cursor_model_required` and lists available model IDs in
  `diagnostics.data.modelOptions`. The opening catalog offers each model and,
  in one `model-param.<id>` field per native parameter, the union of their
  parameter choices. Choose a model and its parameters in the same open
  request. Cursor validates the combination before it opens the session.
  Without Auto, `cursor-default` in the instance catalog prompts for a choice.
  The session catalog shows the selected model and its parameters. Cursor
  reserves the first run for the creating handle. Choose initial settings at
  open time. After the first turn, the provider applies changes through native
  resume on the same conversation. An explicit model change clears every
  parameter selection, including a value the new model also offers, so choose
  the new model's parameters after the switch.
- In both catalogs, each explicit model option carries `dependentOptions`: for
  every `model-param.<id>` field, the values that model accepts, with
  `cursor-default`. A model whose parameter list lacks a parameter offers only
  `cursor-default` for it. `defaultOptionId` is the value set by the model's
  one variant marked `isDefault`, when it sets that parameter once to one of
  the model's listed values. A value without a display name is labelled with
  the value itself, in its menus and in the flat field. These carry no menus:
  `cursor-default`, whose model Cursor picks; a model Cursor lists without a
  `parameters` array or with an unnamed parameter row; and a model whose ID is
  Auto's, repeated, or claimed by an earlier model's alias. A field's menu is
  left out when its values are missing, malformed or repeated, when its
  parameter is listed twice, or when a value is `cursor-default` or cannot be
  a protocol ID. Menus are admitted whole: a parameter with 100 values needs
  101 options with `cursor-default` and has no menu, a menu can fall outside
  the catalog's budget of 5,000 menu options, and the current model's menu is
  left out when its field no longer offers all of it. A menu is also left out
  when one of its labels holds a credential learned while the listing was
  built. Where a menu is absent, the published field's own options apply:
  before a session, the union, capped at 100. A host that checks openings with
  `safeParseAgentSessionConfigurationFor`, as `@agen-ai/agent-host` does,
  therefore refuses `claude-opus-4-6` with `effort` `xhigh`, which only other
  models offer. Cursor remains the validator for what menus cannot express:
  combinations of parameters within one model, for example `context=1m` with
  `fast=true`, max-mode variants, and parameters a variant sets without
  declaring them, such as `cyber`.
- This driver has no human approval or elicitation response port. Cursor
  handles its own hooks, tools, retries, sandbox defaults, and optional
  Auto-review classifier. The provider reports native MCP, tool and task
  activity. Applications can inspect observed subagent nodes.
- Local turns support text, base64 images and verified local image files.
  A steer reports delivery after Cursor acknowledges it and appends a
  follow-up message after native model work. The local SDK may omit the
  original prompt's append observation. Cursor may queue the follow-up with
  delivery still uncertain.
- Plan creation publishes Markdown. Native to-do updates replace the plan
  snapshot for their own subject, and an empty list clears it. Child updates
  carry the native task call ID and the child conversation ID when
  known. Child plans and native media artifacts link to their tools and child
  outcomes. A background child stays awaiting outcome until Cursor reports its
  own result. Child transcript deltas stream alongside tool items and keep
  assistant and reasoning text separate. On a child's text item, the
  `step:<n>` component of `providerRefs.itemId` records its initial position.
  When Cursor later supplies a different native position, the reference
  adds a `:native-step:<n>` annotation. Use that evidence to order the linked
  steps. The progress field accumulates bounded text in publication order.
- File changes carry Cursor's diff and the create, delete, rename or modify
  evidence it reports. An in-memory checkpoint fallback keeps the native turn
  outcome and emits a warning that resumption after process exit is unconfirmed.
  Compaction publishes the bounded summary and identifies trimmed-conversation
  fallback. Manual compaction returns Cursor's summary as its `outputText`,
  which holds up to 4,000 characters where the item's summary holds 2,000;
  after a trimmed-conversation fallback it returns Cursor's notice instead, and
  when Cursor completes without returning a summary it returns a short notice
  saying so.
- The idle-session catalog exposes summarize, reload, archive, unarchive and
  delete when the installed SDK offers each method. Archive retains runs and
  checkpoints. Delete permanently removes the local conversation, recorded
  runs, run events and checkpoints, and requires confirmation. Cursor refuses
  deletion while a native run is active. A caller's abort ends its own wait at
  once: an operation Cursor already has reports `accepted`, one never sent
  reports `canceled`, and the session stays busy until Cursor settles it.
- Usage counts a cumulative run result once. Delta and stream totals are
  alternate views of the same activity. Descendant and auxiliary inclusion
  remain unknown, so reported tokens are lower bounds. The provider does not
  estimate missing token counts. Manual compaction enters no SDK turn, so its
  run's usage is published before it returns, in the `cursor-compaction`
  detail view under its own model-call scope.

## Display and diagnostics

Native assistant and reasoning text passes through to protocol deltas. Structured
fields follow the protocol's canonical form and size limits. The display guard
replaces exact values, even across chunks, before an optional `displayPolicy`
sees them. [Credential masking](#credential-masking) lists the values it learns
and what it cannot learn.

<a id="partial-value-rule"></a>**The partial-value rule.** The guard checks every native string, including command summaries, Task titles
and objectives, catalog labels, warnings and artifact text. Each public
field or stream has its own view. Both views replace whole credentials.
A prefix followed by diverging text in that view stays literal. At the
end of a view, a pending prefix is replaced once it reaches half the
protected value. For a scheme value, every threshold counts only the
token's characters a run covers, across the scheme word's boundary too, so
a run inside the scheme word alone is ordinary text. A value is a scheme
value only where it is learned: an `Authorization`-style entry read under
the [MCP configuration](#mcp-configuration) rules records its token. Every other value (declared, stored, a
key or a login value) is opaque and counts whole, even one shaped like
`word token`.
Output waits for both views to resolve and combines their replacements.
A final copy can mask a held run when it matches the raw text through
that run at the same position and completes the value. Each view keeps
its own hold. The guard settles each complete native value before fitting
its published text. A composed field joins the settled native parts and
provider separators. The fitter trims canonical fields and takes the
longest prefix within the character and byte limits. It keeps generated
placeholders and display-policy rewrites whole. A literal `[REDACTED]`
in ordinary text uses normal character boundaries. Late checks match
whole credentials against the already published text before fitting it
again on new observations. New Task progress follows that rule with the
current credential set. Stored Task fields retain their generated placeholder
spans for login-time warnings and later observations.

Protocol tags, status and warning codes, IDs and digests are outside display
redaction and the application display policy. Cursor retains native model and
option IDs in the catalog, its menus' `fieldKey` and `defaultOptionId`
included, and on selection. Native MCP server and tool IDs
retain their values in item details or native observation evidence. The policy
receives only display text. If it declines a required label or throws, Cursor
uses a fixed content-free label and keeps the item or catalog option.
The provider compares the complete callback envelope, stream frames,
connection notices and results with the SDK's declared shapes. It keeps
undeclared fields out of evidence and reports `cursor_native_field_unknown`
once per path through `onDiagnostic`. Paths use `[]` for array entries and
`*` for map keys. A path that contains protected text is omitted from the
diagnostic. Opaque native payloads, including model-authored tool arguments,
stay outside machine-identifier evidence. Cursor's headless request
messages carry identifiers. Its custom-tool JSON Schema is configuration input.
Cursor handles the native AskQuestion answer IDs internally.

A Task inspection returns the last published node, including its progress,
outcome and timestamp. Teardown uses the last published item fields when
there is no new native observation. New native observations use the current
credential set, and Task titles and objectives keep their first-published
values. A label first published after login fits its guarded text within
the protocol bound.

When an ambient instance learns a login credential, Cursor checks the published Task fields.
The active observation stream receives a content-free warning with the
collaboration ID and a code for the affected field. The codes are
`cursor_subagent_title_credential`, `cursor_subagent_objective_credential`,
`cursor_subagent_progress_credential` and
`cursor_subagent_outcome_message_credential`. The turn continues. An idle
session records the warnings at login and sends them on its next observation stream.

If an application diagnostic or display callback returns a rejected promise,
Cursor's provider contains the rejection without waiting for it. Display
policies use synchronous text results.

File writes and their readback, and Task steps and their separate result
suffixes, retain their native value boundaries when they share a public
stream. A copy that extends the published text publishes its new suffix.
A position has an 8 MiB digest budget shared by
its full-copy fingerprint, fragment digests and prefix tables, including after
two Task identities join. Full copies and extensions can still be checked
after the tables fill. A shorter terminal copy adds nothing when the retained
digests establish that it already appeared. When the budget leaves that prefix
unverifiable, the first terminal text is published in full and replaces the
position. A subsequent full copy can then republish the entire earlier stream.
In the offline fixture, moving the first terminal cut from 262,142 to 262,143
characters repeated the 524,300-character stream. Neither release's recordings
show that sequence. Attached steps keep each
fragment's order and length for evidence offsets. Replacing the position
releases the old digest buffers before allocating for the new value. On
divergence the first-arrived final is published in full and becomes the
position. A later copy that extends it publishes the rest. Another divergent
copy adds nothing.
Cursor's automatic retry
starts a new request with its latest eligible checkpoint. A reconnecting
notification settles the failed attempt's assistant, reasoning, child
step and tool-output values while the public streams continue. Snapshots
reconcile against both attempts' text in the same item. Cursor's native
evidence determines when the item ends and what outcome it reports. The
checkpoint can contain unfinished assistant text, so the partial-value rule also guards a
matching credential suffix at the start of each native string once it
reaches half of the value or token.

Shell channels use separate native views and one public command stream.

**Shell sources.** A model shell call's output reaches the SDK in two kinds,
and the provider takes each channel's text from one of them, chosen by the
installed release, never by what the text looks like. From the SDK's own code
(checked against 1.4.2 and 1.5.2 by `tests/shellSources.test.ts`, which fails
if a release changes it):
- The shell callback (`shell-output-delta`) is built by the SDK only for a run
  whose action is a shell command (`shellCommandAction`), which no SDK API
  constructs, so a model's shell call never produces it locally; the paid
  1.4.2 recording of six shell calls carries none.
- Chunks by call ID (`shell-tool-call-delta`) come from Cursor's agent stream.
  1.5.0 and later map them by the native shell call ID, for stdout and stderr
  only; 1.4.2 drops them.
- The result's stdout is built from the same local bytes the command streamed,
  or is empty when the output went to a file.
- 1.5.2 strips shell chunks from a subagent's updates, so nested output arrives
  only in results.

So from 1.5.0 chunks by call ID carry stdout and stderr, and callback text is
never published (reported once as `cursor_shell_callback_unchosen`), as this
evidence shows it carries nothing the chunks lack. Before 1.5.0 the callback
is the source: 1.4.2 drops chunks by call ID, so none arrive, and one that did
would publish on the same channel position as the callback's chunks, never
compared with them by text. A callback's exit event always reports the
command's exit, and a `stream` Cursor names differently always publishes on
its own channel (reported once as `cursor_shell_field_unknown`). An unknown
release takes the newest rule.

Each channel has one position that its chosen source advances, chunk by chunk
in order, each at its own offset within the source. A chunk publishes what lies
past the position, at its own arrival, under its call's item. A result is
evidence of the output so far, not its end: Cursor can deliver a result, and its
copy on the run stream, before the output finishes, so a root command's item
closes only when the run's native updates have drained, and text after the
result still publishes, reported once as `cursor_shell_delta_late`. A result is
reconciled against the chosen source's position only: one that extends it
publishes the new suffix when it arrives, a shorter, equal or empty one adds
nothing, and a first final copy that contradicts it publishes whole as the
command's final value. Text after a result continues the channel's stream,
where a protected value the result split stays whole, and a later chunk adds
only what lies past the position, since the result was built from the same
bytes. Once a final contradicts the position, or a chunk's bytes differ from
the position at its offset, the positions no longer correspond: that chunk and
every later one publish whole, so no output is lost, in one late view per
channel, reported once as `cursor_shell_delta_diverged`. Every chunk by call
ID, which may be a resend with or without a result before it (on 1.5.2 the
first retry after a transport failure is immediate and reports no
reconnecting state), every chunk after the result and every late-view chunk
is a piece published apart from the channel's guarded stream, while still
continuing its view, so the partial-value rule guards each one's start: a protected
value's tail of at least half the value is replaced, and so is a middle run,
one that starts inside the value and stops before it ends, whatever text
follows it. A chunk by call ID that arrives before its call starts opens that
call's item at once. The SDK exposes no native identity for a chunk, so a
resend publishes again. As the partial-value rule allows, a value split into three or more
pieces each under half of it stays ordinary. Before 1.5.0 the
callback has no call ID, so its chunk attaches only to the one root shell call
still waiting for its result; with several, it is dropped with
`cursor_shell_delta_unknown`.
A hold can delay the other channel up to the queue bound. At the bound,
that channel can publish through its own guard and `onDiagnostic` reports
`cursor_shell_order_relaxed` once per command. The child's transcript uses
the same rule with `cursor_child_text_order_relaxed` when its text queue
reaches the bound.

When Cursor backgrounds a child, every open step becomes detached, including
steps that started before the handoff. Each unfinished detached step keeps
its credential hold across parent turns. The next turn's item uses the same
child conversation and step reference with `:continuation` appended to
`providerRefs.itemId`. Strip
the continuation marker and any native-position annotation to recover the
shared item reference, then join the items' text in turn order. A native
position learned by a continuation applies to all items linked to it. A child
outcome or session teardown resolves the hold through the same guard.
Active close and instance disposal flush it into the active output. Idle
close resolves the carried hold through the guard and display policy, then
discards it because no turn has an active output stream. Detached child
callbacks wait once the idle queue reaches 128 updates or 512 KiB. The
next turn or close drains that queue.
The installed live service returned foreground results for both
background requests, so replay tests qualify this detached path.
Cursor SDK 1.4.2 declares agent-only Task messages. The paid recordings
did not contain them. When such a message is published provisionally and
linked to its native call later, the joined snapshot resolves any held
prefix. A suffix already delivered under the other identity cannot be
withdrawn.

Cursor can report a Task's call ID before its child conversation ID.
Follow its stable call reference until the native conversation ID is
available. Agent-only observations wait in arrival order for that
association. At the ingress bound or turn end, an unresolved observation
publishes under a provisional collaboration node and reports
`cursor_task_identity_provisional` once for that node through `onDiagnostic`. If Cursor later
identifies the call, the provisional node's `providerRefs.itemId`
updates to the canonical call reference. Observations already published
under the provisional node remain part of that child's transcript.

Conversation bindings contain the original native ID and can resume through a
new instance. Optional references equal to a protected value are omitted with
a content-free warning before turn completion. Application session and turn
IDs remain unchanged. Native call IDs containing a newline travel verbatim
in observation evidence because the portable reference field excludes control
characters. Browser login URLs and SDK versions guard matching text and
keep their ordinary portions. A wholly protected value is omitted with a
content-free diagnostic. [Authentication](#authentication) explains readiness route diagnostics.
A private media address emits a
warning and leaves the associated tool observation visible. Native error
causes pass through the same guard as their messages. A rate-limit error's
`retryAfterMs` (1.5.0) becomes `recovery: { kind: 'retry', notBefore }` when it
is a number from 0 to the SDK's own timer cap of 2,147,483,647 ms, rounded up
to whole milliseconds; any other value keeps the rate-limit error without a
retry time.

`onDiagnostic` receives content-free reason codes. A reference-counted process
guard recognizes specific Cursor failures from SDK-owned async work and
delegates unrelated rejections to Node's existing dispatch. Node's
`--unhandled-rejections=strict` can terminate before that dispatch. Cursor owns
its shell and subagent processes through its native cancel and close APIs.

## Credential masking

The display guard replaces each credential the provider learns with `[REDACTED]`
in every published text field: messages, tool output, errors, diagnostics,
catalogs, readiness and authentication state, with the [partial-value rule](#partial-value-rule) deciding text that
arrives in pieces. Identifiers the protocol keeps stable keep their values, as
[Display and diagnostics](#display-and-diagnostics) describes. A credential is
covered when it is a string in a field Cursor's own tools write or Cursor
documents, read from a source enabled by the [discovery mode](#choose-credential-discovery)
and meeting that source's admission rule. Formats only a hand edit produces are listed under
[Documented limitations](#documented-limitations).

### What masking covers

#### The API key, sign-in and declared values

Both modes learn the explicit key, applicable API key environment values
even with an explicit key, inline MCP OAuth client secrets and the SDK's
`INFERENCE_PROXY_JWT` (raw and trimmed unless blank or starting with `$`).
These inputs have no minimum length. For SDK versions from 1.6.0 and unknown
versions, `declared-only` also guards `CURSOR_SERVICE_ACCOUNT_KEY`. Only
ambient instances learn browser login keys returned to ambient peers
on the same auth path. See [Authentication](#authentication) for precedence.

Use `extraSecretValues` to declare exact values in other caller-supplied
configuration. A declared value is protected as given and in every form a
tool can print it in: each PEM block in it on its own, with and without its
armor lines, and a private key also in its PKCS#8 and PKCS#1 or SEC1
encodings, so `openssl pkey` output stays hidden. An encrypted key gets its
decrypted encodings once any protected value, declared or learned, opens it
as the passphrase, so `openssl pkey -passin` output stays hidden too. The
exported PEM includes its terminating line feed in the exact value the
partial-value rule measures. The PEM with that line feed removed is protected as a whole reading.
Passphrase attempts run in a worker thread in both modes, after any pending
store reads, with declared values first. Publication waits up to one second
for attempts in flight, including after an ambient store refresh. Cursor's
own work continues during this wait.
- When that wait expires, the turn reports
  `cursor_credential_discovery_timeout`. A key opened later protects only
  later text.
- Attempts that start mid-turn for a value nothing waits for, such as a login
  key shared between ambient instances, report the same warning in that turn.
- Node cannot interrupt a key derivation in progress, so closing an instance,
  or the process exiting, lets the worker finish the current attempt first
  (about 3 s for a key with 20,000,000 PBKDF2 rounds).

One worker runs at a time, and never keeps the process alive: a host with an
open instance exits once its own work is done, closing a session leaves no
timer behind, and disposing the instance ends the worker.

#### Cursor's own stores

Only the ambient guard reads these stores. It learns every access, identity
and refresh token, client secret and software statement in Cursor's MCP OAuth
stores, `projects/*/mcp-auth.json`
and, since 1.5.0, inline servers' `projects/*/mcp-inline-auth.json`, under
`CURSOR_DATA_DIR` (as written, whenever its trim is non-empty) or
`~/.cursor`, from every project's file, at eight characters or more. It learns
the wire forms of records Cursor's schemas accept, including the entries of a
store Cursor parses as an array, which it keys by index. The access token follows
HTTP normalization inside the Bearer header. The refresh token and a `client_secret_post` secret
are form-encoded with their original padding. A `client_secret_basic` token
uses the exact client ID and secret. Configured OAuth clients get the same
wire-form protection, with the client ID trimmed as Cursor uses it.
Every other string a
store holds, at any depth and in an entry that is not an object, is learned at
the same floor unless Cursor's schemas and its store's writers classify its
field as ordinary, so a field Cursor adds later, or a key nested in `jwks`, is
protected until it is classified. Scope names in the step-up record stay
visible. The guard also reads
Cursor's own SDK auth store, `~/.cursor/sdk/auth.json` or the SDK's configured
path, learning its `apiKey` at any length and any unlisted string at the
floor, so a login stored before this instance started is protected. A key in
a record the SDK rejects is never sent, so it keeps only the floor. Stores are read side
by side, opened without blocking so a FIFO never holds a file thread, and read
only when the opened file is regular. A store that cannot be read or parsed
reports `cursor_credential_discovery_timeout`, and every other store is still
learned, including stores read before the discovery bound fires. Cursor saves
new tokens before it uses them, so the guard re-reads the stores within the
same bound once for each MCP tool call, before it publishes the call's first
result, holding that result and everything after it in arrival order. A turn
completes only after every re-read it started has finished and its results
are published. An MCP result that arrives after the turn is cancelled is
published after `cursor_credential_discovery_timeout`. MCP configuration files
are opened the same non-blocking way and read only when the opened file is
regular; a plugin configuration over Cursor's 10 MiB limit is skipped by the
opened file's size.

#### MCP configuration

Both modes cover inline `mcpServers`. Only ambient discovery reads MCP
configuration files, expands their references for masking and refreshes
plugin credentials. Cursor still loads its native settings in both modes.

An MCP header or stdio environment value that is an auth scheme and one
whitespace-free token has that token protected alone:
- in an `Authorization` or `Proxy-Authorization` header the first word is the
  scheme, whatever it is (Discord's `Bot`, Azure's `SharedKey`, reference
  syntax Cursor left), in any case, and the token needs at least eight
  characters. An authored first word of eight characters or more in the effective
  value may itself be a raw token if it is outside the genuine scheme list. It is protected on
  its own, however many words follow it, and is no scheme prefix for the partial-value rule's
  threshold, which then counts the whole value. A first word that is a
  reference, expanded or not, is judged by the variable rules below instead;
- under a name with a credential term, any genuine HTTP authentication scheme
  counts, in any case, at the same eight characters. The genuine schemes
  are one list: the IANA HTTP Authentication Scheme Registry (`Basic`,
  `Bearer`, `Concealed`, `Digest`, `DPoP`, `GNAP`, `HOBA`, `Mutual`,
  `Negotiate`, `OAuth`, `PrivateToken`, `SCRAM-SHA-1`, `SCRAM-SHA-256`,
  `vapid`) with the widely deployed `AWS4-HMAC-SHA256` and `Signature`; it
  decides the scheme-before-reference exemption, a raw first word and the
  public words below;
- under any entry name, single-token schemes also count
  (`Bearer`, `Basic`, `DPoP`, `Token`, `ApiKey`, `Api-Key`, `Api-Token`),
  written exactly as listed, before a token of at least 16 characters. Outside
  Authorization and Proxy-Authorization, the four unregistered spellings use
  this threshold. Under ordinary entry names, challenge and parameter schemes
  such as `Digest` and `Mutual` stay public.

The variables the value references are protected as well, whichever rule found
its token, with two exceptions. A variable whose trimmed value is exactly a
genuine scheme name, in any case, is never learned, whatever its name, because
the word is public (`MS_TOKEN_TYPE=Bearer` leaves `Bearer` visible). A configured
default that consists of a genuine scheme name also stays public. A variable
whose trimmed value is otherwise exactly the entry's scheme word is not learned
unless its own name has a credential term or Cursor marks it secret
(`${SCHEME}` set to `GenieKey` stays unlearned; in
`Authorization: ${KEY_ID} ${KEY_SECRET}`, `KEY_ID` stays protected). When an
entry protects a whole scheme value, the partial-value rule counts the token at the position
recorded for each form, including its exact spelling in a JSON file. Each
spelling follows the decoded value's classification. Each learning path
retains its protection, including whole-value thresholds from declarations.
For a header or environment name containing `key`, `token`, `secret`, `auth`,
`pass`, `pwd`, `cred`, `cookie`, `signature`, `jwt`, `bearer` or `dsn`
(`Authorization` included), the guard also protects the whole value beside any
scheme token when the trimmed value has at least eight characters, because the
name makes the whole value a secret: `DB_PASSWORD: mutual octopus-river` never
shows `mutual`. Elsewhere a token protected alone stands for the whole value.
A whole value that is only a genuine scheme name (`AUTH_TYPE: negotiate`) is a
public word and protects nothing. A header name ending in `-File`, `-Path` or
`-Dir` is a location name, like `API_KEY_FILE`, not a credential-term name.
Cursor's documented credentials and
`extraSecretValues` have no minimum length.
Declare a scheme token shorter than its rule's minimum in `extraSecretValues`
to match it anywhere in a native string.
Blank values from every source stay outside the guard. Cursor API keys and
literal credential headers retain protection for both their supplied values
and their HTTP-whitespace-trimmed forms. A credential environment value is
also protected with its surrounding whitespace trimmed, at the eight-character
floor, because a server may trim what it reads; a variable Cursor marks secret
keeps its trimmed form at any length. An environment value's scheme is decided
on its trimmed value, so `' Bearer <token> '` protects the token alone too.
Every source the guard learns from (MCP configurations, `mcp-auth.json`,
`mcp-inline-auth.json`, Cursor's SDK auth store, the key environment, the
`apiKey` option, login and the inference proxy) applies these value and
reference rules from one module.
OAuth client IDs and scopes, login key names, and backend and MCP URLs are
configuration values.

The guard protects
literal MCP environment and header values of at least eight characters
under credential names such as `GITHUB_TOKEN`
or `PRIVATE-TOKEN`. Ordinary values remain visible. A parsed HTTP MCP URL can
supply a password or a credential query value such as `sig`. The guard uses
form decoding for query values and protects the decoded, authored and
serialized forms. The same decoded token range applies to each spelling,
including Unicode padding, `+` and `%20`. An exact single-token scheme with
a token of at least 16 characters also qualifies that token under ordinary
query names. Declare URL secrets in other positions and tokens after a
non-standard scheme outside an `Authorization` header explicitly. Cursor
passes inline header and stdio
environment values directly to its transports. Cursor runs a project, user
or inline server that has a `command` over stdio, a plugin or marketplace
server that has a non-empty `url` over HTTP, and other servers by the
remaining field. The stdio route's `url`, `headers` and `auth`, and the HTTP
route's `args`, `env`, `cwd` and `envFile`, teach nothing; the servers Cursor
never starts whose values are still learned are listed under
[Accepted over-masking](#accepted-over-masking). For enabled setting sources,
the ambient guard reads the project and user `.cursor/mcp.json`, local plugin MCP
files and templates in Cursor's completed marketplace cache entries. The guard learns secrets referenced in URLs, commands,
arguments, working directories, environment entries, headers and OAuth
settings, using Cursor's process environment. Braced reference syntax Cursor passes
through unexpanded stays visible, including `${env.NAME}`, `${NAME-}`, `${NAME:=}`,
`${NAME:?}`, `${NAME}` or `${NAME:-}` naming an unset variable, and braced
references in inline servers. Cursor's MCP transports send bare `$NAME` text
as written, so the guard applies the position's literal credential rules to it.
A value that is only reference syntax (`${A}${B}`, `${A:-${B}}`),
optionally after a scheme word, learns nothing: a genuine scheme anywhere
(`Bearer ${A} ${B}`), and in an Authorization or Proxy-Authorization header,
where HTTP makes the first word the scheme, any first word shorter than the
eight-character floor (`Authorization: Bot ${UNSET}`). Any other first word at
or above the floor may be a raw token, so it is protected alone and the value
it begins keeps whole-value protection (`Authorization: SharedKey ${AZURE_KEY}`,
`Authorization: tv0000mixed-value-0032 ${ACME_KEY}`, and a long literal before
a literal token, which protects the value, the token and the first word). A
first word that is itself a reference before more references leaves the value
reference-only (`Authorization: ${SCHEME} ${TOKEN}`); the variables it
references are learned by the variable rules above.
A value that mixes other literal text with a reference, such as `X-Api-Token:
prefix-literal ${UNSET}`, qualifies for whole-value protection if the literal text
meets the entry's floor. Unexpanded references contribute no characters toward
that floor. Reference syntax is judged
only in configured text Cursor expands or sends as text: a stored token, an
environment key, the `apiKey` option and a login key are sent as written, so
one shaped like `${NAME}`, `$NAME`, `${A} ${B}` or `Bearer ${NAME}` is learned
whole there. Within configured text it is judged only in what the user wrote:
a value Cursor substitutes from the environment it inherited (`${env:NAME}`
in `mcp.json`) is literal whatever its shape. It cannot form new reference
syntax with surrounding text. References Cursor passes through keep their
configured spans, including references already written inside a default.
Structured text the SDK parses itself, such as a header map read from an
inherited variable, would be configured text under the header rules; neither
validated release reads one. The guard classifies the effective value and
tracks the authored literals and defaults that contribute to it. A non-empty
default follows the same rules as literal text in its position, including
when Cursor leaves the template in place. Genuine scheme and heuristic
credential names compare ASCII case-insensitively. A learned value made
of a genuine scheme and one token counts only the token for the partial-value rule, whatever
its length. JSON and form encodings preserve the token range. The exact
value decides admission and partial matches. The guard also masks
whole readings with surrounding whitespace and Unicode format characters
removed or with one final LF, CRLF or CR removed. These readings inherit
admission from the exact value. Blank readings and bare genuine scheme names
stay visible. JSON, URL and request-body spellings come from the exact
credential. A spelling taken from the authored JSON is protected as written.
Header spellings come from the complete request header set, including any
public prefix. Cursor forwards only the first case-insensitive
`x-cursor-auth` entry and removes its other aliases; the values the provider
still learns from the others are listed under
[Accepted over-masking](#accepted-over-masking). The inference JWT uses
the SDK's JavaScript-trimmed value for the partial-value rule and also protects the original
value whole.
A default Cursor
substitutes from a credential-named variable also qualifies for whole-value
protection under an ordinary name. An inline `X-Note: ${MY_TOKEN:-literal}`
stays visible. A bare genuine scheme word in an OAuth client-secret default
stays public in every spelling.
For a
URL, the guard runs Cursor's URL parser on the configured value and on
same-shape twins, and uses them to find which parts of every URL Cursor 1.4.2
builds from it the credential supplies. Those URLs include origin-only OAuth
discovery URLs and the hash-free resource in a mismatch error. A twin keeps
the scheme, delimiters, dots, escape introducers and IP address syntax, and
changes the credential's other characters. Ports, IPv4 parts and the IPv4
tail of an IPv6 address stay within their ranges, and a default port stays
the default. A percent escape with the rest of its UTF-8 sequence, a punycode
label, an IP address and a port are units. So is each character of a plain
host, written in printable ASCII without escapes, which Cursor prints
character for character. The guard masks every unit the credential supplies
any character of, including a unit it only partly supplies or that no twin can
vary, from the first such unit to the last, when that span has at least eight
characters. In any other host name, an escaped or fullwidth dot, an ignored
character such as a soft hyphen, or a mapped one such as a circled digit can
move label boundaries. When the credential reaches such a host, the guard
protects it from the first label the credential can reach to the last, keeps
only whole plain labels at either end visible, and reports
`cursor_mcp_credential_url_untraced`. A fully substituted URL also protects
its complete derived discovery URLs.
Values in `extraSecretValues` are traced the same way where they appear
literally in an inline, project, user or plugin MCP URL. If no twin keeps a
derived URL's structure, the guard protects every field of that URL the
credential reaches, from the first to the last, and reports
`cursor_mcp_credential_url_untraced` with no URL text. A URL that cannot be
parsed reports the same code. The raw value and every other learned
credential stay protected.

The guard recognizes encoded plugin references and Cursor's plugin secret-name
metadata. A credential term in an environment entry's key or referenced
variable identifies a secret, subject to the eight-character minimum for
inferred credentials. Entries with two configuration names, such as
`HOME` referencing `HOME`, keep their values visible. In project and user
files, variable names ending in `_FILE`, `_PATH`, `_DIR` or `_URI` identify
locations. Cursor's own secret marking takes precedence for plugin variables.
Headers also keep their header-name exemptions.

The SDK loads its own settings. In SDK 1.4.2 and 1.5.2, the local MCP stdio
launcher does not open the file an MCP server's `envFile` names. Marketplace
entries may come from project `.cursor/settings.json` or Cursor's dashboard. The ambient guard learns inherited
environment values referenced by completed marketplace templates on disk.
Cursor can install or update a plugin while acquiring its executor inside
`send()` or `summarize()`. With plugins enabled in ambient mode, each execution refreshes
the plugins scope on its first model observation, after executor acquisition.
Publication waits within the one-second read deadline. Native arrival
processing, steering and cancellation continue during the read. The
publication buffer counts diagnostic paths toward its 1 MiB limit. Reaching
the byte limit, reaching the deadline or canceling the turn ends the read.
An unfinished read produces `cursor_credential_discovery_timeout` once in
that turn, then releases every buffered observation in arrival order through
the guard with the credentials known so far.

#### When credentials are learned

SDK startup, readiness, session opening, turn start and idle settings reload
learn applicable credentials before the native call. Skipping excluded sources
in `declared-only` causes no timeout. Inline URL and declared-key processing
can still warn. In ambient mode each scoped read has
one second from its own start. Concurrent calls share a read for the same
project, user or plugin scope, including the original deadline. At a
deadline or read failure, the provider continues with the values it has
learned and reports `cursor_credential_discovery_timeout`. An affected turn
also carries that code in a `runtime.warning`. Unreadable plugin entries and
non-regular project or user MCP files report the same warning while discovery
continues for readable sources.
Interrupt, abort, close and disposal cancel the affected handshake and its
unshared reads before native dispatch. Steering can wait for a run to start.
Aborting a pending steer settles it without sending it to Cursor.

#### Other tools' stores and proxy variables

The census for SDK 1.4.2 and 1.5.2 found no bundled library reading another
tool's credential store (cloud SDK credential chains, `.npmrc`, `.netrc`,
gcloud, Docker or Kubernetes configuration). Those releases read no `HTTP_PROXY`,
`HTTPS_PROXY` or `ALL_PROXY` variable, create no proxy agent and build no
`Proxy-Authorization` header. Their agent requests use Connect's transport over
Node's HTTP modules, their other requests (the sign-in poll among them) call the
global `fetch` directly, and `cursorsandbox` sets those variables for sandboxed
commands to its local forwarder. The provider therefore learns no proxy password
and no `Basic` spelling of one; [Outside the bound](#outside-the-bound) covers a
proxy Node itself uses.

#### Spellings

Every protected value, whatever its source, is also protected with one level
of Node's `JSON.stringify` escaping, the form Cursor's writers produce, so a
key printed from a JSON file stays hidden. Blank forms are never protected.
Each source above names the other spellings it learns: the trimmed and
line-ending readings, a spelling taken from the authored JSON as written, the
decoded, authored and serialized forms of URL values, the `Bearer` header form
of a stored access token, the form encoding of a refresh token and of a
`client_secret_post` secret, `Basic` over the exact client ID and secret for
`client_secret_basic` (the trimmed ID for a configured client), the spelling of
a header in the complete request header set, and the PEM, PKCS#8, PKCS#1 and
SEC1 encodings of a declared private key.

#### The ambient census

Each recorded release, 1.4.2 and 1.5.2, has its own census, the later one
written as changes to the earlier. The census records every environment
variable and file path read by the SDK's code, its platform package, its
unbundled dependencies and its native files, and the names it matches while
walking directories, each with a classification and evidence. It also records
what an offline local run reads during startup and an MCP connect, observed
through `process.env` and the file system (and `strace` on Linux). Both records
cover the `@cursor/sdk-darwin-arm64` and `@cursor/sdk-linux-x64` platform
packages. The census is derived from Cursor's SDK bundle, so neither it nor
the drift checks that compare it with the installed SDK are published; they
run in the maintainers' own test suites. A release without a record fails
those checks and still runs.

### Documented limitations

In `declared-only`, credentials found only on disk, in a browser login
response or by another instance remain unknown. The [discovery mode](#choose-credential-discovery)
determines which of the following rules apply.

#### Outside the bound

A credential in a format Cursor's own tools never write is outside the masking
guarantee: an `apiKey` option, or an inline server's header or `env` value,
`CLIENT_SECRET` or `url`, that is not a string, and an MCP OAuth store written as
an array. The provider still learns such values in JavaScript's string form, as
Cursor converts them, with the Basic, form and header spellings taken from that
text: a defined `apiKey` option, every inline header value (an undefined
`x-cursor-auth` counts as empty), every defined `env` value and `url`, and a
`CLIENT_SECRET` only when it is truthy, the only kind Cursor encodes. A value
whose conversion throws, such as a symbol, is never sent and teaches nothing.
The provider keys an array store by index, as Cursor does. This handling is kept
as it is and not extended. Write credentials as strings.

An application can also turn on Node.js's own environment proxy support for its
whole process (`NODE_USE_ENV_PROXY=1`, `--use-env-proxy` or
`http.setGlobalProxyFromEnv()`). Node then reads the proxy variables itself and
sends the proxy's credentials with the SDK's `http`, `https` and `fetch`
requests. That is the application's runtime configuration, not a format Cursor
sends, so the provider learns no proxy password; declare it in
`extraSecretValues`.

#### Accepted over-masking

Values in enabled sources that Cursor rejects or never uses can still be learned, so
ordinary text equal to one of them is masked. This cost is accepted:

- a plugin server Cursor skips because neither its `url` nor its `command` is
  set, and a later plugin server whose normalized URL repeats an earlier one;
- an inline server whose non-string `CLIENT_ID` stops Cursor from starting it,
  and an inline server whose `type` names the other transport, which Cursor's
  MCP projection rejects;
- a later `x-cursor-auth` alias Cursor discards, and every entry of a header map
  from which Cursor cannot build request headers, which keep their raw value and
  whole readings;
- an inline `x-cursor-auth` header written as an object whose `length` is 0:
  Cursor sends no `x-cursor-auth` header for it, but the provider converts the
  value first and learns `[object Object]`, so that literal text in the
  instance's output shows as `[REDACTED]`.

#### Untraced sources

The provider does not learn these, because it cannot read them or cannot tell
them from ordinary text; declare such values in `extraSecretValues`:

- backend-only dashboard `configuredVariables`, which Cursor resolves on its
  backend;
- URL secrets in positions other than a password or a credential query value,
  tokens after a non-standard scheme outside an `Authorization` header, and a
  scheme token shorter than its rule's minimum.

### New harness releases

The provider finds the installed Cursor SDK and adapts to its version at run
time; versions are never pinned. When a new release is recorded (a new
ambient census record beside the MCP expansion and URL records), keep masking
complete:

1. Refresh the documentation mirror under `docs/integrations/agents/cursor/`
   with `pnpm docs:cursor-sdk:sync` (`pnpm docs:cursor-sdk:check` compares it
   with upstream; `pnpm docs:cursor-sdk:verify` is the offline integrity check)
   and compare the documented credential variables and fields with
   `src/node/apiKeys.ts`, `src/node/credentials.ts` and
   `src/node/mcpCredentials.ts`.
2. Regenerate the ambient record for the new SDK on every supported platform
   (darwin-arm64 and linux-x64) and compare its credential variables, its
   stores and the MCP OAuth schema fields with `src/node/sdkAuthStore.ts` and
   `src/node/mcpAuthStore.ts`; the census drift check fails until they agree.
3. Re-read the token-request encoders the provider learns spellings for: the MCP
   OAuth client's `Basic` and form bodies, the refresh token's form body and the
   access token's `Bearer` header.
4. Check the watch items: whether the local MCP stdio launcher opens `envFile`,
   whether the SDK reads proxy variables, the plugin routing and
   `tokenEndpointAuth` sites `tests/sdkSourcePins.test.ts` pins, and the shell
   sources `tests/shellSources.test.ts` pins.
5. Add each new string credential field with a planting test, and run
   `pnpm test:exhaustive`.
6. When the release becomes the recorded release, set
   `CURSOR_RECORDED_SDK_RELEASE` in `src/harness.ts`; the readiness advisory and
   `CURSOR_PROVIDER_DESCRIPTION` both read it. Regenerate the capability matrix,
   whose "Recorded against" row comes from the description. The generator reads
   the built packages: in the monorepo, `pnpm agent-sdk:docs:capabilities`
   builds them first; in the public repository, run `pnpm build`, then
   `pnpm docs:capabilities`, then `pnpm check:capabilities`. Then update the
   copies written by hand: the opening paragraph of this README, the
   Cursor harness guide (`docs/harnesses/cursor.md`) and this package's entry in
   the public `CHANGELOG.md`.

## Agent host obligations

- An opening that fails without acquiring an agent throws a plain failure.
  Once it owns a native agent, the opening closes it or returns the runtime's
  opening-bound cleanup error with the exact close retry.
- All Cursor SDK writes register with the public operation that sends them
  and use the same sent-call ledger. This includes session opening and
  reconfiguration, prompts, compaction, steering, cancel, account changes
  and agent close. The [symbol census](tests/sentCalls.test.ts) checks
  every write site. The [public call matrix](tests/writeOwnership.test.ts)
  checks aborts on both sides of dispatch. The run-time census checks calls
  through the test ports, including those made via reflection.
  After dispatch, a caller's abort ends its wait. Controls that support
  an acknowledgement return `accepted` or their equivalent uncertainty
  status. Raw and registry prompt readers reject promptly on abort, with
  `AbortError` for a default signal.
  The write stays in disposal's ledger until Cursor answers, and a close's own
  writes until the close attempt settles. If every
  application waiter leaves before receiving its result, `onDiagnostic`
  reports it once as `cursor_unawaited_call_completed`,
  `cursor_unawaited_call_failed` or `cursor_unawaited_call_canceled`, with
  the SDK member in `fieldPath`. A compaction reports the run's terminal
  outcome, and a login the attempt's own (`_expired` when it reached its
  deadline). An interrupt Cursor has is accepted at its caller's
  abort, and that caller keeps its late report through any close or
  disposal that follows. If Cursor refuses the cancel, its waiters receive
  `cursor_interrupt_unconfirmed`. The next interrupt, close or disposal
  retries it. Each attempt keeps its own receipt across retries and the turn's
  eventual end. Aborting compaction also asks Cursor to cancel its summarize
  run. The abort ends only the caller's wait: both entry points keep calling
  `onOutput` with the canceled run's later output, its closing
  `item.completed` and `usage.observed` included, and close does not wait on
  that callback. The registry validates that later output and delivers it in
  order after the operation settled. Once a registry close stops the session
  it refuses further output, and the runtime itself completes, as
  `canceled`, each item the callback saw start but not end. A summarize
  aborted before it reaches Cursor returns `canceled`, and both entry points
  then still deliver one `usage.observed` the provider makes, with
  measurement `unavailable`.
  Both entry points preserve Cursor's result and continue calling
  `onOutput` for later events after an application callback throws or rejects.
  Each callback failure reports `cursor_application_output_failed`. If a
  callback closes the session and returns normally, the registry operation
  receives the close's `AbortError` and nothing is reported. A delivery the
  runtime itself refuses (`isAgentRuntimeDeliveryRefusal`) is never the
  application's failure, and that callback receives nothing more. An error a
  callback throws is the application's, even an `AgentProviderContractError`
  with a refusal's code and cause. A summarize publishes
  its credential-discovery warnings before it reports execution start. With
  idle Cursor updates queued past a small `limits.maximumQueuedItems`, the
  registry could refuse such a warning and fail the operation. No release
  has shown this. Holding the output until the start remains open.
  Other application callback failures
  report `cursor_application_callback_failed` with the callback name.
  The native MCP auth handler uses Cursor's default answer if its
  application callback fails. A setting selection or reload whose SDK
  acknowledgement is lost returns `accepted`. If its caller has already
  left, diagnostics report `cursor_unawaited_call_unconfirmed`.
  A delete acquires admission before notifying the start observer and reports
  the cancel of an unclaimed initial run it sent as part of itself. Sign-out
  callers share Cursor's answer and, after a successful native response, the
  account read-back. A refused logout returns its own failure even if another
  caller signs out of the same store. Each caller waits with its own signal.
  During the initial account read, an
  aborting caller waits for the dispatch decision while a peer still wants
  the logout. An empty store completes both calls. If everyone leaves before
  dispatch, both calls are canceled. A retry after settlement starts a fresh
  account read. An agent
  handle a call returns after its caller left is closed, and a failed close
  joins disposal. Every application callback's promise, `onDiagnostic`
  included, is observed, so its rejection is never unhandled.
- The raw driver's session `close` and instance `dispose` resolve with
  `{ cleanup: 'completed' }` once every step finished, and with
  `{ cleanup: 'owed' }` when a step failed or work goes on past their
  deadline (`limits.closeTimeoutMs` and `limits.disposeTimeoutMs`, 30,000 ms
  each by default). The registry's session `close` and `registry.dispose()`
  return `Promise<AgentCleanupOutcome>`. They normalize completed cleanup
  to `undefined` and unfinished cleanup to `{ kind: 'cleanup_owed', owed }`.
  A registry close caller whose signal aborts receives its abort reason.
  Each call arms its own deadline first. The attempt goes
  on owned and observed past it, and a later call joins it, or starts another
  once it ended owing work. Disposal waits for every opening, close (a user's
  close retry included), configuration change, sent call and failed close
  admitted before or while it runs, and seals, releasing its guards, only
  when nothing is pending or owed. A session's close returns `completed`
  while a configuration change its caller abandoned is still in Cursor,
  because the instance owns that late `Agent.resume` and closes the handle it
  returns. Session close and instance disposal
  publish their attempt before they abort their work, so a close or disposal
  asked for while that abort runs joins the same attempt. A public close
  also waits on canceling a fresh session's reserved run. A close or disposal
  that joins an in-flight interrupt holds the application's wait for that cancel.
  A session close takes over the answer to a pending archive, unarchive,
  delete, settings reload or summarize whose caller still waits, or whose wait
  the runtime's session close ended, and the prompt of the turn it stops while
  its reader still reads, or whose reader the registry's stop ended. Disposal
  takes over a call whose callers still wait in the same way. The registry
  aborts an operation's and a turn's signal with its own close reason,
  recognised by `isAgentRuntimeSessionCloseReason`, and calls close in the
  same job. An answer close took over is reported once if close's callers all
  leave before it, and not at all if one receives close's result. The moment
  a caller leaves decides: one that left on its own (its abort, the reader's
  `return()` or `throw()`) before any close or disposal joined or took its
  write is owed its late outcome whatever follows: a close whose caller stays
  or leaves, the registry's own close, or disposal. An in-flight interrupt's
  cancel that close or disposal joins becomes their own, so an interrupt
  caller leaving after that leaves it to them. The registry's disposal reaches
  Cursor's close after the job that called it, so an interrupt caller that
  aborts in that job has already left. This does not depend on timing for
  operations: an application that aborts its operation is reported its late
  outcome exactly once, however soon it calls close. Close's own writes, its
  agent close and the run's cancel, report close's outcome once to callers who
  left, or after close returned at its deadline: once the attempt has settled,
  on a call Cursor failed if one did, otherwise on the last to settle. A close,
  a second close and disposal that join the same write as their own cleanup are
  its joint owners. While any owner's caller still waits, that caller receives
  the settlement and nothing is reported. One report follows only if every
  owner's caller left before receiving it, a deadline return counting as
  leaving, and close's report carries it when a close is one of them. Disposal
  that begins while a close's caller still waits owns that close's agent close
  and the run's stop with it until the close attempt settles, as a second close
  does, so a close caller who then leaves while disposal waits gets no separate
  report. A close caller who left before disposal began keeps its one report;
  on the registry that includes one who left in the job that called
  `registry.dispose()`. The application calls Cursor through the raw driver without the runtime,
  so an application that aborts its own call with a close reason the runtime
  issued for another session has that call joined by close like one the
  runtime stopped; it is still observed once, by that close.
  Disposal takes the same wait for a native session opening it joins before
  the opening caller leaves. When every waiter and every owner's caller has
  left, a deadline return included, an eventual native answer still owing
  delivery is reported once; while one still waits, it receives the answer and
  nothing is reported.
  The registry returns cleanup debt while a raw disposal still owes an
  unanswered SDK write. A later disposal retries or rejoins the work.
- The static lifecycle census traces each caller wait's signal back to the
  public call's own input, through helpers, callbacks, abort scopes and
  destructuring. A wait whose signal can also come from an owner's lifetime,
  such as the authentication status read that sign-out shares, counts as
  owned and is classified. The owner trace follows the joined write handed to
  `native.dispatch`, to `register` or to any provider function that takes one
  back to its origin, through locals and every assignment to them,
  destructuring, object members, both sides of conditionals and `??`, and
  the returns of helpers whose callee can hold only that function (a
  function declaration, or a `const` bound to it that is never assigned and
  whose type is no union), with their parameters bound. Any other callee,
  such as a `let`, an object member or a conditional, leaves the owner
  untraced, which fails. Only a direct call of `createCursorJoinedWrite` is a
  traced creation; any other reference to it counts as a creation where it
  appears. Each hand-off needs one origin in every branch: the write its own
  operation creates and returns a receipt for, or a write parameter it
  forwards whose default, if any, is a declared cleanup owner. A fresh write, another operation's write or no
  write fails it, except at the pinned cleanup calls no caller waits on, and
  every current hand-off is pinned to its origin. A joined write is frozen,
  so a binding the trace follows always holds the write its origin created,
  never one rebound in place with another's members. The trace's deliberate
  breaks patch the sources by anchor text, so an edit that moves an anchor
  fails them with "anchor moved, not a catch"; that failure means the break
  needs its anchor updated, not that the trace caught anything. Such a
  shared wait has no per-path signal check (the public
  read-abort tests cover the reads that share one); the owner trace does not
  follow a write handed to a provider function through
  `Function.prototype.call`, `apply` or `bind`, or `Reflect.apply` (moving a
  current hand-off there fails its pin, but a new hand-off made that way is
  not seen); and the exhaustive Task oracle does not compare text already
  read before cancellation (the cut-point matrix does, for canceled runs).
- Readiness, authentication state, and catalog reads can finish while the
  browser login is waiting. They settle independently after their own signal
  aborts, including when instance disposal has not started.
- The login iterable owns its terminal progress from `start()`, even before
  the first read. A pending read stays attached when the start signal stops
  Cursor's poll. It receives `expired` if Cursor cancels the poll at the
  deadline, or the key request's own answer if minting has begun. Further raw
  reads finish after terminal delivery, including queued reads. Iterator
  return or start-signal abort while idle ends the reader's wait. Once it
  leaves, diagnostics deliver the sent attempt's outcome (`canceled`,
  `expired`, `completed` or `failed`) once after any cancel callers finish
  waiting, also when a cancel caller received the cancel's own receipt.
  A cancel joins an active attempt. A supplied `providerLoginId` must match
  that attempt, including on retries that reuse the application ID. Each
  cancel caller waits with its own signal. A settled cancel returns
  `completed` for the cancel command. The login outcome stays on the
  progress stream or its unawaited diagnostic. A caller that aborts after
  login dispatch receives `accepted`. A cancel before login dispatch
  returns `canceled`. Provider-internal cleanup can await the same
  settlement without taking an application wait. A reader, sign-out caller
  or cancel caller that was waiting when Cursor answered, and leaves before
  its receipt, is owed that outcome once, as for any departure. When the
  application returns the registry's sign-in reader in the two microtasks
  after Cursor handed it the terminal, the runtime reports that terminal
  once itself, as `authentication_terminal_unread` on the diagnostics
  channel `agen-ai:agent-runtime:authentication-reader`, and Cursor reports
  nothing. An application that returns its reader after its own cancel's
  receipt still receives the terminal.
- A caller using the raw Cursor driver can pass an optional `signal` in
  the definition supplied to `materialize()`. An already-aborted signal
  rejects before the SDK loads. An abort during loading releases the caller,
  and the driver disposes any instance it acquires afterward.
- A root command's item ends when the run's updates drain. A subagent's tool
  item ends at its own result. An injected second nested shell terminal of
  `head tail` after `head` loses ` tail` on both releases. Neither release
  has a recording of this sequence. Publishing a separate piece when
  native output arrives after its item ended remains open.
- Interruption joins the native result and stream rather than treating the
  cancel acknowledgement as settlement. Close joins in-flight executor
  acquisition and dispatches native teardown before joining pending pulls and
  controls. It does not wait for a caller to
  return its iterator. The turn iterator ends after its terminal output or the
  session's close. Returning the raw iterator releases its pending pull
  immediately and requests cancellation. The session owns native cleanup.
- Keep reading the turn output to let Cursor progress. A paused reader can
  make native callbacks wait for space in the output queue. Interrupt and
  close still settle while reading is paused.
- Steering reports delivery only for native consumption. Headless request
  resolution returns a definitive unavailable result because the SDK provides
  no response channel for those messages.

A native surface inventory, unpublished like the census, records how each
installed SDK export is used and where the SDK exposes other capabilities.

## Validation

```sh
export TMPDIR=$(mktemp -d /tmp/agenai-cursor.XXXXXX)
pnpm --filter @agen-ai/provider-cursor build
pnpm --filter @agen-ai/provider-cursor typecheck
pnpm --filter @agen-ai/provider-cursor test
```

The default suite runs representative coverage: every credential source and
spelling class through the public driver. Cross-products whose factors the code
treats independently run their full set in `tests/exhaustive/`:

```sh
pnpm --filter @agen-ai/provider-cursor test:exhaustive
```

A change to credential source code runs `test:exhaustive` before merge: the
modules under `src/node/` that read a credential source or derive its spellings
(`apiKeys.ts`, `credentials.ts`, `credentialValues.ts`, `declaredForms.ts`,
`sdkAuthStore.ts`, `mcpAuthStore.ts`, `storeFields.ts`, `mcpCredentials.ts`,
`mcpUrl*.ts`, `unlockAttempts.ts`) and the guard that applies them
(`textGuard.ts`). With `AGEN_AI_CASE_LOG=<path>` set, the restructured matrices record each
cell they run with its ordered probes and expected outcomes, and
`node --import tsx tests/support/coverageProof.ts <baseline> <default> <exhaustive>`
shows that the two lanes run exactly the cells of a baseline log, then checks that
it rejects degraded copies of the lanes.

Offline tests use `/testing` with paid Cursor recordings and labeled synthetic
scenarios. The replay's steering acknowledgment, extra prompt appends and cancel
controls are scripted even when the transcript rows come from a paid run. The
recorder removes selected account and credential properties, substitutes local
path prefixes, aliases identifiers and removes the operator's timestamp.

The recordings are excerpts of paid local runs with Cursor SDK 1.4.2: the
SDK's protocol frames, the prompts this repository wrote, and the runs' model
output, which Cursor's Terms of Service assign to the user who recorded it.
They ship in `/testing` under this package's MIT license. Text that Cursor's
service wrote is replaced: the model catalog the scripted SDK lists is
synthetic, as are the summary recording's headings, message framing and
closing note. The provider also matches one phrase of a Cursor SDK warning so
that it can report that warning.

Offline fixtures isolate the home and SDK configuration directories before
loading Cursor or launching fixture processes, and use nothing of the host's
network or repositories: every non-loopback connection is answered as an
unknown host without the host's resolver, `git` ignores its system
configuration and stops at the fixture's scratch root, and the recordings'
`/workspace` is an absent directory inside the fixture. Paid smoke is opt-in
through `AGEN_AI_LIVE_SMOKE=1` and
`pnpm --filter @agen-ai/provider-cursor test:live`.
The API-key and browser enrollment tests use fresh homes for isolation.
They allow fifteen minutes because Cursor fetches the account's marketplace
plugins before the first model call in a fresh home. The stored-login
run requires `GROK_BUILD_API_KEY` and `CURSOR_API_KEY` absent (including case
variants), other credential overrides excluded, `AGEN_AI_CURSOR_OWNER_ATTENDING=1` and
`AGEN_AI_CURSOR_LIVE_HOME` pointing to an isolated home holding the SDK login.
For browser enrollment set `AGEN_AI_LIVE_SMOKE_LOGIN_FLOW=browser`.

The lifecycle mutation sweep's 200 points leave the same nine survivors on SDK
1.4.2 and 1.5.2. Eight are equivalent, because another ledger, join or gate
already covers the mutated line: `no-openings`, `seal-sent`, `closing-join`,
`no-reconfiguring`, `dispose-join`, `dispose-publish-late`,
`S7-identified-gated-on-callback` and `P10-offset-from-position`. Where two of
them guard the same behaviour, a named public test fails once both are removed.
The ninth, `settle-prestart-canceled`, affects only reporting: a reload aborted
during its credential refresh would also report a false
`cursor_sdk_unknown_error`, while the caller still receives the same
`AbortError`. `operationAborts` drives that path and checks its
`cursor_unawaited_*` diagnostics. It has no assertion for `cursor_sdk_*` diagnostics there.
