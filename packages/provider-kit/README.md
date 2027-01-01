# @agen-ai/provider-kit

Shared helpers for authors of native harness providers in the AgenAI Agents SDK.
Its Node entry supports macOS and Linux on Node.js 22 or newer.

| Entry | Use |
| --- | --- |
| `@agen-ai/provider-kit` | Cancellation and cleanup, bounded queues and subscriptions, session binding, event mapping, configuration fields, version advisories, and shared types. |
| `@agen-ai/provider-kit/node` | Executable discovery, child environments, POSIX process groups, canonical JSON, local image verification, Markdown plans, and the publication boundary. |
| `@agen-ai/provider-kit/testing` | Publication fuzz fixtures and the live-smoke settings reader. |

## Launching a harness

Use `resolveHarnessBinary` to find an executable and
`createHarnessEnvironment` to pass through the caller's login environment.
An explicit environment replaces the inherited one. Provider-supplied
credentials overlay the selected environment under the vendor's variable names.
`startHarnessProcess` gives each harness its own POSIX process group.
`terminate()` sends SIGTERM, then SIGKILL after the grace period if needed.

The version helpers parse and compare detected versions. Compatibility
advisories report unknown versions or versions newer than the recorded release.
The provider can use the installed harness in either case.

## Display and diagnostics

A provider can accept a `ProviderDisplayPolicy` for applications that apply
redaction. `createRedactingDisplayPolicy()` redacts display values and returns
`undefined` for sensitive identities. Call the policy on raw harness text
before normalization. When the policy omits an identity, follow the output
kind's refusal path, such as using the harness's own request cancel.
The optional publication boundary checks normalized outputs and keeps
transcript deltas and the original input prompt intact.
Pass `displayTextAlreadyMapped: true` if the provider applies its policy to
raw display values before mapping events and plan artifacts. The boundary then
keeps those values and continues checking identities and artifacts.

The default process stderr mode drains the stream and reports a byte count.
A callback receives raw chunks. With `stderr: 'inherit'`, the child writes
directly to the parent's stderr descriptor and byte counting is unavailable.
`ProviderDiagnostic` carries a reason code, exit code, signal, stderr byte
count, and optional harness log locations.

## Dependent configuration options

`createProviderSelectField` builds one field at a time. Once every field
exists, `attachDependentOptions(catalog, relations)` attaches each controlling
option's dependent menus and returns the re-parsed catalog. A relation names
the controlling field, maps its option IDs to complete entries, and lists the
option IDs to admit first: the current option, then any retention order the
provider keeps. Pass only complete menus, and none for the harness-default
option. The helper sorts entries and their options into canonical order.

Entries are admitted whole and never truncated. The helper visits controlling
fields in catalog order, each field's priority options before the rest in
option order, and each option's entries in `fieldKey` order. An entry with more
than 100 options, or more than remain of the catalog's 5,000 dependent
descriptors, is omitted, and admission continues with the next entry. A
relation's field has its existing entries replaced; entries on other fields are
kept and count against the budget first, so successive calls stay within it. The
current option's entry is also omitted when the final dependent field does not
offer all of it, for example after that field was truncated at 100 options.
Entries for options the field does not offer are ignored, an option without
admitted entries carries no `dependentOptions`, and a reference the catalog
cannot resolve throws the protocol's validation error.

The publication boundary treats `fieldKey` and `defaultOptionId` as identities
and dependent labels and descriptions as display text, as it does for
top-level options. It drops an entry whole when one of its option IDs or its
default may not be shown, so that menu reads as unknown.

## One approved native session

Applications should use their provider's factory and offline reader. The following ports
are for provider authors. They keep consent outside serializable session configuration.

1. Use `createControlledProvider` from `@agen-ai/provider-kit/node` with a provider schema,
   a materializer and the application's two synchronous readers. Register a private instance
   for one launch. Its materializer must defer native discovery, own every probe and retain
   cleanup until disposal. Use a fresh instance for another launch.
2. Discover in the canonical directory. Retain account, source, policy and runtime facts
   privately. Return a bounded menu of complete choices and a safe runtime description.
   Call `check()` after asynchronous reads. Missing authority or cancellation prevents use.
3. Validate the whole choice in `prepare`. Reject unknown fields. Build protocol selections
   with `buildControlConfiguration` and describe the receipt fields. Review the frozen
   proposal in the application. Return the identical approval handle only while the
   principal, instance, session, directory and proposal remain authorized.
4. Send `launch.configuration` to the standalone host or `launch.sessionConfiguration` to
   the direct adapter. Use the approved session ID and pass `launch.interactionMode` in
   the object form of the turn. Keep idle parking off. Opening interactions require the
   direct adapter. The controlled port captures the text and turn fields synchronously
   before calling host consent readers. Only the signal and start observer remain live.
   The earlier of the launch expiry and the turn's optional `deadlineAt` limits
   dispatch and subsequent grants. Neither clock restarts during verification.
   Preserve the harness's questions and approval prompts.
