# Native settings for one Local session

These 77 cases cover **SDK 0.5.5 candidate** controlled providers, one fresh session and its
first Task. See the [upgrade guide](../UPGRADING-TO-0.5.5.md) for the opt-in API and
[provider capabilities](provider-capabilities.md) for the ordinary drivers.

## Reading the evidence

Read across each row. The native column names an input or operation in the reviewed harness.
The availability column describes what this SDK can deliver. The last column distinguishes
native reports from missing evidence. For example, Cursor can receive a request to exclude
`webSearch`. An incomplete tool inventory and a successful run without searches still
leave removal unverified.

- **Supported** means the SDK can send the approved choice from a fresh menu.
  **Conditional** identifies an additional dependency. **Partial** limits delivery to the
  stated subset. **Unsupported** means the controlled SDK offers no such
  selection, even when a native flag or a TypeScript field exists. **Automatic** describes
  an SDK operation. **Observation** requires no setting.
- **Open** precedes the first Task. **Run** starts with the first send. **Close** includes
  disposal. **Discovery** uses a separate probe before the approved session. **None** means
  the controlled SDK cannot confirm the setting. A sent option proves only what reached
  that interface. A report can confirm a value. Actual use or enforcement needs separate
  evidence from the same session.
- Pass only eligible startup fields to `requireBeforeInput`. Missing required reports,
  impossible timing and known conflicts must stop input. Keep later conflicts, partial
  output and cleanup separate. Compare the final receipt with the original approval.
