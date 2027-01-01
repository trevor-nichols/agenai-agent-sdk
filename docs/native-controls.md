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
You can require pre-input confirmation for `model`, `approvalPolicy`, `approvalsReviewer`,
`access`, `serviceTier` and selected `shellTool`, `viewImage` and `imageGeneration` flags.
Check [model and mode preferences](harnesses/codex.md#choose-preferences-for-one-task)
before preparing. Keep the original turn selection alongside the control receipt.

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| CX01 | Dispatch `model` at open and turn. | **Supported** · Required visible `model/list` row. Keep the picker ID separate. Reject ambiguous aliases and changed pages. | **Open** checks the model, provider, directory and fresh root thread. Verify the primary turn separately. |
| CX02 | Turn `effort`. | **Supported** · Required exact effort ID from that model, including unfamiliar advertised IDs. | **Run** needs a correlated settings update or active thread read. Opening `reasoningEffort` is a default. |
| CX03 | `approvalPolicy` at open and turn. | **Supported** · `on-request` or `never`. | **Open** checks the resolved policy. Only a native request and answer establish a decision. |
| CX04 | `approvalsReviewer` at open and turn. | **Conditional** · `user` or `auto_review` requires explicit `on-request`. | **Open** checks the reviewer. Individual reviews require run evidence. |
| CX05 | Open `sandbox`. Omit turn `sandboxPolicy`. | **Conditional** · `read-only` or `workspace-write`. Explicit writes can use a fresh directory with verified base layers. Inherited writes require exact trust. | **Open** checks roots and network scope. Refuse earlier if launch might change trust or load unapproved sources. |
| CX06 | `permissions` at open and turn instead of a sandbox mode. | **Partial** · Listed `:read-only`, `:workspace` and [direct extensions](harnesses/codex.md#choose-a-named-permission-profile) without overrides. Workspace profiles require exact trust. | **Open** requires matching `activePermissionProfile.id`, `extends`, approved sources and matching boundaries. No per-operation enforcement proof. |
| CX07 | Open `serviceTier`. No turn override. | **Conditional** · Inherit by omission or select listed standard (`"default"`) or a named tier after feature checks. | **Open** requires the explicit tier. A requested `fast` may report `priority`. A dropped tier stops input. Billing remains unknown. |
| CX08 | Turn `collaborationMode` with nested model, effort and null `developer_instructions`. | **Conditional** · Omit or send Default or Plan. Reject a preset forcing another model or effort before opening. | **Run** can report the mode and nested pair in a correlated `thread/settings/updated`. A preset alone cannot confirm the turn. |
| CX09 | Turn `summary` of `auto`, `concise`, `detailed` or `none`. | **Conditional** · Offer `none` or additional values on an eligible private catalog match. | **Run** · A primary `thread/settings/updated` can confirm the setting. No inference from summary text. |
| CX10 | Open `config.model_verbosity` of `low`, `medium` or `high`. | **Conditional** · Require a matching model with verbosity support. | **None** · No resolved verbosity. |
| CX11 | Open `config.web_search`. | **Conditional** · Send `disabled`, `cached`, `indexed` or `live` when offered by provider and policy. | **None** · Resolution after policy and actual searches remain unverified. Command networking is independent. |
| CX12 | Open Boolean `config.features.shell_tool`. | **Conditional** · Enabling requires an eligible model with unified execution. Both values require registry and policy support. | **Open** · Check the thread flag twice before input. Shell availability and use remain separate. |
| CX13 | Open Boolean `config.features.view_image`. | **Conditional** · Require registry and policy support. Enabling requires image input. | **Open** · Check the thread flag twice before input. No viewer inventory. |
| CX14 | Open Boolean `config.features.image_generation`. | **Conditional** · Require provider, feature and policy support. Enabling also needs image input and a recognized non-free ChatGPT plan. | **Open** · Check the thread flag twice before input. No generation or billing proof. |
| CX15 | Open Boolean `config.tools.update_plan.enabled`. | **Conditional** · Allow either value in Default. Plan accepts only `false`. | **None** · No checklist inventory or use report from the setting. |
| CX16 | Open Boolean `config.tools.experimental_request_user_input.enabled`. | **Conditional** · Enable in Plan or when Default already has `default_mode_request_user_input`. Recheck that dependency before input. | **None** · The dependency cannot confirm this tool setting. Actual questions need run evidence. |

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
| CX03–06 | Scripted ChatGPT and key. Check policy, reviewer and resolved boundaries. Explicit sandbox writes can use a fresh directory with only base layers. Inherited writes and `:workspace` need exact trust. Both routes exercised direct extensions of both profiles. Changed sources, parent or sandbox stop dispatch. | `controlledAdmission`, `controlledDiscovery`, `controlledWrite`, `controlledWorkspace` |
| CX07–08 | Scripted ChatGPT. Check `priority` with explicit Default and standard with compatible Plan. A tier dropped by the peer stops input. | `controlledAdmission`, `controlReceipt` and the host consumer |
| CX09–16 | Scripted ChatGPT and key. Match private model metadata, inspect exact frames including false, recheck root flags and reject mode conflicts. Preserve summary contradictions. Actual tool use remains unverified. | `controlModelCatalog`, `controlledPreferences`, `controlledFeatureReadback`, `controlledSummary`, `controlPreferenceReceipt` |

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

Check `menu.runOptions` on either credential route. The Local option names first
appeared in the installed declarations for 1.5.4 (limits), 1.5.5 (URL challenges),
1.5.6 (output schemas), 1.6.0 (tool approvals) and 1.6.1 (send signal). The driver
also checks the exported run-limit code and the selected handler or catalog family
where applicable. Unknown peer revisions retain the baseline. Omitted run options
stay absent. Revision 2 receipts carry scalar choices and delivery markers only.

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
| CU10 | Send `limits.maxSteps`. | **Conditional** · Select `maxSteps` from 1 to 4,294,967,295. | **Run** · Keep partial output, usage and `run_limit_reached`. A reconnect can miss a main-loop call. |
| CU11 | Send `limits.maxOutputTokens`. | **Conditional** · Select a positive safe integer `maxOutputTokens`. | **Run** · Post-call checks can overshoot. A final answer can still succeed. Neither limit counts child runs or proves an account entitlement. |
| CU12 | Create `local.onMcpElicitation` for URL requests. | **Conditional** · Register the private handler and select `mcpElicitation: 'host'`. Return the request ID and action. | **Run** · Only a callback establishes a challenge. Accept can retry the tool. Authentication is independent. |
| CU13 | Create `local.onToolApproval` for selected operations. | **Conditional** · Register the private handler and select `toolApproval: 'host'`. Echo the unique request ID. Rejections can interrupt. | **Run** · Cursor selects requests and may omit a tool-call ID. Child scope is unknown. Revoked or stale decisions cannot authorize work. |
| CU14 | Send `outputSchema` on an eligible Claude, GPT or Grok model. | **Conditional** · Supply the approved object schema through `prepare.output` and on the original turn. | **Run** · Use only correlated `RunResult.structuredOutput`. Preserve `structured_output_not_json` and `structured_output_schema_mismatch`. No repair or child inheritance. |
| CU15 | Send `signal` for cancellation. | **Conditional** · Select `abortOnCancel: true` to bind the owned send. | **Run** · Distinguish no handoff, unknown acceptance and native `ABORT_ERR`. Verify asynchronous disposal independently. |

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
| CU10–15 | Controlled Local 1.7.0 offline executor checks include limit and account errors, interruption and structured results. Separate adapter fixtures invoke private callbacks. Live eligibility, callback coverage and child scope remain unverified. A failed executor release stays owed. | `controlledAdvanced`, `controlledTurnOutcome`, `controlRequests`, `controlRunReceipt`, `closeOutcome` and installed Local qualification |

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

**Controlled scope.** Both first-party routes start with an empty probe. For the approved session
choose the [source policy for its funding route](harnesses/claude-code.md#register-claude-sources).
Only signed-in sessions accept nonempty settings layers. Both routes support strict registered
stdio MCP, inspected inline settings, text plugins and owned locations. The SDK checks the actual
argument list and each approved initialize payload. Native delivery and enforcement are separate.
Empty allow and deny arrays, an empty server map and enabled persistence can produce no
flag. Their receipt records SDK option delivery only.

Pre-input requirements may name `effort`, `permissionMode`, `hooksApplied`, `hooks`,
`pluginsApplied` for a selected plugin set, `settingsApplied` and `mcpServersApplied` for
their respective initialize deliveries, `autoCompactWindow` for a selected window,
`sandboxReady` and `sandboxEnabled` for a selected sandbox,
`allowedTools` or `disallowedTools` for a nonempty selection,
`permissionRules`, `autoCompactEnabled`, `autoCompactThreshold` or `fastModeState`.
Requiring an observation such as `autoCompactEnabled` cannot establish every part of a
selection such as `compaction`.

`controlledDiscovery` checks login and key projections. `controlledLaunch` checks actual
arguments. `controlledStartup` checks settings and optional reads. `controlledToolRules`
uses scripted listings on both routes to check rule provenance, privacy and pre-input drift.
`controlledReplay` checks admission and offline history. `controlledSources`, `controlledRegistrations`,
`controlledWireSources` and `controlledReceiptSources` cover both credential routes with scripted
launches, real private files and offline replay. The wire suite checked settings and MCP
initialize delivery with SDK 0.3.328, 0.3.353 and 0.3.358 against a scripted CLI.
No registered command was run in these checks.
`controlledAdvanced`, `controlledAdvancedReplay`, `controlledSandbox` and `controlledStructured`
cover the advanced options, refusals and both routes. Signed-out macOS probes with SDK
0.3.328 and 0.3.358 and CLI 2.1.328 and 2.1.358 confirmed sandbox startup and window
readback. They did not run a model or test command enforcement. The installed structured
fixtures used SDK 0.3.328, 0.3.353 and 0.3.358 with an inert CLI. Receipt revision 4
adds delivery choices, initialize acknowledgments and optional permission rule readback.
Replay also accepts revisions 2 and 3 and the original untagged records.

`controlledEvidence` covers primary model reports that arrive before Claude echoes the
prompt ID. A conflicting report invalidates the selection even if a later initialization
matches. A batch or autonomous result that consumes the approved prompt without a separate
outcome ends the turn with `claude_code_ambiguous_result`. So does an anonymous primary
result with no start marker after dispatch. The driver preserves query usage when
the session ID matches and withholds the ambiguous turn's delta. An echo in either
prompt ID field can establish delivery. Do not retry automatically.

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| CC01 | Query `model` from a native selector. | **Supported** · Required concrete target. An alias needs a concrete `resolvedModel`. `claude-default` is excluded. | **Run** checks primary `system/init` on the reserved session. Open rechecks the menu and rejects a contradictory concrete context model. Correlated assistant output can show use. Later reports can disprove the choice. |
| CC02 | Query `effort`. | **Conditional** · Only levels listed for the selected model. A low/high row excludes medium. Missing levels permit inheritance only. | **Open** may report `getSettings().applied.effort`. Any pre-input `system/init.effort`, including null, must agree with an explicit choice. After dispatch it describes the next message. |
| CC03 | Reserve `sessionId` and bind executable, directory and storage. | **Automatic** · Reserve the fresh `menu.reservationId` in host storage before approval. A separate probe UUID never becomes the query ID. | **Run** binds the ID from a native frame. A reservation and inspected spawn alone cannot confirm ownership. |
| CC04 | Query `tools`. | **Supported** · Omit for no tools argument or send `'preset'`, a named list or `[]`. | **Run** may report the original `system/init.tools` inventory. A partial list cannot prove absence. |
| CC05 | Query `disallowedTools` and `allowedTools`. | **Conditional** · `menu.toolRules` offers whole names such as `WebSearch` and `WebFetch`. Denials also admit `Agent(fork)` and `mcp__*`. Allowing a name grants approval. | **Open** can match selected rules against active `cliArg` entries in `listPermissionRules` and rechecks matches before input. `permissionRules` reports only a count. **Run** may report inventory. Neither listing proves enforcement or network isolation. |
| CC06 | Query `settingSources`. | **Conditional** · Signed-in sessions can approve user, project and local files by digest. API keys require `[]`. Omission fails. | **Open** and final input checks require each approved layer and matching settings. Policy and flag settings remain independent. |
| CC07 | Query `strictMcpConfig`. | **Conditional** · Required `true` independently of server selection. | **None** · The inspected strict argument cannot establish the final server inventory. |
| CC07a | Query `mcpServers`. | **Partial** · Choose `empty` or register named stdio servers on either route. For registrations choose `mcpServersDelivery` as `argv` (default) or `initialize`. No credentials, HTTP endpoints or SDK server objects. | **Open** requires `mcp_servers_applied: true` for initialize. **Run** matches registered names privately, reports statuses and marks missing or extra entries partial. Connection and tool use require separate evidence. |
| CC08 | Native settings via argv or initialize. | **Conditional** · Choose `settingsDelivery` as `argv` (default) or `initialize` for inspected inline preferences, hooks, paths and eligible selectors. No general settings dictionary. | **Open** verifies the exact transport and requires `settings_applied: true` for initialize. Incompatible peers fail without a fallback. Layer reports and effects are separate. |
| CC09 | Local `plugins` via initialize. | **Conditional** · Register text-only plugins with implicit MCP discovery skipped. | **Open** requires `plugins_applied: true`. Confirm component inventory and actual use separately. |
| CC09a | Native settings hooks. | **Partial** · Register inline command hooks with an absolute executable and argument array for supported events. Use the selected settings transport. | **Open** can require matching command registrations in settings and enabled hook listing rows. `hooks_applied` covers SDK callbacks. A settings acknowledgment or listing cannot prove command execution. |
| CC10 | Startup `permissionMode`. | **Conditional** · Offered `default` (manual), `acceptEdits`, `plan` or `dontAsk`. Plan needs its entry and exit tools. | **Open** requires matching `current_permission_mode` for every explicit mode. A setter or later stream cannot supply startup proof. |
| CC11 | Startup `auto`. | **Conditional** · Requires an offered mode, explicit model support and policy eligibility. | **Open** requires matching mode. Classifier activity and fallback need separate evidence. Preserve questions and Plan review. |
| CC12 | Startup `bypassPermissions`. | **Conditional** · Offered mode only, excluded for root. Only this mode gets `allowDangerouslySkipPermissions`. | **Open** requires matching mode. Managed restrictions still apply. |
| CC13 | Boolean `settings.autoMemoryEnabled`. | **Supported** · Send either Boolean through the selected settings transport. | **None** · Contrary effective or flag settings block input. Missing evidence cannot confirm memory state or actual use. |
| CC13a | `settings.autoMemoryDirectory` and `plansDirectory`. | **Conditional** · Register private memory outside the checkout and a private plan directory inside it. The SDK rechecks identity and sends absolute memory and workspace-relative plan paths. | **None** · Require independent proof of context reads, writes or persistence when needed. |
| CC14 | Automatic compaction. | **Supported** · Send `settings.autoCompactEnabled: true`. | **Open** may report `isAutoCompactEnabled` and a threshold. A contradictory Boolean stops input. A setting cannot prove a trigger fired. |
| CC15 | Manual-only compaction. | **Supported** · Send `settings.autoCompactEnabled: false` plus `DISABLE_AUTO_COMPACT=1`. Reject conflicting environment. | **Open** may report automatic compaction off. Manual availability remains unverified. |
| CC16 | Disabled compaction. | **Supported** · Send `settings.autoCompactEnabled: false` plus `DISABLE_COMPACT=1`. Reject conflicting environment. | **Open** may report automatic compaction off. This cannot confirm every trigger is disabled. |
| CC16a | `autoCompactWindow` or `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`. | **Conditional** · With `compaction: 'auto'` select `autoCompactWindow` in tokens (minimum 100,000) or `autoCompactPercent` (1–100). Reject competing writers. | **Open** requires enabled compaction and a positive token threshold. A window requires the exact settings-sourced `maxTokens`. A threshold cannot prove an applied percentage or a compaction event. |
| CC17 | Query `maxTurns` for agentic rounds. | **Supported** · Positive integer in `executionLimits`. | **Run** may report `error_max_turns` or `max_turns`. Preserve partial usage. No pre-input limit readback. |
| CC18 | Query `maxBudgetUsd` for estimated spending. | **Supported** · Positive finite USD amount in `executionLimits`. | **Run** may report `error_max_budget_usd` or `budget_exhausted`. Spending can overshoot. Preserve the actual stop reason. |
| CC19 | Query `taskBudget.total` for token pacing. | **Supported** · Positive integer in `executionLimits`. | **None** · No native pacing report or hard token ceiling. |
| CC20 | Adaptive, enabled or disabled thinking. | **Conditional** · Adaptive and disabled each need positive model support. Fixed thinking needs a positive budget and explicit lack of adaptive support. Only adaptive or enabled permits summarized or omitted display. | **None** · Spawn checks the exact flags to reject conversion to adaptive. Effective thinking remains unverified. |
| CC21 | Boolean `settings.fastMode`. | **Conditional** · Requires positive model support for either Boolean. | **Open** or **Run** may report `on`, `off` or `cooldown`. Reject contrary effective or flag settings before input and an active report after explicit opt-out. No speed guarantee. |
| CC22 | Native `--restricted`. | **Conditional** · `restricted: true` needs installed help, empty layers and MCP, no registrations, restored tools or bypass. | **None** · The SDK checks the exact flag and rejects conflicting modes. Inventory alone cannot prove mode or tool enforcement. |
| CC22a | Native command sandbox. | **Conditional** · Select the [strict sandbox options](harnesses/claude-code.md#advanced-launch-options) on macOS or Linux. No bypass, registered inline settings, plugins or MCP. | **Open** checks settings and operational status twice. No evidence of individual command confinement or whole-session isolation. |
| CC22b | Native permission prompts. | **Conditional** · `permissionPrompts` accepts `host` or `none` when advertised. Keep the native handler. Reject Plan and interactive tool restoration with `none`. | **None** · Exact option delivery. Rules, hooks and dialogs remain independent. `dontAsk` is a permission mode. |
| CC23 | Query `outputFormat`. | **Conditional** · Approve a separate session with a private JSON schema. Check the argument and initialize payload. | **Run** validates the original primary result. Refusal, missing output, extra fields and interruption cannot produce a repaired value. Qualify the installed pair separately for real filtered replies. |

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

A separate authenticated macOS arm64 API-key check of an intermediate 0.5.5 build
used isolated discovery and a provider-assigned Trial with update suppression,
`default` permission mode, registered `web_fetch = false` and a 65% threshold.
Grok 2.0.31 reported the selected percentage for `grok-4.6` with low effort at
opening. The check stopped before Task input and confirmed cleanup. The web,
updater and permission effects remain unverified.

A subsequent installed API-key Trial used the same choices with a separate private
`GROK_HOME`. Both idle reports matched 65%. The no-tool Task completed, the expected
reply matched, replay passed and cleanup was confirmed. A separate discovery requiring
a registered Markdown file on that build refused before input because primary context
evidence was incomplete. Neither check establishes updater, permission or web behavior.

| Cases | Available evidence |
| --- | --- |
| GB01–GB05 | `controlledLaunch`, `controlledOwnership`, `controlledAssigned` and `controlledSelection` exercise synthetic ACP frames, real serialization and an earlier recorded menu. Model and effort verification uses the specific sampling model for the pair. |
| GB06–GB07 | `controlledPrompt`, `controlledReceipt` and `controlledLifecycle` verify prompt correlation, refusal, usage and cleanup. An uncertain reservation stays owed even after process exit. |
| Launch modes (GB08–09) | `controlledLaunch` checks help, settings conflicts and launch flags. No effective mode confirmation. |
| Threshold (GB10) | `controlledSelection`, `controlledAssigned` and `controlledReceipt` check scripted idle reports, real private settings files and offline replay. An API-key opening on unified 2.0.31 reported 65 for one selected pair before input. This does not establish trigger behavior. |
| GB11–GB15 | Scripted cached-login and API-key sessions compare actual child arguments, approved profile bytes and replay delivery independently of effective state. See `controlledAssigned`, `controlledLaunch`, `controlledToolInventory` and `controlledReceiptLaunch`. |
| GB16–GB17 | Signed-out macOS probes distinguished refused sandbox setup, warning-only fallback and inspection. `controlledSandbox` exercises all four profiles, separate PIDs and loss of evidence on both scripted routes. `controlledAssigned` and `controlledInstructions` use scripted ACP on private files. Both funding routes test missing, extra and changed instructions. An API-key discovery with unified 2.0.31 lacked the required primary file and refused before input. `controlledSources` checks both routes with scripted registries. No live instruction or complete registry proof. |

| Case | Native input or operation | SDK 0.5.5 availability | Native report and limits |
| --- | --- | --- | --- |
| GB01 | Root `--no-auto-update` before options and `agent --no-leader stdio`. | **Conditional** · [Approve isolated probes and the Trial](harnesses/grok-build.md#control-updates-during-an-isolated-trial) with `noAutoUpdate: true` on the factory and selection. Omit both for native defaults. | **Open** requires ACP 1, advertised close and consistent version claims. Unified 2.0.31 accepted the flag despite omitting it from help. Update behavior has no readback. |
| GB02 | Fresh `session/new._meta.sessionId` or a provider-assigned ID. | **Supported** · Reserve by default. With explicit `sessionIdentity: 'provider-assigned'` at construction and selection, omit the reservation. | **Open** requires exact reservation equality or independent assignment checks, plus idle session information. See ownership checks below. |
| GB03 | Authenticated `_x.ai/models/list` and `configOptions`. | **Automatic** · Intersect the lists. Probe `model` first via `session/set_config_option` in an empty session. | **Discovery** checks any early catalog against the authenticated list. Replace full options and settle notifications before the next write. |
| GB04 | Probe `reasoning_effort` by option ID after model. | **Automatic** · Verify model-only defaults first. Restore model then effort. Exclude untested pairs and retire uncertain probes. | **Discovery** compares changes, idle session info and the sampling model for each pair. Recheck the restored state. |
| GB05 | Open `session/new` with `_meta.modelId` and mapped `_meta.reasoningEffort`. | **Conditional** · Send only a verified pair. Omit effort only for verified inheritance. | **Open** rechecks the pair and sampling model. Refuse dropped effort. **Run** compares any `session/prompt._meta.modelId` with the sampling model. Picker, display and usage IDs can differ. |
| GB06 | Original `session/prompt._meta.usage`. | **Observation** · No usage setting. Preserve absent, unrecognized and invalid reports separately. | **Run** may supply a per-prompt delta. Descendant scope is unknown. Never add it to cumulative `turn_completed` snapshots. |
| GB07 | Close the owned session. | **Automatic** · Cleanup requires independently verified ownership. Never close an unverified ID. | **Close** acknowledgment, `x.ai/closeOutcome`, process exit and outstanding cleanup are separate. None proves deletion. |
| GB08 | Root `--permission-mode` of `default`, `auto` or `bypassPermissions`. | **Conditional** · Omit to inherit. Explicit modes require unambiguous help and no competing settings. Approved empty plugin lists and a verified private percentage can coexist with the mode. | **None** · A contrary session header can disprove the request. Auto still needs matching client identity, fallback, denial and failure evidence. |
| GB09 | Unified 2.0.31 initialized with `acceptEdits`, `dontAsk` and `plan` separately. | **Conditional** · Request an advertised mode under the same conditions as GB08. Reject Plan with `disablePlan`. | **None** · No effective permission decision, classifier result, Plan transition or restoration follows from launch. |
| GB10 | `session.auto_compact_threshold_percent` in the private profile. Unified 2.0.31 initialized with 65. | **Conditional** · Approve one integer 0–100. Discovery needs an idle percentage for the picker and each eligible effort. Omit to inherit. | **Open** · Match `context.autoCompactThresholdPercent` in the owned `_x.ai/session/info` at opening and before input. A report confirms configuration only. Zero has no verified off meaning. |
| GB11 | Root `--disable-web-search` or user TOML `disable_web_search` and `features.web_fetch`. | **Conditional** · Select the combined switch, separate inventory IDs or [registered web settings](harnesses/grok-build.md#register-web-settings-and-instructions). Reject overlapping web writers. | **None** · Record the request. Verify each tool, domain constraint, X tool and shell separately. |
| GB12 | Root `--no-memory`. | **Conditional** · `disableMemory: true` requests process-level suppression. | **None** · Command visibility cannot establish memory state after model or policy overrides. |
| GB13 | Root `--no-subagents`. | **Conditional** · `disableSubagents: true` requests suppression. | **None** · Check child creation, per-type policy and workflow execution separately. Depth one can allow children. |
| GB14 | Root `--no-plan`. | **Conditional** · `disablePlan: true` requests suppression. | **None** · No authoritative Plan transitions or workflow evidence. |
| GB15 | `--tools` and `--disallowed-tools` request built-in inventory changes. `--disallowedTools` aliases `--deny` for [permission rules](https://docs.grok.com/build/features/permissions). | **Partial** · Choose [advertised IDs and rules](harnesses/grok-build.md#request-native-launch-options) independently. The SDK limits denials to fixed spellings including `Task` and `Bash(git *)`. It excludes raw patterns and permission grants. | **None** · Unified 2.0.31 accepted an unknown inventory name at ACP initialization. Verify final inventory, alias expansion, collateral removals, workflow availability and permission decisions separately. |
| GB16 | Native [sandbox profiles](https://docs.grok.com/build/features/sandbox) on macOS and Linux. | **Conditional** · Approve [one profile and a host verifier](harnesses/grok-build.md#verify-a-native-sandbox) for discovery and Trial. Reject unsupported options, warnings and unconfirmed process or tool coverage. | **Open** · The host must independently verify both scopes on each live process. ACP reports no enforcement. Unified 2.0.31 on isolated macOS warned and continued with `devbox`, which is excluded. |
| GB17 | Configured instructions, skills, hooks, plugins, agents and MCP. | **Partial** · Bind one approved Markdown file through `paths.extra_rule_dirs`. The [private source grant](harnesses/grok-build.md#register-private-native-sources) accepts one plugin with skills and agents, one PostToolUse hook and one stdio MCP server. Client `mcpServers` stays empty. | **Open** · Require exact `prompt_context.json` content on the owned primary session and recheck before input. Separate list checks compare requested registrations during discovery, opening and final admission. Registration cannot establish instruction use, invocation or child scope. |

**GB02 ownership checks.** In both policies, `_x.ai/session/info` must match the ID and
directory with `turnIndex === 0` and `context.toolCallCount === 0`. The separate `turns`
count can include startup reminders and must stay consistent through dispatch when reported.
Assignment additionally needs an isolated home and workspace, an empty `_x.ai/sessions/list`
before creation, matching creation detail, an empty queue and one new local idle resident.
Verify the roster again before input. Keep the verified binding separate from the SDK
session ID. Never switch policies on a failed reservation.

Pre-input requirements can name the chosen identity field, `model`, `samplingModel` and
the verified `effort` or `resolvedModelId` when available. A registered instruction source
also permits requiring `instructionFiles` before input. The [private settings
example](harnesses/grok-build.md#approve-private-settings) also shows how to require an exact
`autoCompactThresholdPercent`. Headless-only limits are unsupported.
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
