# Native settings for one Local session

**Evidence review for SDK 0.5.5, 31 December 2026.** The tables describe proposed checks for
one fresh session and its first Task. SDK 0.5.4 is the baseline. For the API available today,
see [provider capabilities](provider-capabilities.md) and the linked driver guides.
Each provider section records its current implementation and qualification evidence. An entry without a recorded proof is a proposed check.

For example, Cursor can accept a request to exclude `webSearch`. The request proves what the
driver sent. If Cursor supplies no complete inventory, removal remains **unavailable**, even
after a successful run with no searches. A caller requiring proof of removal before input
would have to decline this combination.

## Reading the evidence

Each case inherits its section's package, transport and candidate versions. The review platform
was macOS arm64, Node.js 24.22.2. Login and API key are separate funding routes to check.
No real account or model is implied by a fixture. Versions identify observations only.
A change of runtime, account, workspace, policy or source requires fresh discovery and consent.

- **Source** means a declaration, release source or documented mapping. This is the evidence
  level for each proposed case unless a narrower result is stated. Case IDs identify repeatable
  scenarios and expected observations. The [baseline tests](#reproduce-the-baseline)
  identify existing coverage. Other cases still lack an executable check for this contract.
- **Fixture** means a scripted peer or a recorded response. **Installed offline** uses the
  actual library with local inputs. **Live** requires a named model, route and runtime with
  a correlated native observation. Results never transfer between those categories.
- **Open** means before the first Task. **Run** starts with the first send. **Close** includes
  disposal. A launch argument proves delivery to that interface only. A required setting
  marked for confirmation before input needs a native report on this session. Reject contradictions and impossible
  timing requirements with zero sends. Keep later conflicts, partial output and cleanup separate.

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
A missing list needs its own interpretation. A capability hint cannot confirm a registered tool.
In the table, open writes use `thread/start`, turn writes use `turn/start`.

| Case | Choice and native destination | Earliest report or missing evidence |
| --- | --- | --- |
| CX01 | Required visible `model/list` row. Send dispatch `model` at open and turn, preserving the picker ID separately. | Open checks provider, model, directory and new root thread. Reject ambiguous aliases or changed pages. |
| CX02 | Required exact model-dependent effort ID to turn `effort`. Preserve unfamiliar advertised IDs. | Run needs a correlated settings update or active thread read. Opening `reasoningEffort` is a default. |
| CX03 | `approvalPolicy` of `on-request` or `never` at open and turn. | Open checks resolved policy. Only a native request and answer establish a decision. |
| CX04 | `approvalsReviewer` of `user` or `auto_review` at open and turn. | Open checks reviewer. Exclude combinations with `never` until applicability is known. |
| CX05 | Open `sandbox` of `read-only` or `workspace-write`. Omit turn `sandboxPolicy`. | Open checks resolved roots and network scope. Refuse earlier if launch might change trust or load unapproved sources. |
| CX06 | Instead of a sandbox mode, send an allowed profile ID in `permissions` at open and turn. | Open needs matching `activePermissionProfile.id`, source and boundaries. Reject substitution. |
| CX07 | Omit `serviceTier` to inherit. Select standard (`"default"`) or a named tier only when offered. No turn override. | Open must report the explicit tier or a verified equivalent. Reject a dropped tier. Billing remains unknown. |
| CX08 | Omit `collaborationMode` or explicitly send Default or Plan on the turn. Preserve nested model, effort and null `developer_instructions`. | Check the preset before opening. Reject a Plan preset forcing medium over another effort. Only run evidence can confirm the turn. |
| CX09 | Turn `summary` of `auto`, `concise`, `detailed` or `none`. | Missing model eligibility and turn readback. |
| CX10 | Open `config.model_verbosity` of `low`, `medium` or `high`. | Missing model eligibility and resolved verbosity. |
| CX11 | Open `config.web_search` of `disabled`, `cached`, `indexed` or `live`. | Need resolved mode after policy. Command networking is independent. |
| CX12 | Open Boolean `config.features.shell_tool`. | Need effective shell inventory on this model. |
| CX13 | Open Boolean `config.features.view_image`. | Need effective image viewer inventory. |
| CX14 | Open Boolean `config.features.image_generation`. | Need provider and account eligibility plus effective inventory. |
| CX15 | Open Boolean `config.tools.update_plan.enabled`. | Check checklist availability separately. Plan can refuse checklist use. |
| CX16 | Open Boolean `config.tools.experimental_request_user_input.enabled`. | Default mode also depends on `features.default_mode_request_user_input`. A question requires a run event. |

Reject conflicting dotted keys and null configuration resets. A thread-only notification needs
an unambiguous primary turn interval. Preserve reroutes. A child, later turn or silent setting
cannot fill a gap. Granular approvals, command networking, delegation, memory, context and external
sources lack verified precedence. A zero post-turn compaction trigger says nothing about other triggers.

### Codex qualification

The 0.180.0 uncredentialed sample in `tests/support/controls/0.180.0/` records
`gpt-6.3-astra` with default effort `low`, tier `priority`, no default tier and
Plan effort `medium`. A separate signed-out opening check exercised the two private
home layouts on the same binary. See [fresh workspaces](harnesses/codex.md#open-a-fresh-writable-workspace).
Scripted peers supply the account and turn evidence here.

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

| Case | Choice and native destination | Earliest report or missing evidence |
| --- | --- | --- |
| CU01 | Create `model.id` and ordered string `params` from a complete variant. Clear prior parameters and Max on model change. | Open checks `agent.model` if present. Reject extended/fast when only standard/slow, standard/fast and extended/slow exist. |
| CU02 | Create Boolean `model.maxMode` independently of string `"false"` and omission. | A Max-only match can imply Max. Reject unapproved or ambiguous Max before create. Compare both run surfaces. |
| CU03 | Create `tools` omitted to inherit or `[]` for no built-ins. | Run `system/init.tools` needs proof of completeness after filtering. Missing differs from empty. |
| CU04 | Create `disallowedTools`. Test `webSearch`, `webFetch` and `task` individually. Empty excludes none. | Exclusions win overlaps. Cursor expands `shell` and `mcp`. Need primary inventory for each filter. Child tools remain independent. |
| CU05 | Create `local.settingSources`. Default layers are project, user, team, mdm and plugins. Preserve `[]`. | Open can show the argument. Need loaded sources. Inline MCP servers and file access are independent. |
| CU06 | Create Boolean `local.sandboxOptions.enabled`. | Require platform and helper support. Refuse initialization failure. Need shell enforcement evidence. |
| CU07 | Create Boolean `local.autoReview`. | Need effective team policy and classifier availability. Individual reviews require run events. |
| CU08 | Create Boolean `local.enableAgentRetries`. | Run needs explicit retry evidence. One send can include native recovery. |
| CU09 | Send `mode` of `agent` for default or `plan`. | Need a primary mode report. Checklist events and questions are separate. |
| CU10 | Send positive integer `limits.maxSteps`. | Run checks after calls can overshoot. Preserve `run_limit_reached`, partial output and usage. |
| CU11 | Send positive integer `limits.maxOutputTokens`. | Main loop only. Check account refusal and post-call overshoot separately. |
| CU12 | Omit `local.onMcpElicitation` unless explicitly handling URL requests. | Run needs a private request identity, including children. Acceptance can retry a tool. Keep authentication separate. |
| CU13 | Omit `local.onToolApproval` unless handling selected operations. | Run needs once-only delivery even without a tool-call ID. Check child identity, cancellation and interruption. |
| CU14 | Send `outputSchema` only for a separately approved root object on an eligible Claude, GPT or Grok model. | Run preserves original result, `structured_output_not_json` or `structured_output_schema_mismatch`. No child inheritance or repair. |
| CU15 | Send `signal` for cancellation. | Check rejection before acceptance and `ABORT_ERR` after start. Close must await disposal of background work. |

A missing Auto choice can produce `cursor_model_required` despite valid authentication.
Do not infer availability from a limited catalog. Defer `local.subagentInherit` until workspace
and executor effects are documented for the chosen route.

### Cursor qualification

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
probes on macOS arm64. The newer full native inventory and funded execution remain unverified.
`conversation_ended` now preserves partial output and usage with a provider failure.

**Implemented scope.** `controlledDiscovery` checks first-party login and key projections.
`controlledLaunch` inspects the real peer's arguments. `controlledStartup` checks settings and
optional reads. `controlledEvidence` checks the original primary stream, approval and write.
`controlledReplay` checks admission and offline history. Scripted rows use a concrete fixture
or an alias resolved to one. External CLI probes use synthetic state and no Task.

- CC01–CC07a and CC10–CC12 accept the documented bounded choices. Controlled sources require
  `[]`, strict MCP and an empty application map. Loaded user, local or project settings cause
  refusal. `tools` supports omission, `'preset'` or a named array including `[]`. Denials
  additionally admit `Agent(fork)` and `mcp__*`. Empty allow and deny arrays, an empty
  server map and enabled persistence can produce no flag. They prove SDK option delivery only.
- CC08–CC09a and CC13–CC16 use inspected boolean settings on argv and native compaction
  switches. No custom initialize transport, hooks, plugins, additional servers or paths are
  accepted. The application owns state directories and seeding. Policy may remain. The CLI
  reported applied effort, mode, hook and rule listings and auto-compaction status at startup.
  A partial listing proves no absence. CC13a and CC16a remain unsupported.
- CC17–CC21 support delivery with the limits below. Fixed thinking needs a positive budget and
  explicit lack of adaptive support. Without a budget the SDK emitted adaptive thinking.
  Fast eligibility and current state differ. The probes established neither enforcement nor speed.
- CC22–CC23 remain unsupported. Restricted mode changed the available tools, startup reports
  alone could not establish sandbox enforcement, permission suppression differed from `dontAsk`
  and structured output still needs a verified filtered-reply result.

`controlledEvidence` covers primary model reports that arrive before Claude echoes the
prompt ID. A conflicting report invalidates the selection even if a later initialization
matches. A batch or autonomous result that consumes the approved prompt without a separate
outcome ends the turn with `claude_code_ambiguous_result`. So does an anonymous primary
result with no start marker after dispatch. The driver preserves query usage when
the session ID matches and withholds the ambiguous turn's delta. An echo in either
prompt ID field can establish delivery. Do not retry automatically.

| Case | Choice and native destination | Earliest report or missing evidence |
| --- | --- | --- |
| CC01 | Query `model` from selector and `resolvedModel`. `claude-default` omits it. Comparisons require a concrete model. | Open checks initialization. Run checks the original `system/init` on the reserved session before the primary result. Later reports can only disprove the choice. |
| CC02 | Query `effort` only for advertised levels. A low/high row excludes medium. Missing levels permit inheritance only. | Open may report `getSettings().applied.effort`. Before input, an explicit effort must agree with any `system/init.effort`, including null. After dispatch this field describes the next message. |
| CC03 | Reserve `sessionId` and bind executable, directory and storage. Reject incompatible prewarming. | Open compares spawn and initialization. A reservation alone cannot confirm session ownership. |
| CC04 | Query `tools` omitted, preset, named list or `[]`. The existing driver supplies the preset. | Open compares actual tool arguments. Run needs the original complete inventory. |
| CC05 | Query `disallowedTools` by whole name, reviewed MCP pattern or scoped rule such as `Agent(fork)`. | Need rule and inventory evidence separately. `allowedTools` grants approvals. |
| CC06 | Query `settingSources` omitted for native layers or `[]` for none selected. | Open checks spawn. Refuse a key route requiring empty sources if loaded settings are necessary. Managed policy can remain. |
| CC07 | Query `strictMcpConfig: true` independently of any supplied servers. | Open checks strict configuration delivery. Need effective server inventory. |
| CC07a | Query `mcpServers` with approved servers or `{}`. An empty map can produce no argument. | Open checks `mcp_servers_applied` for initialize. Run checks connections independently. |
| CC08 | Deliver inspected settings by approved `argv` or initialize. No transport fallback. | Open needs `settings_applied` for initialize. SDK 0.3.328 lacks this declaration. |
| CC09 | Bind approved plugins through `pluginDelivery`. | Open checks `plugins_applied` for initialize. Need the effective plugin list. |
| CC09a | Bind only reviewed hooks. | Open checks `hooks_applied` and `getHooksListing()`. A listing cannot prove execution. |
| CC10 | Startup `permissionMode` of `default` (manual), `acceptEdits`, `plan` or `dontAsk`. Plan needs its tools. | Require `current_permission_mode` at open when requested. A later setter or streamed report cannot establish startup mode. |
| CC11 | Startup `auto` requires positive model support and policy eligibility. | Need startup mode and independent evidence of classifier fallback. Preserve questions and plan review. |
| CC12 | Startup `bypassPermissions` alone gets `allowDangerouslySkipPermissions`. | Check policy and root eligibility before open, then verify mode. |
| CC13 | Boolean `settings.autoMemoryEnabled`. | Open needs effective settings. Separate initial files, persistence and actual memory use. |
| CC13a | Bind `settings.autoMemoryDirectory` and `plansDirectory` to approved locations. | Open needs resolved locations and fresh, seeded or inherited state. |
| CC14 | Auto compaction sets `settings.autoCompactEnabled` true. | Open checks context summary `isAutoCompactEnabled` and any threshold. |
| CC15 | Manual-only sets false plus `DISABLE_AUTO_COMPACT=1`. | Reject conflicting environment. Need independent manual availability. |
| CC16 | Disabled sets false plus `DISABLE_COMPACT=1`. | A disabled automatic trigger alone cannot confirm all compaction is disabled. |
| CC16a | Compare `settings.autoCompactWindow` with `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`. | Need the effective window and trigger after model overrides. A token count and percentage use different units. |
| CC17 | Query `maxTurns` for agentic rounds. | Run needs native limit subtype and partial usage. |
| CC18 | Query `maxBudgetUsd` for estimated spending. | Run can overshoot. Preserve the actual stop reason. |
| CC19 | Query `taskBudget.total` for token pacing. | Need native budget evidence. No hard token ceiling. |
| CC20 | Adaptive or enabled thinking permits summarized or omitted display. Disabled excludes display. | Require model support and exact delivery. Reject a fixed budget converted to adaptive. |
| CC21 | `settings.fastMode` only for eligible models. | Run checks reported state and cooldown separately. |
| CC22 | Native `--restricted` launch mode. | Need startup proof and conflict checks against approved sources. |
| CC22a | Native sandbox. | Need platform-specific enforcement evidence and a refusal if initialization fails. |
| CC22b | `permissionPrompts: "none"` differs from `dontAsk`. | Need independent evidence of permission behavior and remaining questions. |
| CC23 | Structured `outputFormat` on a separately authorized query. | Deferred pending reproduction of the 0.3.353 filtered-reply failure and a corrected SDK and CLI pair. |

A five-hour quota stop overrides a success-shaped result. Keep original usage and limit subtypes.
The SDK 0.3.358 initialize type omits `current_permission_mode`. Its streamed `permissionMode`
cannot satisfy a pre-input requirement.

## Grok Build

[Grok Build driver](harnesses/grok-build.md) · `@agen-ai/provider-grok-build` · `grok_build`
· native login or API key · Agent Client Protocol (ACP) 1 over stdio. Recordings reach CLI
1.0.89. Unified CLI 2.0.31 (public 1.0.122, build `6601fc1d2a9d`) returned a different
UUID from the one requested by a macOS API-key probe. The strict policy refuses this
response. [Grok's ACP example](https://docs.grok.com/build/cli/headless-scripting)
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

| Cases | Available evidence |
| --- | --- |
| GB01–GB05 | `controlledLaunch`, `controlledOwnership`, `controlledAssigned` and `controlledSelection` exercise synthetic ACP frames, real serialization and an earlier recorded menu. Model and effort verification uses the specific sampling model for the pair. |
| GB06–GB07 | `controlledPrompt`, `controlledReceipt` and `controlledLifecycle` verify prompt correlation, refusal, usage and cleanup. An uncertain reservation stays owed even after process exit. |
| GB08 | Only an unambiguous help listing with no nonempty known settings files permits explicit launch preferences. Omission inherits. No before-input confirmation of the effective mode. |
| GB09–GB17 | Unavailable. The signed-out unified probes distinguished threshold syntax, tool spellings and a memory command-list change. They established no effective limit, tool restriction or sandbox result. |

| Case | Choice and native destination | Earliest report or missing evidence |
| --- | --- | --- |
| GB01 | Inspect root options before `agent --no-leader stdio`. Keep self-updates enabled. | Open needs ACP 1, advertised close and a matching `agentInfo.version` or `_meta.agentVersion`. Reject conflicting claims. |
| GB02 | Use a fresh `session/new._meta.sessionId` by default. For `sessionIdentity: 'provider-assigned'`, omit the reservation. | A supplied ID must match. Assignment requires an empty `_x.ai/sessions/list`, matching creation detail and one new local idle resident. Verify the roster again before input. Check the directory, `turnIndex === 0` and `context.toolCallCount === 0` in `_x.ai/session/info`. The separate `turns` count can include startup reminders and must stay consistent through dispatch when reported. |
| GB03 | Intersect `_x.ai/models/list` with `configOptions`. Probe `model` first via `session/set_config_option`. | Check any early process catalog against the authenticated list. Replace the full options after each change and settle matching notifications before the next write. |
| GB04 | Probe `reasoning_effort` by option ID after model. Verify rollback in the same order. | Compare idle session info with updates. Mark untested pairs incomplete. Retire uncertain probes. |
| GB05 | Open with `_meta.modelId` and verified `_meta.reasoningEffort`, omitting inherited effort. | Recheck the pair and sampling model before input. Refuse dropped effort. Compare any `session/prompt._meta.modelId` with the sampling model. Keep picker, display and usage IDs separate. |
| GB06 | Observe `session/prompt._meta.usage` for the original request. | Run result gives a potential per-prompt delta. Descendant scope is unknown. Never add it to cumulative `turn_completed` snapshots. |
| GB07 | Close only the owned session. | Close acknowledgment, `x.ai/closeOutcome`, process exit and outstanding cleanup are separate. None proves deletion. |
| GB08 | Omit inherited `--permission-mode`. Choose one of `default`, `auto` or `bypassPermissions` without competing mode writers. | Need effective mode. Auto requires matching client identity, fallback, denial and failure evidence. |
| GB09 | `acceptEdits`, `dontAsk` and Plan each need independent qualification. | Need effective ACP decisions and Plan transitions, including restoration. |
| GB10 | Test `session.auto_compact_threshold_percent` with integers 0 through 100 in an approved layer. | Open compares `context.autoCompactThresholdPercent` after overrides. Zero has no verified off meaning. |
| GB11 | Test `--disable-web-search` for search and fetch individually. | Need both inventories and domain restrictions. X tools and shell networking remain independent. |
| GB12 | Test `--no-memory`. | Need effective memory state after policy and pins. |
| GB13 | Test `--no-subagents`. | Need spawn availability and child-type limits. Depth one can allow children. |
| GB14 | Test `--no-plan`. | Need Plan transitions and workflow execution evidence. |
| GB15 | Compare `--disallowedTools` rules with `--disallowed-tools` inventory filtering. | Need native IDs and complete inventory. Display names such as `Read` can match nothing. |
| GB16 | Native sandbox. | Need platform-specific coverage for the ACP process and its tools. |
| GB17 | Test approved instruction, skill, hook, plugin, agent and MCP registries independently. | Need each effective inventory. An empty client list cannot exclude server entries. |

Update suppression and headless-only limits are unsupported here. An opening trust prompt needs a
direct session interaction handler. The standalone host can handle turn requests only.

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
| CX08 | `turnPlanMode` | A preset can replace the requested model and effort. |
| CU01 | `parameterMenuOpening` | A synthetic Lumen 2.8 menu excludes `xhigh`. |
| CU01, CU02 | `runSelectionPlatform` | The installed SDK and an inert executor distinguish omitted Fast, string Fast and implicit Max for synthetic `tern-2`. |
| CC04, CC06 | `queryOptions`, `realSdkExecutable` | Existing presets and launch arguments reach a scripted executable. |
| CC17, CC18 | `turnOutcome` | A quota stop survives an apparent success. The two configured limits still need separate proof. |
| GB02, GB08 | `grokBuildNativeSession` | Existing ACP launch and permission arguments reach a scripted peer. Reservation equality remains open. |
| GB03, GB04 | `grokBuildReasoningEffortOpening` | Scripted Grok receives `grok-4.7` before `xhigh`. |
| GB06 | `grokBuildTokenUsage` | A recorded cumulative snapshot already includes its child. |

For a new observation, retain the case ID, exact package and runtime versions, platform, route,
model and choice, native destination, first report and test name. Record transmission, reported
value and actual use independently. Never include secrets, prompts, replies or personal paths.