- **Source** describes a declaration or mapping. **Fixture** uses a scripted peer or
  recorded reply. **Installed offline** exercises a real library or executable locally.
  **Live** covers only the named model, route and runtime. The [baseline tests](#reproduce-the-baseline)
  cover SDK 0.5.4 behavior. They cannot qualify a controlled session.

The 31 December 2026 review used macOS arm64 and Node.js 24.22.2 unless stated otherwise.
Versions identify observations. Login and API key are separate routes. Discover again and
renew consent after a runtime, account, workspace, policy or source change.

Unless specified, omission preserves the current default. Never equate omission with an
explicit default, false, zero, an empty list or a reset. Use a complete eligible combination
from one discovery response or bounded sequence of pages. The examples below use native field
names. They do not authorize arbitrary configuration, environment variables or command flags.

## Codex

[Codex driver](harnesses/codex.md) · `@agen-ai/provider-codex` · `codex` · app-server v2
over stdio · ChatGPT login or OpenAI API key. The CLI supplies the server. Recordings cover
0.167.2 and 0.172.0. The 0.180.0 review used CLI version detection and
[release source](https://github.com/openai/codex/tree/cc8ab2ea5654c15673ca3095fee461c88429a0c3/codex-rs).

Discover without starting a thread. Intersect the working directory's configuration layers,
policy requirements, permission profiles and presets. An empty allowlist excludes every option.
An omitted allowlist leaves the ordinary choices eligible. A capability hint cannot confirm a registered tool.
Open writes use `thread/start` and turn writes use `turn/start`.
Only `model`, `approvalPolicy`, `approvalsReviewer`, `access` and `serviceTier` can require
pre-input confirmation. Keep the original turn selection alongside the control receipt.

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| CX01 | Dispatch `model` at open and turn. | **Supported** · Required visible `model/list` row. Keep the picker ID separate. Reject ambiguous aliases and changed pages. | **Open** checks the model, provider, directory and fresh root thread. Verify the primary turn separately. |
| CX02 | Turn `effort`. | **Supported** · Required exact effort ID from that model, including unfamiliar advertised IDs. | **Run** needs a correlated settings update or active thread read. Opening `reasoningEffort` is a default. |
| CX03 | `approvalPolicy` at open and turn. | **Supported** · `on-request` or `never`. | **Open** checks the resolved policy. Only a native request and answer establish a decision. |
| CX04 | `approvalsReviewer` at open and turn. | **Conditional** · `user` or `auto_review` requires explicit `on-request`. | **Open** checks the reviewer. Individual reviews require run evidence. |
| CX05 | Open `sandbox`. Omit turn `sandboxPolicy`. | **Conditional** · `read-only` or `workspace-write`. Explicit writes can use a fresh directory with verified base layers. Inherited writes require exact trust. | **Open** checks roots and network scope. Refuse earlier if launch might change trust or load unapproved sources. |
| CX06 | `permissions` at open and turn instead of a sandbox mode. | **Partial** · Listed built-ins `:read-only` and `:workspace` only. The latter needs exact trust. | **Open** requires matching `activePermissionProfile.id`, no extension, approved sources and matching boundaries. |
| CX07 | Open `serviceTier`. No turn override. | **Conditional** · Inherit by omission or select listed standard (`"default"`) or a named tier after feature checks. | **Open** requires the explicit tier. A requested `fast` may report `priority`. A dropped tier stops input. Billing remains unknown. |
| CX08 | Turn `collaborationMode` with nested model, effort and null `developer_instructions`. | **Conditional** · Omit or send Default or Plan. Reject a preset forcing another model or effort before opening. | **Run** can report the mode and nested pair in a correlated `thread/settings/updated`. A preset alone cannot confirm the turn. |
| CX09 | Turn `summary` of `auto`, `concise`, `detailed` or `none`. | **Unsupported** · Preparation rejects it without model eligibility. | **None** · No turn summary setting readback. |
| CX10 | Open `config.model_verbosity` of `low`, `medium` or `high`. | **Unsupported** · Preparation rejects it without model eligibility. | **None** · No resolved verbosity. |
| CX11 | Open `config.web_search`. | **Conditional** · Send `disabled`, `cached`, `indexed` or `live` when offered by provider and policy. | **None** · Resolution after policy and actual searches remain unverified. Command networking is independent. |
| CX12 | Open Boolean `config.features.shell_tool`. | **Unsupported** · Registry data alone cannot qualify the shell for the model and environment. | **None** · Need effective shell inventory. |
| CX13 | Open Boolean `config.features.view_image`. | **Unsupported** · Preparation rejects the viewer preference. | **None** · Need effective image viewer inventory. |
| CX14 | Open Boolean `config.features.image_generation`. | **Conditional** · Send an offered Boolean, including `false`, after provider, feature and policy checks. | **None** · Account and model eligibility, effective inventory and use remain unconfirmed. |
| CX15 | Open Boolean `config.tools.update_plan.enabled`. | **Unsupported** · Preparation rejects the checklist preference. | **None** · Check availability separately. Plan can refuse checklist use. |
| CX16 | Open Boolean `config.tools.experimental_request_user_input.enabled`. | **Unsupported** · Default mode also depends on `features.default_mode_request_user_input`. | **None** · An actual question requires a run event. |

Reject conflicting dotted keys and null configuration resets. A thread-only notification needs
an unambiguous primary turn interval. Preserve reroutes. A child, later turn or silent setting
cannot fill a gap. Granular approvals, command networking, delegation, memory, context and external
sources lack verified precedence. A zero post-turn compaction trigger says nothing about other triggers.

### Codex qualification

The 0.180.0 uncredentialed sample in `tests/support/controls/0.180.0/` records
`gpt-6.3-astra` with default effort `low`, tier `priority`, no default tier and
Plan effort `medium`. A separate signed-out opening check exercised the two private
home layouts on the same binary. See [fresh workspaces](harnesses/codex.md#open-a-fresh-writable-workspace).
The table below uses scripted peers. In a separate earlier 0.5.5 candidate, one live
API-key Task on 0.180.0 matched `gpt-6.3-astra`, low effort, policy, reviewer and
workspace-write (CX01–05). No file operation or live ChatGPT route was tested.

| Cases | Route and tested result | Evidence in `packages/provider-codex/tests/` |
| --- | --- | --- |
| CX01–02 | Synthetic ChatGPT and key. `gpt-5.6-luna` at `low`, with opening default `medium`. The two observations remain independent. | `controlledRelease`, `controlledDiscovery`, `controlledObservation` |
| CX03–06 | Scripted ChatGPT and key. Check policy, reviewer and resolved boundaries. Explicit sandbox writes can use a fresh directory with only base layers. Inherited writes and `:workspace` need exact trust. Changed sources or fallback stop dispatch. | `controlledAdmission`, `controlledDiscovery`, `controlledWrite`, `controlledWorkspace` |
| CX07–08 | Scripted ChatGPT. Check `priority` with explicit Default and standard with compatible Plan. A tier dropped by the peer stops input. | `controlledAdmission`, `controlReceipt` and the host consumer |
| CX09–16 | Scripted ChatGPT. Send listed search modes and eligible image-generation preferences including `false`. Resolution and use remain unavailable. Exclude the remaining preferences without independent eligibility. | `controlledPreferences`, `controlReceipt` |

## Cursor Local

[Cursor driver](harnesses/cursor.md) · `@agen-ai/provider-cursor` · `cursor_sdk` · in-process
`@cursor/sdk` using SDK login or API key, without a separate CLI. The optional peer floor is
1.4.2. Run recordings reach 1.5.2. Independent declaration and offline Local checks cover
1.5.3 and 1.7.0. The [controlled driver](harnesses/cursor.md#approve-one-local-run) checks
the model catalog at discovery, before creation and again before the primary send.

Pass `cursorTeamId` to scope both `Cursor.models.list` and `Agent.create` to the same native
`teamId`. Keep the account fixed for both calls. The first send uses
`agent.send`. Snapshot its handle and `wait()` result separately even if they share a model object.
Require the bound agent, equal run IDs and a consistent request ID from either surface.

A catalog can repeat a descriptive alias within or across rows. Only a unique canonical
ID is selectable. A name used as both an alias and a canonical ID makes native lookup
ambiguous. Refuse that catalog even when the conflicting row would otherwise be hidden.
For example, standard/slow, standard/fast and extended/slow do not authorize extended/fast.
Only `model` can require pre-input confirmation.

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| CU01 | Create `model.id` and ordered string `params`. | **Supported** · Required canonical model. Choose a complete variant or omit parameters for a unique default. Clear stale parameters and Max on model change. | **Open** checks `agent.model` if present or required. **Run** compares `Run.model` and `RunResult.model` independently. |
| CU02 | Create Boolean `model.maxMode`. | **Conditional** · A Max variant requires explicit `true`. Reject ambiguous variants. Preserve omitted, Boolean false and string parameter `"false"` separately. | **Open** as part of `model` only. **Run** compares Max on both model reports. |
| CU03 | Create `tools`. | **Supported** · Omit to inherit or send a list of known built-ins, including `[]`. | **Run** may report `system/init.tools`. A missing or partial list cannot prove removal. An empty list differs from a missing report. |
| CU04 | Create `disallowedTools`. | **Supported** · Separate exclusions include `webSearch`, `webFetch` and `task`. Empty excludes none. Cursor expands `shell` and `mcp`. | **Run** may report primary inventory. Verify exclusions win overlaps and each filter took effect. Child tools remain independent. |
| CU05 | Create `local.settingSources`. | **Supported** · Omission sends project, user, team, mdm and plugins. An explicit `[]` stays empty. | **None** · Loaded sources remain unknown. Inline MCP servers and file access are independent. |
| CU06 | Create Boolean `local.sandboxOptions.enabled`. | **Conditional** · Enabling requires macOS or Linux and host `sandboxReady` for a provisioned helper and policy. | **None** · Refuse initialization failure. Helper readiness cannot establish shell enforcement. |
| CU07 | Create Boolean `local.autoReview`. | **Supported** · Send either Boolean. | **None** · Need effective team policy and classifier availability. Individual reviews require run events. |
| CU08 | Create Boolean `local.enableAgentRetries`. | **Supported** · Send either Boolean. | **None** · One send can include native recovery. Actual retries need separate evidence. |
| CU09 | Send `mode`. | **Supported** · `agent` by default or `plan`. | **None** · No primary mode confirmation. Checklists and questions are separate. |
| CU10 | Send positive integer `limits.maxSteps`. | **Unsupported** · Cursor 1.7.0 accepts the option offline. | **None** · Post-call checks can overshoot. Preserve `run_limit_reached`, partial output and usage when qualifying it. |
| CU11 | Send positive integer `limits.maxOutputTokens`. | **Unsupported** · Cursor 1.7.0 forwards it to the executor. | **None** · Main loop only. Account refusal and post-call overshoot need separate checks. |
| CU12 | `local.onMcpElicitation` for URL requests. | **Unsupported** · No controlled callback. | **None** · Need private request identity, including children. Acceptance can retry a tool. Keep authentication separate. |
| CU13 | `local.onToolApproval` for selected operations. | **Unsupported** · No controlled callback. | **None** · Need once-only delivery even without a tool-call ID. Check child identity, cancellation and interruption. |
| CU14 | Send `outputSchema` for a separately approved root object on an eligible Claude, GPT or Grok model. | **Unsupported** · Offline parsing of synthetic replies cannot establish model eligibility. | **None** · Qualification must preserve the result, `structured_output_not_json` or `structured_output_schema_mismatch`. No child inheritance or repair. |
| CU15 | Send `signal` for cancellation. | **Unsupported** · No selectable send signal. Lifecycle interruption and disposal remain available. | **None** · Check rejection before acceptance and `ABORT_ERR` after start separately. Close must await background disposal. |

A missing Auto choice can produce `cursor_model_required` despite valid authentication.
Do not infer availability from a limited catalog. Defer `local.subagentInherit` until workspace
and executor effects are documented for the chosen route.

### Cursor qualification

Installed offline checks on 1.5.3 and 1.7.0 preserved separate allow and exclusion lists
at an inert executor. The 1.7.0 executor also received limits and callback functions.
That test invoked no callbacks and returned no tool inventory. A separate earlier 0.5.5
candidate completed one live API-key Task with Cursor 1.7.0, `grok-4.7` and low effort
(CU01). It did not establish enforcement of the other options.

| Cases | Observations and limits | Evidence |
| --- | --- | --- |
| CU01–02 | Local on macOS arm64, 1.4.2, 1.5.3 and 1.7.0. A scripted team catalog for `tern-2` and an inert executor exercised Fast, default and Max. Only the model can require a pre-input report. | `variants`, `controls`, `runSelectionPlatform`, `controlAuthority` |
| CU03–09 | All 19 known built-in names, separate filters, explicit empty lists, Boolean options and Plan reach the original SDK options. Primary inventory is independent and may be partial. No enforcement claim. | `controls` and `controlReceipt` |
| CU10–15 | Unavailable for controlled selection. Local 1.7.0 offline probes exercised limit errors, cancellation, schema outcomes and private callbacks. Account enforcement, callback delivery and child scope remain unverified. A failed executor release cannot be confirmed by repeating disposal. | Offline Local qualification, `controls` and `closeOutcome` |

## Claude Code

[Claude Code driver](harnesses/claude-code.md) · `@agen-ai/provider-claude-code` · `claude_code`
· native login or API key through `@anthropic-ai/claude-agent-sdk` and its spawned CLI.
The required peer floor is 0.3.328. Public samples use CLI 2.1.328. Recordings reach SDK
0.3.351 and CLI 2.1.351 on Linux x64 with Node.js 24.18.0.
SDK 0.3.358 names bundled CLI 2.1.358. The external CLI version also read 2.1.358.
The shared development lock stays at 0.3.328 for the frozen Linux qualification. SDKs
0.3.328, 0.3.353 and 0.3.358 passed the focused controls and outcome matrix with scripted
CLI inputs. The matching signed-out native binaries also passed the targeted startup
probes on macOS arm64. The full native inventory remains unverified. In a separate earlier
0.5.5 candidate, one live API-key Task with SDK 0.3.358 and CLI 2.1.358 matched `opus`,
low effort and default permission mode (CC01–02, CC10). That result does not cover login
or enforcement of other settings. `conversation_ended` preserves partial output and usage
with a provider failure.

**Controlled scope.** Both first-party routes require [the same source policy](harnesses/claude-code.md#one-controlled-local-session).
The native SDK can send project and local layers via argv. It can also send an MCP
definition or inline settings through initialize. Offline transport checks on 0.3.353 and
0.3.358 do not qualify those inputs for this controlled provider. Never change funding
routes to work around a refusal.
Empty allow and deny arrays, an empty server map and enabled persistence can produce no
flag. Their receipt records SDK option delivery only.

Pre-input requirements may name `effort`, `permissionMode`, `hooksApplied`, `hooks`,
`permissionRules`, `autoCompactEnabled`, `autoCompactThreshold` or `fastModeState`.
Requiring an observation such as `autoCompactEnabled` cannot establish every part of a
selection such as `compaction`.

`controlledDiscovery` checks login and key projections. `controlledLaunch` checks actual
arguments. `controlledStartup` checks settings and optional reads. `controlledReplay`
checks admission and offline history. External CLI startup probes use synthetic state and no Task.

`controlledEvidence` covers primary model reports that arrive before Claude echoes the
prompt ID. A conflicting report invalidates the selection even if a later initialization
matches. A batch or autonomous result that consumes the approved prompt without a separate
outcome ends the turn with `claude_code_ambiguous_result`. So does an anonymous primary
result with no start marker after dispatch. The driver preserves query usage when
the session ID matches and withholds the ambiguous turn's delta. An echo in either
prompt ID field can establish delivery. Do not retry automatically.

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| CC01 | Query `model` from a native selector. | **Supported** · Required concrete target. An alias needs a concrete `resolvedModel`. `claude-default` is excluded. | **Run** checks primary `system/init` on the reserved session. Open rechecks the menu and can reject contradictions. Correlated assistant output can show use. Later reports can disprove the choice. |
| CC02 | Query `effort`. | **Conditional** · Only levels listed for the selected model. A low/high row excludes medium. Missing levels permit inheritance only. | **Open** may report `getSettings().applied.effort`. Any pre-input `system/init.effort`, including null, must agree with an explicit choice. After dispatch it describes the next message. |
| CC03 | Reserve `sessionId` and bind executable, directory and storage. | **Automatic** · Fresh query with inspected spawn and generated reservation. No prewarmed session. | **Run** binds the ID from a native frame. Spawn and startup checks alone cannot confirm ownership. |
| CC04 | Query `tools`. | **Supported** · Omit for no tools argument or send `'preset'`, a named list or `[]`. | **Run** may report the original `system/init.tools` inventory. A partial list cannot prove absence. |
| CC05 | Query `disallowedTools` and `allowedTools`. | **Partial** · Known whole names such as `WebSearch` and `WebFetch`. Denials also admit `Agent(fork)` and `mcp__*`. Allowing a name grants approval. | **Open** may report a rule count. **Run** may report inventory. Neither proves individual rules took effect or that networking is isolated. |
| CC06 | Query `settingSources` for native layers or an empty list. | **Partial** · Both routes require explicit `[]`. Omission and custom layers are unavailable. | **Open** checks `getSettings().sources` and rechecks before input. Only flag and policy sources may remain. No confirmation of all loaded content. |
| CC07 | Query `strictMcpConfig`. | **Partial** · Required `true` with the empty map in CC07a. | **None** · A checked strict flag cannot establish effective server inventory. |
| CC07a | Query `mcpServers` by argument or initialize payload. | **Partial** · Required `'empty'` maps to `{}` with no server argument. No custom servers or initialize delivery. | **Run** may report connection statuses, possibly partial. A positive `mcp_servers_applied` at startup contradicts the approved delivery. |
| CC08 | Native settings via argv or initialize. | **Partial** · Inspected argv Booleans for memory, automatic compaction and Fast only. No transport fallback. | **None** for the payload. Positive `settings_applied` would indicate unexpected initialize delivery. SDK 0.3.328 lacks this declaration. See CC14–16 and CC21 for separate reports. |
| CC09 | Plugins via `pluginDelivery`. | **Unsupported** · No custom plugin payload. | **None** · A positive `plugins_applied` is unexpected. Effective plugin inventory is unverified. |
| CC09a | Native hooks. | **Unsupported** · No custom hooks. | **Open** may independently report `hooks_applied` and a `getHooksListing()` count. Neither proves execution. |
| CC10 | Startup `permissionMode`. | **Conditional** · Offered `default` (manual), `acceptEdits`, `plan` or `dontAsk`. Plan needs its entry and exit tools. | **Open** requires matching `current_permission_mode` for every explicit mode. A setter or later stream cannot supply startup proof. |
| CC11 | Startup `auto`. | **Conditional** · Requires an offered mode, explicit model support and policy eligibility. | **Open** requires matching mode. Classifier activity and fallback need separate evidence. Preserve questions and Plan review. |
| CC12 | Startup `bypassPermissions`. | **Conditional** · Offered mode only, excluded for root. Only this mode gets `allowDangerouslySkipPermissions`. | **Open** requires matching mode. Managed restrictions still apply. |
| CC13 | Boolean `settings.autoMemoryEnabled`. | **Supported** · Send either Boolean via argv. | **None** · Need effective settings. Separate initial files, session persistence and actual memory use. |
| CC13a | `settings.autoMemoryDirectory` and `plansDirectory`. | **Unsupported** · No selectable paths. The host owns directories and seeding. | **None** · Need resolved locations and fresh, seeded or inherited state. |
| CC14 | Automatic compaction. | **Supported** · Send `settings.autoCompactEnabled: true`. | **Open** may report `isAutoCompactEnabled` and a threshold. A contradictory Boolean stops input. A setting cannot prove a trigger fired. |
| CC15 | Manual-only compaction. | **Supported** · Send `settings.autoCompactEnabled: false` plus `DISABLE_AUTO_COMPACT=1`. Reject conflicting environment. | **Open** may report automatic compaction off. Manual availability remains unverified. |
| CC16 | Disabled compaction. | **Supported** · Send `settings.autoCompactEnabled: false` plus `DISABLE_COMPACT=1`. Reject conflicting environment. | **Open** may report automatic compaction off. This cannot confirm every trigger is disabled. |
| CC16a | `settings.autoCompactWindow` or `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`. | **Unsupported** · No window or percentage tuning. | **Open** may independently report `autoCompactThreshold`. A token count cannot verify a percentage after model overrides. |
| CC17 | Query `maxTurns` for agentic rounds. | **Supported** · Positive integer in `executionLimits`. | **Run** may report `error_max_turns` or `max_turns`. Preserve partial usage. No pre-input limit readback. |
| CC18 | Query `maxBudgetUsd` for estimated spending. | **Supported** · Positive finite USD amount in `executionLimits`. | **Run** may report `error_max_budget_usd` or `budget_exhausted`. Spending can overshoot. Preserve the actual stop reason. |
| CC19 | Query `taskBudget.total` for token pacing. | **Supported** · Positive integer in `executionLimits`. | **None** · No native pacing report or hard token ceiling. |
| CC20 | Adaptive, enabled or disabled thinking. | **Conditional** · Adaptive and disabled each need positive model support. Fixed thinking needs a positive budget and explicit lack of adaptive support. Only adaptive or enabled permits summarized or omitted display. | **None** · Spawn checks the exact flags to reject conversion to adaptive. Effective thinking remains unverified. |
| CC21 | Boolean `settings.fastMode`. | **Conditional** · Requires positive model support for either Boolean. | **Open** or **Run** may report `on`, `off` or `cooldown`. An active report contradicts explicit opt-out. No speed guarantee. |
| CC22 | Native `--restricted`. | **Unsupported** · No restricted launch option. | **None** · Changed tools alone cannot verify startup mode or compatibility with approved sources. |
| CC22a | Native sandbox settings. | **Unsupported** · No sandbox selector. | **None** · Need platform-specific enforcement and refusal when initialization fails. |
| CC22b | `permissionPrompts: "none"`. | **Unsupported** · The controlled driver keeps the permission handler. `dontAsk` is a distinct mode. | **None** · Need independent evidence of permission behavior and remaining questions. |
| CC23 | Structured `outputFormat`. | **Unsupported** · The controlled session accepts a text Task only. | **None** · A separate structured query needs reproduction of the 0.3.353 filtered-reply failure and a passing SDK and CLI pair. |

A five-hour quota stop overrides a success-shaped result. Keep original usage and limit subtypes.
The SDK 0.3.358 initialize type omits `current_permission_mode`. Its streamed `permissionMode`
cannot satisfy a pre-input requirement.

## Grok Build

[Grok Build driver](harnesses/grok-build.md) · `@agen-ai/provider-grok-build` · `grok_build`
· native login or API key · Agent Client Protocol (ACP) 1 over stdio. Recordings reach CLI
1.0.89. Unified CLI 2.0.31 (public 1.0.122, build `6601fc1d2a9d`) returned a different
UUID from the one requested by a macOS API-key probe. The strict policy refuses this
response. That probe sent no prompt and its cleanup was unconfirmed. [Grok's ACP example](https://docs.grok.com/build/cli/headless-scripting)
uses the returned session ID. For that workflow, explicitly authorize provider assignment
before discovery and again for the Trial. Never treat a rewritten reservation as consent.

A separate installed 0.5.5 candidate completed one API-key Task with provider assignment
on unified 2.0.31, macOS arm64. The host verified the saved ID before sending input.
The selected `grok-4.6`, sampling model and `low` effort matched. The reply, receipt replay
and cleanup passed. This check did not exercise cached login, tools or other model pairs.

**Implemented scope.** [Controlled sessions](harnesses/grok-build.md#approve-one-reserved-session)
require an existing cached login or explicit API key and a matching private `_x.ai/auth/info`
read after authentication and before input. Rotate the host revision on any account, funding,
source or policy change. The SDK checks the executable, directories and known Grok settings
files for drift. The application still owns the approved contents and private environment.
An empty probe measures model defaults before writing effort options. A missing or unstable
pair never qualifies. A native trust request blocks discovery. On a pre-reserved Trial it needs a direct
opening interaction handler. Provider assignment refuses unbound opening interactions.

`controlledRequests` checks the prompt ID in primary queue and session updates and the
parent prompt ID on direct child spawns. It also checks that a primary permission request
cannot use a tool call attributed to a background prompt, in either arrival order.
A contradiction blocks pending and future grants while the reader continues to collect
the result and usage. Each nested agent can use its own prompt and tool call IDs.

Separate signed-out, offline checks on unified 2.0.31 reached ACP initialization with the
update flag and all six mode inputs in GB08–09, one mode per process. The normalized
handshakes did not distinguish the modes. A multi-key settings fixture included a 65%
threshold but returned no threshold value. These checks stopped before authentication,
session creation and tool execution.

| Cases | Available evidence |
| --- | --- |
| GB01–GB05 | `controlledLaunch`, `controlledOwnership`, `controlledAssigned` and `controlledSelection` exercise synthetic ACP frames, real serialization and an earlier recorded menu. Model and effort verification uses the specific sampling model for the pair. |
| GB06–GB07 | `controlledPrompt`, `controlledReceipt` and `controlledLifecycle` verify prompt correlation, refusal, usage and cleanup. An uncertain reservation stays owed even after process exit. |
| Launch modes (GB08) | `controlledLaunch` checks help, settings conflicts and launch flags. No effective mode confirmation. |
| GB09–GB17 | Unavailable. The signed-out unified probes distinguished threshold syntax, tool spellings and a memory command-list change. They established no effective limit, tool restriction or sandbox result. |

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| GB01 | Root options and `agent --no-leader stdio`. Unified 2.0.31 also accepted `--no-auto-update` at initialization. | **Partial** · SDK checks version and help, then launches with `--no-leader`. Update suppression is excluded by SDK policy. | **Open** requires ACP 1, advertised close and matching `agentInfo.version` or `_meta.agentVersion`. Reject conflicting claims. No update behavior was demonstrated. |
| GB02 | Fresh `session/new._meta.sessionId` or a provider-assigned ID. | **Supported** · Reserve by default. With explicit `sessionIdentity: 'provider-assigned'` at construction and selection, omit the reservation. | **Open** requires exact reservation equality or independent assignment checks, plus idle session information. See ownership checks below. |
| GB03 | Authenticated `_x.ai/models/list` and `configOptions`. | **Automatic** · Intersect the lists. Probe `model` first via `session/set_config_option` in an empty session. | **Discovery** checks any early catalog against the authenticated list. Replace full options and settle notifications before the next write. |
| GB04 | Probe `reasoning_effort` by option ID after model. | **Automatic** · Verify model-only defaults first. Restore model then effort. Exclude untested pairs and retire uncertain probes. | **Discovery** compares changes, idle session info and the sampling model for each pair. Recheck the restored state. |
| GB05 | Open `session/new` with `_meta.modelId` and mapped `_meta.reasoningEffort`. | **Conditional** · Send only a verified pair. Omit effort only for verified inheritance. | **Open** rechecks the pair and sampling model. Refuse dropped effort. **Run** compares any `session/prompt._meta.modelId` with the sampling model. Picker, display and usage IDs can differ. |
| GB06 | Original `session/prompt._meta.usage`. | **Observation** · No usage setting. Preserve absent, unrecognized and invalid reports separately. | **Run** may supply a per-prompt delta. Descendant scope is unknown. Never add it to cumulative `turn_completed` snapshots. |
| GB07 | Close the owned session. | **Automatic** · Cleanup requires independently verified ownership. Never close an unverified ID. | **Close** acknowledgment, `x.ai/closeOutcome`, process exit and outstanding cleanup are separate. None proves deletion. |
| GB08 | Root `--permission-mode` of `default`, `auto` or `bypassPermissions`. | **Conditional** · Omit to inherit. Explicit modes require unambiguous help and no nonempty known settings files, even for unrelated plugins. | **None** · A contrary session header can disprove the request. Auto still needs matching client identity, fallback, denial and failure evidence. |
| GB09 | Unified 2.0.31 also initialized with `acceptEdits`, `dontAsk` and `plan`. | **Unsupported** · SDK excludes these modes. | **None** · Need effective ACP decisions and Plan transitions, including restoration. |
| GB10 | `session.auto_compact_threshold_percent` in a settings layer. Unified 2.0.31 initialized with 65. | **Unsupported** · No selector or exact percentage check. | **None** · Scripted readback only. Require `_x.ai/session/info` to match session, directory and `context.autoCompactThresholdPercent` after overrides. Test integers 0–100. Zero has no verified off meaning. |
| GB11 | `--disable-web-search` covers search and fetch in help. ACP initialization accepted it. | **Unsupported** · No combined or independent switches. | **None** · Need both inventories and domain restrictions. X tools and shell networking remain independent. |
| GB12 | CLI parser accepts `--no-memory`. | **Unsupported** · No memory selector. | **None** · A multi-key fixture changed the command list. Need effective memory state after policy and pins. |
| GB13 | CLI lists `--no-subagents`. | **Unsupported** · No delegation selector. | **None** · Need spawn availability and child-type limits. Depth one can allow children. |
| GB14 | CLI lists `--no-plan`. | **Unsupported** · No Plan suppression selector. | **None** · Need Plan transitions and workflow execution evidence independently. |
| GB15 | `--disallowedTools` aliases deny rules. `--disallowed-tools` filters inventory. | **Unsupported** · No rule or filter selector. | **None** · ACP initialization accepted deny and filter inputs without a complete inventory. Verify native IDs. Display names such as `Read` can match nothing. |
| GB16 | CLI lists `--sandbox` and native profiles. | **Unsupported** · No sandbox selector. | **None** · Need platform-specific coverage for the ACP process and its tools. |
| GB17 | Instruction, skill, hook, plugin, agent and MCP registries. | **Unsupported** · No selectable registries. The SDK sends `mcpServers: []` on creation. | **None** · Need each effective inventory. An empty client list cannot exclude server entries. |

**GB02 ownership checks.** In both policies, `_x.ai/session/info` must match the ID and
directory with `turnIndex === 0` and `context.toolCallCount === 0`. The separate `turns`
count can include startup reminders and must stay consistent through dispatch when reported.
Assignment additionally needs an isolated home and workspace, an empty `_x.ai/sessions/list`
before creation, matching creation detail, an empty queue and one new local idle resident.
Verify the roster again before input. Keep the verified binding separate from the SDK
session ID. Never switch policies on a failed reservation.

Pre-input requirements can name the chosen identity field, `model`, `samplingModel` and
the verified `effort` or `resolvedModelId` when available. Headless-only limits are unsupported.
The standalone host can handle turn requests only.

## Reproduce the baseline

From the standalone SDK checkout after installing dependencies and building the packages, use
these focused checks. Each exercises existing behavior with local data. None requires an account.

    pnpm --filter @agen-ai/provider-codex exec node --import ./tests/support/homeGuard.mjs --import tsx --test tests/verifiedCatalog.test.ts tests/verifiedAdmission.test.ts tests/turnPlanMode.test.ts
    pnpm --filter @agen-ai/provider-cursor exec node --import ./tests/support/isolatedHome.mjs --import tsx --test tests/parameterMenuOpening.test.ts tests/runSelectionPlatform.test.ts
    pnpm --filter @agen-ai/provider-claude-code exec node scripts/test.mjs tests/queryOptions.test.ts tests/realSdkExecutable.test.ts tests/turnOutcome.test.ts
    pnpm --filter @agen-ai/provider-grok-build exec node --import tsx --test tests/grokBuildNativeSession.test.ts tests/grokBuildReasoningEffortOpening.test.ts tests/grokBuildTokenUsage.test.ts

| Related cases | Existing test ID | What the check establishes |
| --- | --- | --- |
| CX01, CX02 | `verifiedCatalog` | Scripted pages constrain the exact dispatch model and effort. |
| CX01, CX02 | `verifiedAdmission` | Scripted login and key routes send `gpt-5.6-luna` with `low` and reject `ultra`. |
| CX05, CX06 | `verifiedAdmission` | A changed directory or withdrawn profile invalidates the menu. |
| Plan (CX08) | `turnPlanMode` | An ordinary preset can replace the requested model and effort. The controlled path rejects that conflict. |
| Variants (CU01) | `parameterMenuOpening` | A synthetic Lumen 2.8 menu excludes `xhigh`. |
| CU01, CU02 | `runSelectionPlatform` | The installed SDK and an inert executor distinguish omitted Fast, string Fast and implicit Max for synthetic `tern-2`. |
| CC04, CC06 | `queryOptions`, `realSdkExecutable` | Existing presets and launch arguments reach a scripted executable. |
| CC17, CC18 | `turnOutcome` | A quota stop survives an apparent success. Controlled delivery and limit enforcement need separate evidence. |
| GB02, GB08 | `grokBuildNativeSession` | Existing ACP launch and permission arguments reach a scripted peer. For controlled ownership checks see GB02 and `controlledOwnership`. |
| GB03, GB04 | `grokBuildReasoningEffortOpening` | Scripted Grok receives `grok-4.7` before `xhigh`. |
| Usage (GB06) | `grokBuildTokenUsage` | A recorded cumulative snapshot already includes its child. |

For a new observation, retain the case ID, exact package and runtime versions, platform, route,
model and choice, native destination, first report and test name. Record transmission, reported
value and actual use independently. Never include secrets, prompts, replies or personal paths.
