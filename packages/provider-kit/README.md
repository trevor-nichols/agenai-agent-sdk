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