5. In the driver, obtain the current execution after admission. Recheck provider-specific
   facts in the source's synchronous `check` port. Observe only the original native operation.
   Validate the final immutable frame. Pass its `{ field, destination, value }` entries to
   `reserveSend(entries)`. They become visible together with dispatch only if the final
   consent check succeeds. Use `observer.sent` separately for startup values. Write the
   primary frame with no callbacks or waits after reservation. A throw after reservation
   leaves delivery uncertain. Never replay the Task.
   For later requests, translate the native decision before checking consent. Call
   `check()` after host callbacks and queue waits, immediately before handing over a grant,
   answer or lasting settings change. Keep one-shot refusals and cancellation available
   after revocation. Only the provider knows how a native reply affects the session.
   The kit tracks terminal output using the existing reader.
6. If opening fails with unfinished cleanup, retain the error and call its `retryCleanup()`.
   A direct adapter caller can verify ownership with
   `isAgentProviderSessionCleanupErrorFor(error, input)` from `@agen-ai/agent-runtime`
   using the exact object passed to `createSession`. The retry only finishes cleanup.
   It cannot reopen the session or send the Task. Disposing the controlled instance
   also starts or joins that same retry. If it fails, disposal reports `session opening`
   as owed and the instance ID stays reserved. Retry disposal after resolving the cause.
7. Close any returned session and dispose the instance even after a failure. Disposing
   during opening revokes authorization immediately. An in-flight reply can still identify
   the session the provider must close before the opening records its refusal. Inspect
   `launch.receipt()` after cleanup. Retain the cleanup owner for any remaining debt. Parse saved receipts with
   the provider's portable reader, which uses `parseControlReceipt` from the kit root.
   Authenticate storage and compare approved identities separately. A parsed record cannot
   authorize execution or prove the source of the data.

### Structured Tasks

An adapter must explicitly opt in at the scope of its native structured output capability.
Pass `output` at preparation. Review the immutable request from `launch.readOutput()` privately
before approval. Supply it at session creation for session scope or on the first turn for
turn scope. Keep the other input free of output overrides. The approval covers only that
launch. Portable proposals identify the scope and omit the schema.

For session scope, check the exact request with `execution.checkSessionOutput(request)` at
the native opening writer. At the first send, use
`execution.reserveSend(entries, { turnId, output })` with the actual request. Reuse the
existing terminal reader. Validate the original result without an extra turn or a text repair.
Check provider support before requesting a structured Task.

### Changing a receipt inventory

Keep the version 1 envelope. The original field inventory has no `schemaRevision`.
Give an expanded schema an explicit `schemaRevision` starting at 2 and keep the previous
schema for offline use. Pass it as the third argument to
`parseControlReceipt(current, value, previous)`. The revision selects one reader before
reconstruction. Replaying an old selection with new inherited fields changes its meaning.
Keep `revision` for the observation counter. Authenticate stored records separately.

## Live smoke settings

A provider's live tests call `readLiveSmokeSettings(providerKey)` and skip
with the returned reason when disabled. Unit tests use ordinary local child
processes and synthetic fixtures.

| Variable | Purpose |
| --- | --- |
| `AGEN_AI_LIVE_SMOKE=1` | Opt in to paid harness traffic and workspace writes. |
| `AGEN_AI_LIVE_SMOKE_PROVIDERS` | Optional comma-separated provider keys. |
| `AGEN_AI_LIVE_SMOKE_WORKSPACE` | Optional existing absolute working directory. |
| `AGEN_AI_LIVE_SMOKE_KEEP=1` | Keep the temporary workspace when the test creates one. |
| `AGEN_AI_LIVE_SMOKE_TIMEOUT_MS` | Per-smoke timeout, default 300,000 ms. |
| `AGEN_AI_LIVE_SMOKE_MODEL` | Optional model option ID. |
| `AGEN_AI_LIVE_SMOKE_CREDENTIALS` | `api-key`, `harness-login`, or `both`. Defaults to `both` when a recognized vendor API key variable is present and to `harness-login` otherwise. |
| `AGEN_AI_LIVE_SMOKE_LOGIN_FLOW` | Opt in to an interactive `device_code`, `browser`, or `terminal` login. Provider smokes use a temporary harness home where supported. |

`AGEN_AI_CODEX_BINARY`, `AGEN_AI_GROK_BUILD_BINARY`,
`AGEN_AI_OPENCODE_BINARY`, and `AGEN_AI_CLAUDE_CODE_EXECUTABLE`
accept absolute executable overrides. API keys use vendor variables such as
`OPENAI_API_KEY`, `XAI_API_KEY`, `CURSOR_API_KEY`, and `ANTHROPIC_API_KEY`.
Without `apiKeyVariables`, each provider key uses the variable names its
provider's `ProviderDescription` lists for the API-key route; OpenCode's
closing entry for any other provider variable is prose, not a name. Use
`apiKeyVariables` when a provider supports additional vendor variable names.

From the SDK repository:

```sh
pnpm --filter @agen-ai/provider-kit build
pnpm --filter @agen-ai/provider-kit typecheck
pnpm --filter @agen-ai/provider-kit test
```
