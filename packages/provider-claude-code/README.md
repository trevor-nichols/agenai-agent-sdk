# @agen-ai/provider-claude-code

Run Claude Code from a Node.js application through Anthropic's Claude Agent SDK. The provider
starts one SDK query per session in that session's working directory, maps Claude Code's native
tools, prompts and events into Agent Protocol V14, and resumes and forks Claude Code sessions.
Claude Code owns its tools, subagents, skills, hooks, plugins, MCP servers, settings files, memory,
web tools, account state and self-updates. The ordinary driver preserves those defaults.
SDK 0.5.5 adds a [controlled provider](#one-approved-local-prompt) that forwards approved
native settings for one new session.

| Entry | Use |
| --- | --- |
| `@agen-ai/provider-claude-code` | `CLAUDE_CODE_PROVIDER_KEY`, `CLAUDE_CODE_PROVIDER_DESCRIPTION` (the provider's `ProviderDescription`), `createClaudeCodeCapabilities` and the configuration field names (no side effects) |
| `@agen-ai/provider-claude-code/node` | `createClaudeCodeProviderDriver`, its options and diagnostics, and the two recorded-release constants |
| `@agen-ai/provider-claude-code/testing` | A scripted Claude Agent SDK, recorded Claude Code fixtures and a scripted `claude` executable for offline tests |

## Run a session

The provider supports macOS and Linux with Node.js 22 or newer. Install
`@anthropic-ai/claude-agent-sdk >=0.3.328` beside this package. While **0.5.5 is pending**,
use a built SDK checkout (`pnpm install`, then `pnpm --filter '@agen-ai/*' build`) or a
complete set of matching local archives. After publication, install the coordinated
AgenAI packages together.

```sh
pnpm add @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-claude-code@0.5.5 @anthropic-ai/claude-agent-sdk
```

With a Claude Code sign-in or an exported `ANTHROPIC_API_KEY`, create a host and open a session.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

const driver = createClaudeCodeProviderDriver();
const instanceId = parseAgentInstanceId('claude-local');
const host = await createAgentHost({
  drivers: [driver],
  instances: [{ instanceId, providerKey: driver.providerKey, driverConfiguration: {} }],
});

try {
  const session = await host.openSession({ instanceId, cwd: process.cwd() });
  const result = await session.run('Explain the role of the current directory.', {
    onRequest: async () => null, // null sends Claude Code's own cancel for the request.
  });
  console.log(result.outcome);
  await session.close();
} finally {
  await host.dispose();
}
```

### Executable and version advisories

Set `pathToClaudeCodeExecutable` to an absolute path to select that file or to `'bundled'`
to select the SDK's binary directly. Otherwise the provider runs the first executable
`claude` on the child's `PATH`, falling back to the bundle when none is found. Each short
command (`--version`, `--help`, `auth help login`, `auth status`) has its own
`limits.probeTimeoutMs` deadline (default 10,000 ms) and content-free failure diagnostic.

Readiness reports the following fields in `diagnostics.data`.

| Component | Detected version | Advisory | Recorded against |
| --- | --- | --- | --- |
| Claude Code | `executable.claudeCodeVersion` | `compatibilityAdvisory` | 2.1.351 |
| Claude Agent SDK | `sdkVersion` | `sdkCompatibilityAdvisory` | 0.3.351 |

Check `executable.source` for `configured`, `path` or `bundled`. Each version is compared
independently. A newer version gets `harness_version_newer_than_recorded`, an incomparable
one gets `harness_version_unknown`, and an equal or older version gets no advisory. Neither
advisory restricts launch or updates. A missing SDK still gives `missing_executable` with
`claude_code_sdk_not_installed`. A configured or PATH executable that fails to report a
version gives `missing_executable` with `claude_code_executable_unusable`.

“Recorded against” identifies the pair used for the [reviewed recordings and checks](#testing)
on Linux x64 (glibc), Node.js 24.18.0. The public `/testing` samples remain
`claude-code-2.1.328`.

## Credentials and environment

| `credentials` | How Claude Code authenticates |
| --- | --- |
| Omitted or `'harness-login'` | Claude Code's own login, cloud provider variables or `apiKeyHelper`. |
| `{ apiKey }` | Adds `ANTHROPIC_API_KEY` to the session's environment and nothing else. |

`env` replaces the inherited environment. The API key and `configDir` (Claude Code's
`CLAUDE_CONFIG_DIR`) are added on top. Claude Code and the commands it runs can read that
environment, so supply credentials server-side; what the provider replaces in published output is
described under [Credential masking](#credential-masking). `clientApp` sets `CLAUDE_AGENT_SDK_CLIENT_APP`.
`mcpServers` adds MCP servers beside Claude Code's own. `executionLimits` passes Claude Code's
`maxTurns`, `maxBudgetUsd` and `taskBudget` only when set.

The runtime exposes authentication state on both routes. Only the logged-in route offers the
`terminal` flow and sign-out. The provider reads `claude auth help login` when you call
`authentication.listMethods()` and again when you start a login. Pass a returned `methodId`
alongside `flow: 'terminal'`. A removed or unknown choice fails before any prompt appears.
A failed help probe rejects discovery and blocks sign-in, including requests without a method ID.
An empty list means the help command succeeded and listed no recognized login flags.

| Method ID | Native flag | What a changed `claude auth status --json` can confirm |
| --- | --- | --- |
| `claudeai` | `--claudeai` | A first-party Claude subscription login without a competing key source. This is the default when available. |
| `console` | `--console` | A first-party Console login with a `/login managed key`. Console uses API usage billing. An environment key cannot confirm this login. |
| `sso` | `--sso` | Claude can start SSO but its status cannot confirm how the user signed in. A changed authenticated account yields `claude_code_login_sso_unverified`. |

The provider shows the selected command for the user to run in their own terminal. It includes
`CLAUDE_CONFIG_DIR` when `configDir` is set and withholds the whole command if it contains a
known credential. Never execute progress text automatically. A direct provider call without
`methodId` preserves the original command, `claude auth login` with `--claudeai` when listed.
The provider polls for a change in native sign-in status. An unchanged sign-in cannot complete the
attempt. A different authenticated route fails with `claude_code_login_route_mismatch`. Check
the actual state after a failure because Claude may have changed accounts. A successful route
check does not identify a particular person or organization.

`signOut` runs `claude auth logout`. A caller that stops
waiting gets `accepted` at once. The instance owns the logout command and the fresh status read
that confirms it. Concurrent public status reads share one command. Aborting a read rejects that
caller's wait. A call after settlement starts a fresh command, including an immediate retry after
failure. If every application caller leaves, the provider reports the shared outcome once through
`claude_code_abandoned_call_settled`, with operation `sign_out` or `auth_status`. One login or
logout owns a config home at a time, symlinked homes included. When Claude Code reports no usable
credential, readiness reports `claude_code_login_required`. A sign-in Claude reports by a method it
does not name (`oauth_token`, which covers `ANTHROPIC_AUTH_TOKEN` and `CLAUDE_CODE_OAUTH_TOKEN`) is
ready, with Claude's method in the readiness diagnostics.

## One approved Local prompt

After discovery, use the fresh `menu.reservationId` to reserve native storage
before approval. Check that the workspace and storage are yours and that no
existing session uses this ID. Keep it separate from the SDK session ID and
the probe. The driver uses this exact UUID in the new query. A reservation
alone gives no authority to adopt or delete native state. Compare it with
`receipt.ids.sessionId` once the harness reports its session.

Use `createClaudeCodeControlledProvider` from `@agen-ai/provider-claude-code/node` for one
fresh, authorized text prompt. Supply an explicit executable (or `bundled`), credential
route, existing private `configDir` and a minimal environment with an absolute `HOME`.
Use a dedicated directory per Trial. The host owns isolation, state and changes to credentials.
For a session without registrations, declare
`sourcePolicy: { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' }`.
Repeat the policy in the selection. A signed-in session can select approved settings files.
API-key sessions always require an empty list. Both routes accept individually registered
inline settings, stdio MCP servers, text-only plugins and private memory and plan directories.
Keep memory and plugins outside the checkout. Use a private descendant of the workspace for plans.
The host provides `approvedSources` at construction, identifies those inputs with its authority
revision and shows the actual choices for consent. Only the source names and registration
markers enter the proposal and receipt. Treat argv settings and server definitions as visible
to local process inspection. Keep credentials out of them. Managed policy may still apply.

Use `settingsDelivery` or `mcpServersDelivery` in both source policy and selection to choose
`argv` (the default) or `initialize` independently. Each requires a corresponding payload.
Initialize delivery verifies the first request and requires `settings_applied` or
`mcp_servers_applied` before input. An incompatible SDK or CLI ends the opening without
retrying on argv. Keep these inputs nonsecret on either transport. The CLI can forward them
to other processes. Command hooks in registered settings travel with those settings.
`hooks_applied` concerns native SDK callbacks. Neither a settings acknowledgment nor a hook
listing proves execution. Require `hooks` for exact settings and enabled listing rows on
registered commands. The driver checks again before input. MCP connection status is a
separate primary stream observation. For registered sets the driver matches names privately
and marks missing or unrelated entries partial.

Materialize the driver, call `discover` on the actual working directory, then `prepare` with
a concrete selector, optional advertised effort and startup settings. Return the one-use
approval handle only for the reviewed proposal. Use the approved session ID, configuration
and interaction mode. Discovery owns the no-input readiness check. The controlled route
does not enroll, resume, branch, steer or accept a second Task.

Use `menu.toolRules` to choose named `allowedTools` pre-approvals and `disallowedTools`
exclusions. Only exclusions accept `Agent(fork)` and `mcp__*`. Keep `tools` for inventory.
Add either nonempty rule list's field name to `requireBeforeInput` to require an exact
command-line rule match at opening and before input. The `permissionRules` report gives
only a count. Even a matching listing cannot establish enforcement on a specific call.

For a controlled JSON response, approve `output` at preparation, inspect the private
`launch.readOutput()` and open the fresh session with that request. Leave the first turn
unchanged. A filtered reply or a value that needs repair cannot become a JSON answer.
A selected automatic window requires matching native context. Percentage delivery and
threshold readback remain separate. The strict command sandbox checks operational status
at opening and before input. It cannot prove that each action ran inside a sandbox.

The driver refuses the launch if Claude Code reports prior primary activity before the
first prompt. Examples include a tool waiting on a foreground task, a session model
fallback or a hook that reports prompt submission, tool use, a response or compaction.
A foreground subagent at spawn depth 1 identifies a main-thread tool call even
when Claude omits the tool ID. A missing parent task ID alone cannot establish this.
The driver checks hook starts, progress and completion even without a prompt ID.
It also checks for a model request or retry (`requesting` or `system/api_retry`),
active compaction and compaction outcomes, including failures reported with a
null status. Idle or consistent mode-only reports, retries of separate control
requests and startup hooks such as `Setup` and `SessionStart` leave the prompt available.

A post-turn summary, a nonempty mid-turn progress summary or a goal with completed
iterations also indicates earlier work. A new or cleared goal can arrive at startup.
The startup context check rejects positive output tokens from the latest API
response. System instructions and tool definitions can occupy context before the first prompt.

A fallback with no scope changes the session model even if Claude Code omits the refused
prompt ID. After dispatch the receipt records a reported session reroute separately
from the turn outcome. Local fallbacks, startup notices, child turns and independent
task notifications can still arrive.

The driver checks SDK callbacks as they arrive, independently of streamed events.
A primary tool request or model refusal dialog before dispatch blocks the prompt.
Before dispatch, the driver denies tool requests, declines MCP elicitations and
leaves dialogs unanswered. None carry over to the new Task. Child requests and
startup elicitations alone do not disqualify the session.

Omit `permissionMode` to inherit Claude Code's mode. If the handshake leaves it
unspecified, the first primary `system/init` or `system/status` mode before input
becomes the baseline. The driver sends no mode setting. A conflicting report
before the prompt refuses the launch, even if Claude later restores that mode.

A primary assistant response or stream start that names a different model invalidates
the evidence immediately, even before Claude echoes the prompt ID. A stream start alone
cannot confirm model use. The receipt records assistant model use once Claude links the
turn to the prompt. A later matching initialization cannot clear a conflict.
Once the primary result arrives, another initialization can still contradict
the selected model. It cannot confirm which model ran, even while the terminal
event waits for the consumer.
If a conflicting reply echoes the prompt ID but omits the session ID, the receipt
marks the evidence incomplete without attributing model use to that reply.
If Claude names a conflicting model in a refusal for the approved prompt and
reports no fallback, the receipt records the conflict without a retry or reroute.
Stream starts and targeted refusals can also name gateway or dated model IDs.
The driver checks those IDs privately and records a conflict without copying
the reported ID into the receipt.

When you select an effort, a conflicting `system/init.effort` before the write blocks
the prompt, even if settings matched. `null` means Claude will send no effort parameter.
An omitted field adds no evidence. After dispatch, `nextMessageEffort` records what
Claude reports for its next message. It cannot establish what the submitted prompt used.

Claude Code can consume a queued prompt as part of a batch or an autonomous turn.
If the result names the approved prompt, the driver fails the controlled turn with
`claude_code_ambiguous_result`. A primary reply or result marked with `resume_reason`
also identifies prior work. The driver treats it as ambiguous even if it omits
the prompt ID or names only the approved prompt. It never retries the prompt.
A merged assistant, non-ping stream or thinking-token reply in the same session
can acknowledge the prompt before its result arrives. The driver also checks
prompt IDs on `system/init` and `system/status`. When those frames list consumed
prompts, the list determines whether the approved prompt was among them.
An ambiguous result cannot create a history anchor, even if the first assistant
message looked like the Task's own reply.
The driver withholds the rest of the merged reply, including
blocks without prompt IDs. The result remains ambiguous even if it later names
only one member of the batch, including its last prompt, or omits the IDs.
When the result identifies the reserved session, the driver retains its cumulative
query usage and marks the Task's own usage unavailable. It never assigns the
entire batch to the Task.
Child results and independent autonomous results cannot finish the controlled turn.
An independent result in the same session contributes only to cumulative query usage.
An incomplete result keeps later query snapshots partial. A result naming other
prompts without an autonomous origin also invalidates the control evidence.
When a reply identifies another prompt, the driver keeps later blocks from that
message out of the Task even if Claude omits the prompt ID on those blocks.
A first block without a session ID can exclude another prompt's output, but it
cannot establish the session or confirm delivery of a shared prompt.
Interleaved blocks with a known approved message ID still reach the Task.
A primary command for another UUID counts as outstanding from `started`
until its matching result. A queued command alone does not count. The driver
withholds new grants and affirmative answers to pending requests while the
command is outstanding. Denial and cancellation remain available.
While another prompt is awaiting its result, an anonymous primary result fails
as ambiguous even after initialization or an approved prompt echo. A result
naming the approved prompt alone can still finish its separate reply.
At that boundary the driver clears any provisional start, assistant error and
history anchor still unassigned to the approved prompt. A prompt ID echo or
matching lifecycle start preserves the prompt's own state. A tool result advances
the controlled history anchor only when its tool calls belong to this turn.
A primary result without a prompt ID also fails as ambiguous unless Claude already
marked the turn after dispatch. An ordered result following only a post-dispatch
initialization can settle the turn, but the receipt records incomplete evidence.
The first accepted result settles the turn. A later result cannot fill in missing
details or change that outcome. If credential masking withholds a result subtype
or reason, you still receive the native turn outcome. The receipt records a
conflict and invalidates the evidence without exposing the protected value.

For eligible models, `fastMode` sets a preference. Claude Code reports `fastModeState`
separately and may be off or in cooldown even when requested. With `fastMode: false`,
an active Fast report before input blocks the prompt. A later active report invalidates the
evidence while preserving the turn outcome. Require `fastModeState` before input if the
native report is essential.

Keep consent current through the turn. The driver rechecks it before handing Claude Code
an approval, answer or confirmation. It rejects affirmative replies when consent expires or
is revoked, or once it reads the primary result, even if your application still has buffered
output to read. You can still deny or cancel a pending request, interrupt the turn and close
the session.

Read `launch.receipt()` after disposal. The root export `parseClaudeCodeControlReceipt`
verifies portable evidence without loading the peer. A dispatched receipt must name
the prompt. If the queue write failed before binding the prompt ID, delivery remains
uncertain. Distinguish SDK options from startup
reports, observed model use, terminal outcome and cleanup. See the standalone SDK’s Claude Code driver guide for source, mode and readback limits.

## Native capabilities

- The configuration catalog exposes `effort`, `model` and `permission_mode` from Claude Code's
  model list and the installed CLI's `--help` choices. Each field offers `claude-default`, which
  sends nothing and keeps the user's own settings. `auto` is listed only when the model in effect
  supports it, and `bypassPermissions` only when the process is not root. The model in effect is the
  member's selection, else the model Claude reports it runs, matched to its row by the row's value or
  the model id it resolves to, else Claude's default row. `--help` lists some modes under another
  name than the one Claude applies and reports (2.1.328 lists `manual` and applies it as `default`):
  the catalog offers each mode once, under its `--help` name, and every write and every comparison
  with what Claude reports uses the mode Claude applies (`src/node/permissionModes.ts`, checked against
  the installed binary by `tests/permissionModes.test.ts`). A selection applies through Claude Code's
  own `setModel`, `setPermissionMode` and `applyFlagSettings` for effort. The provider checks that
  the session can still write in the same step that sends the request. Each write stays owed until
  the SDK matches its own reply or Claude Code's exit is observed. The provider applies the opening
  permission mode through `setPermissionMode` after the session starts, so `claude-default` returns
  to the mode Claude itself started in. One
  controller per session sends every permission-mode write in order (the member's selections, a plan
  turn's `plan`, and the write that ends it) and accounts for a mode the member chooses in Claude's own
  dialog (an `ExitPlanMode` answer or a remembered suggestion carrying `setMode`), which travels through
  Claude's callback with no setter sent for it. Claude answers a write that changes its mode before
  reporting the change once, in order, in a `status` frame. A write that leaves the mode unchanged
  emits no report. Claude can also hold `auto` behind a pending model switch and answer it success,
  unapplied, once another write comes. After a successful matched reply, the controller checks the
  mode evidence to decide whether the write applied. A same-mode write can complete on its reply
  when the catalog already shows that mode and no earlier write still has a report to come. A
  `status` or `init` frame can update the mode shown in the catalog while the reply is pending.
  If Claude exits without replying, or answers success and the mode is still unconfirmed at the end
  of the interrupt grace, the selection returns `accepted`. The controller keeps the member's
  intent from the starting mode, each selection Claude acknowledged and showed applied, and each
  change Claude reports making itself (its plan dialog or plan tools, which the member answers).
  A mode Claude names that none of its `--help` choices applies (a newer release's) is kept as
  Claude named it, never written over, with a content-free `claude_code_permission_mode_unrecognized`
  diagnostic. A plan turn starts only from a mode one of Claude's `--help` choices applies (none known,
  no plan turn), once every selection Claude answered before it is decided, so there is always a mode to
  return to; else it fails with `claude_code_plan_mode_not_applied` and nothing is written. Its prompt
  goes out only while Claude shows plan mode and the turn still holds it (or the member chose plan),
  checked in the step that writes the prompt. A plan turn stopped or closed before its `plan` setter is
  sent writes nothing and owes nothing back. Per-turn plan mode ends at the turn's end, interrupt,
  cancel or close by writing the intent back, once every selection sent before is decided, whenever
  Claude may show another mode; it counts as restored only once Claude shows it. A restore still
  waiting when its grace ends is revoked, never sent later into another turn. A restore Claude refuses,
  does not show within the grace, or the session can no longer send publishes
  `claude_code_mode_not_restored`, and the turn keeps its own outcome (at close, a diagnostic). Close
  writes the intent back only after Claude settled a running plan turn; a turn Claude never settles is
  left as it is, as Claude Code is ended next and a resumed session starts from its own settings.
  Claude Code applies its settings' `defaultMode` only as a session starts, under its own trust rules
  (an `auto` or `bypassPermissions` default from a project's or local settings is dropped), and a
  running session never follows a later change, whatever `get_settings` reports;
  `tests/planModeOracle.test.ts` pins both against the installed Claude Code. So the intent is the mode
  Claude itself would keep, and nothing is written before a later turn. `tests/modeController.test.ts`
  explores every order of selections, plan turns, Claude's answers, refusals and unanswered writes,
  Claude's own changes and dialog choices, acknowledgements that reach the provider after Claude's next
  change, init frames, an overtaken `auto`, a plan prompt waiting on the configuration read, and close at
  every point, and checks each finished run against Claude's own state and what its frames showed.
- The catalog is read before any session through a short-lived query that sends no prompt
  (Claude's `initializationResult().models`, else `supportedModels()`). It is cached per instance,
  refreshed by each session's initialization and read again after a sign-in or sign-out.
- Each listed model's option also carries its own effort menu (`dependentOptions` for `effort`):
  `claude-default` and the levels its row reports, labelled as the effort field labels them. So
  before a session a picker can show every model's own efforts, and a host that checks a whole
  opening (`safeParseAgentSessionConfigurationFor`, as `@agen-ai/agent-host` does) admits a model
  with an effort only that model offers. Claude reports no default effort per model, so menus have no
  `defaultOptionId`. A menu is known only when the row states it: `supportsEffort: true` with
  distinct levels that are all valid protocol ids other than `claude-default`, or an explicit
  `supportsEffort: false` with none, whose menu is `claude-default` alone. Any other row reads as
  unknown and carries no menu. That includes a row with neither property, which is how Claude Code
  2.1.328 reports a model without effort. A model value two rows share, `claude-default`, and a model
  kept only because the session holds it carry none either. Menus are admitted whole within the
  catalog's shared budget, so a known menu can still be left out. A menu is also left out whole when
  its wording holds a credential the guard learned after the display policy formatted it, or when
  such a credential left a label blank. A flat option's label in that case gives way to its field's
  fixed label, and such a description is left out ([Display-policy rewrites and credentials learned
  later](#display-policy-rewrites-and-credentials-learned-later)). When a model has no menu, use the
  flat effort field.
  Menu ids are Claude's own values, verbatim; their labels pass the display policy and the
  credential guard as the effort field's do. The effort field itself still lists the model in
  effect's levels, and a model switch writes only the model: the chosen effort stays, even where the
  new model's menu lacks it, so an application proposes an effort from that menu with the switch.
- Tool events describe command executions, file changes (workspace-relative paths), MCP calls,
  web searches and fetches, and other tools. Unknown tools map to generic tool items. A command's
  stdout and stderr are published unchanged as separate `command_output` deltas. A file change's
  kind comes from Claude's own result: `create`, or an edit with no original file, is `created`;
  `update`, or an edit of an existing file, is `modified`; anything else is `unknown`. Its diff is
  Claude's `structuredPatch` (a created file's content when there is none), published as
  `file_change_output`. Every tool's result text then follows on the item's own stream: Claude's
  model-facing result (unless it only copies the command's output) and any text in its structured
  result, as `command_output` for commands, `file_change_output` for file changes, and `unknown` for
  MCP, web, collaboration and other tools, which have no stream kind of their own in the protocol
  (a recorded protocol gap). Claude's elapsed time for a running tool (`tool_progress`) is the live duration
  of a command, MCP or other tool item, and a hook's progress output is shown while it runs. Claude
  reports no exit code or working directory for a command, so the provider sets none. Web tools'
  durations have no protocol field. Every item's outcome comes from one function over Claude's own evidence: the
  report's error and interruption flags (`is_error`, a hook's or task's outcome) and the result's
  permission denials. Success needs Claude's report with every flag known and none saying failure. An
  item Claude never reported, or reported with a value the provider does not recognize, is never
  completed: it stays open while the turn runs, and the turn's end settles it as canceled or failed.
  A tool item opens when Claude starts streaming the call (`content_block_start`) and its input grows
  with each delta. A streamed Edit shows the path and replacement text received so far.
  If the turn ends early, its failed item retains those details and publishes the proposed diff.
  A streamed TaskCreate takes its subject from Claude's input.
  The router recognizes retransmitted stream envelopes by UUID and block starts by native message ID
  and block index. A repeated start without a native position or envelope identity opens another item.
  A terminal repeat under the same native identity is dropped when the result is identical.
  Tool results also retain their envelope and block position when available. A longer assistant or
  hook snapshot after completion publishes the extension on a separate item carrying the native ID.
  A detached WebSearch or WebFetch result, or a background MCP notification with resource links,
  can arrive in a later turn. Its separate result item retains the originating tool call ID.
  One synthetic MCP resend can still repeat a value such as `from-project` when its text changes
  and its structured mirror repeats the earlier value. The historical public samples do not show this shape.
- Approvals offer exactly Claude Code's own choices: allow once, allow and remember (only when
  Claude suggested rules, carrying Claude's whole suggestion set), and deny. `defaultToNo` puts
  deny first and `suppressAlwaysAllowRule` removes the remembered choice. Claude Code owns what a
  remembered rule covers.
- `AskUserQuestion` becomes an elicitation with Claude's options, previews (in each choice's
  description) and multi-select. It is answered by Claude's exact question text, with Claude's own
  multi-select join and the chosen preview in `annotations`. Questions that share a text are
  published and share one answer, because Claude keys answers by text. MCP elicitations read fields
  as Claude's own form does: `enum` with `enumNames` and titled `oneOf` are single selects,
  `items.enum` and titled `items.anyOf` are multi-selects, and numbers and formatted strings are
  text fields checked with Claude's own messages. They keep every field's type and optionality, and
  the provider never cancels them.
- `ExitPlanMode` publishes a plan artifact and a plan approval with the rows Claude's own plan
  dialog offers: "Yes, auto-accept edits", "Yes, manually approve edits" and "No, keep planning".
  The first row is "Yes, and switch to Bypass Permissions for this session" when the session
  launched with bypass available, and "Yes, and use auto mode" when Claude entered plan mode from
  auto. Past Claude's 200,000-character limit only "No" is offered. Claude's clear-context and
  Ultraplan rows act in Claude's terminal and have no SDK reply, so they are not offered.
- User dialogs: the provider declares `refusal_fallback_prompt` and `auto_mode_server_fallback` in
  `supportedDialogKinds` and answers them with Claude's own replies. Claude sends no other kind.
- Only the application's answer decides a prompt. A display policy that changes, hides or breaks a
  field, or a protocol bound that truncates one, never answers or refuses it: every option is
  delivered, and each altered field is marked before the prompt's `request.opened` by a
  `runtime.warning` coded `claude_code_request_display_altered` (`…_display_generic` when generic
  text stands in), whose `context` names the request and field path and whose message carries no
  content. The policy reaches display text only, never ids, enums, rule identities, paths or model
  ids. Prompts wait in arrival order with no capacity limit. A Write's, Edit's, MultiEdit's or
  NotebookEdit's proposed change is published on its tool item as `file_change_output` when the
  tool starts, before any prompt about it; Claude's positioned diff follows at the result unless it
  repeats the proposal exactly. A prompt about a tool opens on that tool's item: it waits while the
  frame that starts the tool is read and not yet published, however long the application takes to
  read, and opens on a provider-made subject only when every frame Claude Code wrote before the
  prompt has been read and none starts the tool. No timer decides it.
- Native subagents appear as collaboration updates with `stop` and `inspect`, one node per run (a
  task Claude resumes under a new `run_id` is a new node). A finished node carries Claude's own
  notification summary. `stop` goes to the run's own task through Claude's `stopTask` and is
  confirmed by Claude's terminal frames. Repeated calls join an outstanding stop. Aborting rejects
  that provider call with the caller's reason. Claude's later confirmation publishes the canceled
  node through its normal update. A refusal leaves the node running and the stop owed for cleanup.
  When paused output, close or the confirmation deadline ends a wait before a terminal frame, the
  provider rejects it as unconfirmed. The deadline starts when Claude answers `stop_task`. The runtime
  registry wraps a rejected stop in a delegated-operation error with the provider rejection as its
  cause and fences that session. A subagent's text,
  reasoning, tool calls and file changes are its own items, attributed with
  `providerRefs.conversationId` (`claude-agent:<task>`), and its prompts open on its own tool item
  with the same attribution. Its plan tools stay its own items and never
  replace the turn's plan, because the protocol has no per-subagent plan event. Progress and
  summaries are Claude's text, never trimmed.
- A turn's prompt and steering are written with `origin: { kind: 'human' }`, the provenance the SDK
  requires a host to give keyboard input (its strict human-input checks treat input without one as
  unattributed); the protocol names no other author for them. The provider's own `/compact` is
  written without one, as the SDK documents for input a host composes.
- Steering pushes input into the running turn. It is `delivered` only when Claude Code's lifecycle
  frame shows the running turn consumed it. While the turn's output is paused because the application
  is behind (see below), steering is rejected as `claude_code_steering_unread` without writing
  anything, because Claude's confirmation could not be published; a steer that was sent before the
  pause reports `delivery_uncertain` with the same code. A caller that aborts its wait for input
  already sent gets `delivery_uncertain` (`claude_code_steering_unconfirmed`) at once; the input stays
  owned, and when Claude confirms or ends it the outcome is reported once
  (`claude_code_abandoned_call_settled`, `operation: 'steer'`). Input still queued when the turn ends is withdrawn
  with Claude's `cancelAsyncMessage` and reported rejected. A close never waits for that reply: it
  starts the withdrawal, closes the connection, and the input is reported rejected with the session's
  stop. Whatever a call is refused for because the session stopped (a turn, steering, a setting, a
  subagent's stop, an environment read), the application sees the session's stop itself:
  `claude_code_session_closed` once close began, Claude Code's end (`claude_code_process_exited`, or
  the provider's own reason) or the instance's disposal (`claude_code_instance_disposed`). An abort of a turn before its prompt is written writes nothing more,
  and a plan mode Claude acknowledges after the abort is put back. An interrupt acknowledgement is not
  settlement: the turn ends when Claude Code's result arrives, classified by its terminal reason
  first, so an aborted or unknown ending is never published as completed. A result that names no
  prompt (an older Claude Code) ends the running turn once Claude has begun it, unless its `origin`
  is a kind the SDK declares for a turn Claude starts itself (a task notification, a channel, a peer,
  a coordinator, an observer or an auto-continuation); an origin kind this build does not know
  follows the same rule as no origin.
- Resume reopens a saved session. Branching uses Claude Code's own fork with `resumeSessionAt`
  and leaves the source intact. History anchors (`claude-fork-v2:<conversation>:<message>`) name
  the conversation they belong to. After `/clear` (Claude's `conversation_reset`), `turn.completed`
  carries the new conversation in `providerRefs.conversationId` and later anchors fork it.
  Limitation: the session's binding keeps the conversation it opened with, so closing and resuming
  after `/clear` restores the conversation from before the clear. The runtime and host have no way
  to update a binding yet.
- Structured output uses Claude Code's native JSON schema option. Local PNG, JPEG and WebP
  images reach Claude Code as base64 image blocks. `/compact` and automatic compaction become
  context compaction items with Claude's token counts. Manual compaction is a `session_control`
  operation, offered while the session lists Claude's built-in `compact` command: it sends Claude's
  own `/compact [instructions]` and completes only on Claude's compact boundary, after its callbacks
  settled and its usage was published, with Claude's own summary of the compacted conversation as
  its `outputText` (the provider's sentence only when Claude wrote none).
- Context usage comes from Claude's `getContextUsage` after each turn and each compaction, as a
  session-scoped `context.usage.updated` before `turn.completed`. A drop without a compaction is not
  published, and a `claude_code_context_usage_not_reported` warning says so. The turn's end waits for
  Claude's answer at most `limits.contextUsageReadMs` (default 5,000); past it the turn completes
  without the sample and a content-free `claude_code_context_usage_unanswered` diagnostic says so.
- Account quota on the login route reports each window Claude's `usage` control reports, with its
  utilization and reset time. Signed out, it needs authentication. The API-key route and a Claude
  answer without plan limits are `inapplicable`.
- Environment reads list Claude's own commands, agents and MCP servers (a short-lived query in the
  requested directory before a session, the live query in one), plus the skills and plugins in the
  session's init frame. A list Claude does not answer is `unavailable`, never an empty catalog.
- Usage has two non-additive views of Claude's result counters: the whole query (one epoch per
  session materialization) and each turn. A turn view is never added to the query view. Usage the
  protocol cannot carry is reported as a `claude_code_usage_not_reported` warning, and the turn
  keeps Claude's outcome.

## Output and diagnostics

Claude Code's text passes through subject to Agent Protocol bounds and the optional
`displayPolicy`, which is applied once to each raw value; a policy that throws or answers with
anything but a string refuses that value, which is then omitted, never published unfiltered. The policy sees display text only, never an
identifier, reference, digest, protocol value or catalog option id, so no policy can omit or alter a
reference, a request or a catalog option; an item or option whose label it refuses keeps the
provider's fixed content-free label. Long stream text is chunked within the
protocol's delta limit. A few protocol fields admit no surrounding whitespace: a command, tool or
server name that has some is omitted from its canonical field and published exactly as the item's
title, and other canonical fields lose only the surrounding whitespace the protocol forbids.

Claude's warnings and degraded-state notices become `runtime.warning` events carrying Claude's own
text: informational messages and notifications, permission denials, model refusals and fallbacks,
a failed compaction, plugin install or file persistence, mirror errors, lost session writes, worker
shutdown, authentication errors, and rate-limit warnings and rejections. The turn keeps the outcome
Claude reports.

Before any text reaches a display policy, an event, a port result or a diagnostic, the provider
replaces credential values with `[REDACTED]`, wherever they appear (text, values, object keys,
structured output). The masking rules live in `src/node/credentialText.ts`.
It reads two views of the same native text: each native value on its own, ending where it ends,
and each public stream's concatenation, ending when the stream settles (its item's end, a cut or
teardown). In each view a whole credential is replaced; a run matching the start of a credential
and followed by different text is ordinary, whatever its length; and a run still pending when the
view's text ends is replaced when it is at least half the credential. When the learning source
recognizes an authentication scheme, only the token characters covered by the run count toward half
the token. For `Authorization: Signature keyId=xx`, `gnat landed.` stays ordinary while the initial
`ure keyI` in `ure keyI landed.` is replaced. A raw password with the same spelling keeps its own
whole-value threshold. In a native value's own view, a run at the value's start that matches
the end of a credential is also replaced when it is at least half the credential, and so is a value
whose initial run matches at least half a credential starting inside it, even when other text follows, because
Claude can continue a cut reply in a new message (after `max_tokens`, a truncated response, or a
resumed turn), and cut that one again, and the provider cannot know which value continues another;
across any split, only the shorter piece, under half the credential, can be published. A value's start is held until this
resolves. The application sees the stream's text with the union of both views'
replacements, each replaced run as one placeholder, and text is held only until both views have
resolved it. The public streams are each content block's item (Claude's stream deltas are one
native value, each `assistant` frame another), each tool's output (a command's stdout, then stderr,
then result text, with each MCP resource-link name and URI a separate native value) and a file change's output (the proposal, then Claude's diff, then result text).
A proposal or diff is provider text (headers, line prefixes, the newline that ends a line without
its own) around native values, each its own: the path, a Write's content, an edit's old and new
text, a cell's source and each `structuredPatch` line. Claude's deltas and frame share one position:
only text beyond it is new, and a copy already covered adds nothing. A frame that disagrees with the
streamed text keeps the deltas as they were and is published whole as the item's final value (its
`summary`, or a sibling item `…:final` when longer than a summary holds), as one native value of its
own: text in another field never releases a stream's pending run, and a later copy can add a
replacement, never remove one, and only at the same position: a copy holding the credential
elsewhere proves nothing about the stream. Every other published string (tool input summaries, titles,
permission text, labels, progress) is one native value, ending where it ends. A field the provider
trims or bounds (a title, a summary, a label, a plan within its byte limit) is settled whole first:
the complete native value is judged, its own view ending where the value really ends. One fitter
(`src/node/fit.ts`) then cuts the published text only between units, a placeholder being one unit,
and trims canonical fields, so the field is a prefix of the whole value's published form: a whole
credential is never partly shown, and a credential's prefix that Claude's own text diverges from is
ordinary whether or not the bound cuts it. Sizes are measured on the published text, so a short
credential's placeholder never pushes a field past its bound and no prompt is lost to a credential.
Native text that happens to contain the placeholder string is ordinary text. A field composed of
several values (an approval's description, an MCP field's description, a question's label) settles
each of Claude's values whole, joins them with the provider's own text and fits the result; a display
policy sees a field's fitted text once, and its projection is published whole or left out. The
guard knows fitted text by construction, never by its content: the fitter's result is its own type,
which carries its atomic spans (placeholders, policy projections and structural values) to the one
public boundary, and stream text reaches a `content.delta` only through its public stream, by type.
At that boundary (every port result, every turn output) fitted text has whole credentials learned
since replaced between its spans, never into or across one, and any other string in a text-bearing
field is raw, whatever it equals: it is settled whole and the boundary reports the field
(`claude_code_text_unfitted`, by name only). A structure the provider kit builds from published text
(an event, readiness, a catalog) is published output, marked by its own identity and built again,
never re-judged, when a credential is learned before it is read. A value either would grow is
fitted back into its own length. A display policy's rewrite is built again as the policy returned it
([Display-policy rewrites and credentials learned later](#display-policy-rewrites-and-credentials-learned-later)).
A test enumerates every text-bearing field of every public output (events, sign-in results and flows, readiness, catalogs, quota, environment, operations and
diagnostics) and asserts the boundary never met raw text. In a native JSON
Schema (an MCP form), only `title`, `description` and `enumNames` are display text: a `const`, an enum
member, a `default` that is one of the field's own choices, a property name, `type`, `format` and
`required` are structural, published byte for byte (a choice's value, or its label when it has no
title) and never judged or shown to the policy. A choice is what the form mapping offers, so an
`anyOf` of string and null is free text; every other schema value (a free-text default, `pattern`,
`$id`, `$ref`, `examples`) is text, and the form mapping publishes none of them; Claude's declared enum members (a
suggestion's behavior and mode) inside a composed text are structural too; an undeclared value, or
an identifier quoted in a text field (a dialog's model ids), is text there. A value the model wrote, such as an `AskUserQuestion`
option, is text by origin: its choice value is a local id derived by a keyed hash, and Claude's own
text stays internal for the answer. Protocol
values (item kinds, statuses, enum members, reason and warning codes, field names, identifiers the
protocol validates by shape, and the application's own session and turn ids) are never altered,
whatever credential the guard holds. A field derived from one native value is cut from that whole
value's settled form. A path made relative to the workspace is the settled tail of Claude's own
path, and an MCP call's server and tool names are
the settled pieces of Claude's one tool name, so a credential in the workspace's path never hides a
change and a piece never counts as a value's start or end. Structured output carries only what the application's schema declares, each
declared string settled where it is read; a field Claude adds that the schema does not declare is
never published altered: it is left out at any depth (nested objects, array items, map values,
union branches) and named in a content-free `claude_code_additive_field` diagnostic (`fieldPath`). A retried or fallback request reaches the
application under its own message id, so its reply is an item and stream of its own: it never releases
or repeats what the failed attempt streamed, and the attempt's item stays open until Claude's evidence
or the turn settles it, its value judged as it ends. Tool results reach
the application only through their streams, never as evidence fields. Each content block is its own
item and stream; no item is held open across messages and no text moves between items.
Nothing is withheld because of a credential, with one
runtime limit: a close ends the closing turn before the provider closes, so a tail still held at
that moment is not delivered (the provider flushes it, and the runtime no longer reads the turn).

`onDiagnostic` receives content-free codes: a process exit or startup failure with its exit status
or signal, the stderr byte count and Claude Code's own log location; unfamiliar SDK message kinds
(by kind, never payload); and a failed or timed-out short-lived read.

Claude Code owns request retries. A `runtime.retrying` event means the turn is still running.
Do not resend the prompt. The event has `owner: 'provider'`. It reports `rate_limited` with
`claude_code_usage_limit_retry` when `api_retry.usage_limit.resets_at` is a positive safe integer
in Unix seconds and `rate_limit_type` is omitted or one of `five_hour`, `seven_day`,
`seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included` or `overage`. Other retries
keep `transport` and `claude_code_api_retry`. Valid counters survive independently. If
`maxAttempts` would be less than `attempt`, only the maximum is omitted. The optional
`delayMs` comes from Claude's retry delay, including zero. Claude may retry before the quota
resets, so the reset time is omitted. A separate rate-limit notice can produce `runtime.warning`.

When Claude ends a turn with `five_hour_line_reached` on a success result, `turn.completed`
reports `failed`, category `rate_limited` and code `claude_code_five_hour_line_reached`, even
when `is_error` is false. Requested structured output is `unavailable` with reason `provider_error`.
Cancellation, assistant errors and explicit failure subtypes retain their existing precedence.

`stderr` defaults to counting bytes without keeping them. A throw or rejection from an application
callback such as `onBindingCreated`, `onProviderExecutionStarted`, an output or stderr observer, or
the display policy reports `claude_code_application_callback_failed`. The opening, turn or control
keeps its own outcome. A delivery the validating runtime refused is the runtime's, never reported as
the application's: the provider recognizes the runtime's own refusal by its origin
(`isAgentRuntimeDeliveryRefusal`), never by its class, code or cause, so an application error built
like one is still reported. A failing diagnostic observer is contained without recursively reporting it.
Unfamiliar content blocks, deltas and tool results keep their data through shape fallbacks.

## Credential masking

The provider replaces credentials it learns with `[REDACTED]` in the published fields above.
Masking covers string credentials from the sources and in the formats described below, including
the listed encodings used by Claude Code, its bundled libraries and credential stores. The
2.1.351 observations cannot establish every way the executable might obtain or transform a value.
Most sources learn a value
of 8 characters or more; Claude Code's documented credential variables, the `apiKey` option,
`extraSecretValues` and a plugin option its manifest marks sensitive are learned at any length. Formats
only a hand edit can produce are listed under [Documented limitations](#documented-limitations), with the
over-masking the provider accepts and the sources it cannot read, which it reports untraced and never masks.

### What masking covers

#### The application's values and Claude Code's environment

The protected values are, for the selected route: the `apiKey` option; Claude
Code's documented sign-in variables in the final environment, inherited ones included even beside
an explicit key (the list in `src/node/credentialSources.ts` follows Claude Code's
environment-variable and authentication references and the installed binary, and a test fails when
a documented one is missing); header secrets in `ANTHROPIC_CUSTOM_HEADERS`, in the header maps
Claude's bundled OpenTelemetry exporters send (`OTEL_EXPORTER_OTLP_HEADERS` and each signal's
`OTEL_EXPORTER_OTLP_{TRACES,METRICS,LOGS}_HEADERS`, inherited or in Claude's settings `env`, parsed as
OpenTelemetry parses them: pairs split at `,`, cut at `;`, split at the first `=`, trimmed and
percent-decoded. Each map keeps the last accepted value for an exact name. Credential values retain
their percent-encoded and decoded spellings. Claude's global exporter also builds a separate raw map
without percent decoding or a metadata delimiter. Its selected raw field preserves everything after
the first `=`, including semicolon properties, with surrounding whitespace removed. An empty raw
assignment clears that name's prior raw value), in MCP headers a `${VAR}` fills (in the application's
`mcpServers` and in the files Claude Code loads, below) and in HTTP hook headers, which
fail closed: the token after a scheme (in an `Authorization` or `Proxy-Authorization` header after a
word in `GENUINE_SCHEMES` in `src/node/credentialReferences.ts` (the IANA HTTP Authentication Scheme Registry plus `AWS4-HMAC-SHA256` and `Signature`) or any first word shorter than 8 characters, such as `Bot`; a longer first word,
such as `SharedKey`, a key id or a literal key, is no scheme: the header is protected whole, and that
word and what follows it each on their own, so `SharedKey ${X}` and `<long literal> ${REF}` are never
exempt as reference syntax. Under a credential-term name, a genuine scheme matches in any ASCII
case. Credential terms also compare in ASCII case. Under every name, `Bearer`, `Basic`, `Token`, `ApiKey`, `Api-Key`, `Api-Token`, and `DPoP` also
match in their registered case before one token of at least 16 characters. A file's
`X-Title: Digest summarizer-for-release-notes` stays ordinary). When any source already marks the
whole value as secret, a genuine scheme at its start bounds the token that follows it, at any token
length: a run still pending where a view's text ends is replaced once it covers half of that token. This covers stored values, proxy passwords and declared values. The whole
credential remains protected. The provider also protects
the whole value beside that token under a name holding a credential term (`Authorization` included, so
`DB_PASSWORD: mutual octopus-river` keeps `mutual` hidden; a templated entry's whole expanded value too), the variables an entry references beside its
token (never one that put only the scheme word there, compared trimmed, unless its own name holds a
credential term: `Authorization: ${KEY_ID} ${KEY_SECRET}` keeps `KEY_ID`; a genuine scheme's name alone,
in any case, is public and never learned from any source, literal or referenced, so `TOKEN_TYPE=Bearer`
masks nothing, whether written, expanded or marked sensitive by Claude; a location's name,
`SSH_KEY_PATH` or a `X-Key-File` header, is configuration, never a credential's name), any value under a name containing
key, token, secret, auth, pass, pwd, cred, cookie, signature, jwt, bearer or dsn (a credential term
always outweighs a category term), and any value under a name with no category term anywhere in it
(region, project, account, org, version, content type, user agent, trace, span, request id). Each of
these is inferred, so each needs 8 characters or more: `anthropic-version`, `x-datadog-trace-id`,
`X-Bypass-Cache: 1` and a flag such as `on` or `gold` stay ordinary. Only Claude Code's documented
credentials above and `extraSecretValues`, which declares literal values the provider cannot classify
itself (under names with no credential term), are protected at any length. The provider protects each declared
PEM block and each private key block's PKCS#8 and PKCS#1 or SEC1 forms (`openssl pkey`, `openssl rsa`
and `openssl ec`). When another protected value, such as a declared passphrase or
`CLAUDE_CODE_CLIENT_KEY_PASSPHRASE`, opens an encrypted block, the provider protects its decrypted
forms as `openssl pkey -passin` prints them. Passphrase attempts
derive a key (tens of milliseconds for an scrypt key). Once credential reads have learned their
values, a worker thread tries the passphrases under its own 5 s bound. A pending header policy scan
cannot delay the worker. When opening a session, the provider starts observing header policy
before launch and asks Claude for its settings immediately after the handshake. Only then does
it wait for any outstanding policy reads within the remaining credential budget. Probes without
a settings report skip the header-only scan. A key is protected in the step its
passphrase opens it, so a run the bound cuts short keeps every
key it already opened; a bound that runs out reports `claude_code_key_forms_pending` and keeps the attempts it did not
finish for the next run; a turn during which attempts are pending or start publishes the same warning, and
goes on without waiting. One worker exists at a time (a new run waits for the last one's worker to exit),
dispose stops it, and it never keeps the process alive (`tests/keyUnlocking.test.ts`). Every protected value,
from any source, is also protected as JSON escapes it. The credential source table assigns each
reader its value origin, grammar and written spellings. A noncanonical JSON escape is learned only
from the selected field that wrote it. The provider classifies the value Claude
uses after expansion and decoding. Each protected range keeps its position through variables,
defaults, JSON escapes and percent escapes, including a token inside a default or nested header
map. Only literal text counts toward the credential floor in configured references. Proxy and
other URL credentials can come from the launch environment, settings `env`, or the global
configuration's `env`. The provider parses the whole URL before using its password or query.
For proxy inputs Claude reads with a default scheme, only addresses without an explicit scheme
receive that default. Query values follow form decoding: `+` is a space and valid percent escapes decode alongside
malformed escapes. Resolved MCP reports, reported plugin option values, and inherited URL
passwords are read as raw text. The managed sign-in key in the global
`.claude.json` (`primaryApiKey`) follows the credential store rule. The exact value its consumer uses
determines admission and the length that half of a pending run is measured against. Whole readings also cover the value trimmed of Unicode and
JavaScript whitespace and format characters, and the value with one final LF, CRLF or CR removed.
A pending prefix of a reading uses the exact value's threshold, including for a PEM exported by the
background key worker. JSON, URL and form spellings come from the exact value. Blank text, format-only
text, and a genuine HTTP scheme name by itself stay visible in every source and reading. The identifiers and
configuration Claude Code reads beside secrets (regions, profiles, base URLs, project ids) also stay
visible.
Machine identifiers and digests are not text: Claude's session id, message uuids, tool-use, task and
request ids, fork anchors, model ids and catalog option ids pass verbatim, wherever they appear, so
resume, fork and selection always reach Claude's own values. The one exception is an optional
identifier that equals a protected value as a whole (`providerRefs.conversationId`, a fork anchor
holding such an id, a request's or tool's `providerRefs`): it is left out and the turn publishes
`claude_code_identifier_refused`, a content-free warning. The values a live request offers as choices
are provider-local: Claude's own value when the guard leaves it unchanged, otherwise `option-<n>`. A
credential never withholds an event or ends a turn, session or login: the sign-in prompt's
command, an optional field, is left out when it would carry one (diagnostic
`claude_code_login_command_private`), and the login goes on. A credential can fail a catalog listing only
when its whole value is a field's own label ([A credential spelled like a catalog field's
label](#a-credential-spelled-like-a-catalog-fields-label)). The probes
(`--version`, `--help`) receive none of these variables.

#### Claude Code's configuration

Claude Code reports the configuration it loaded, and the provider learns credentials from that report:
`getSettings()` names the settings sources Claude loaded and the `env` it applied (a documented
credential variable or a custom header map there is protected), and `mcpServerStatus()` names every
MCP server Claude loaded, with its scope, its source, its transport and, for the fields it carries, its
configuration resolved. It carries no stdio server's `env`, no configuration for a WebSocket server, and
for a managed server only its URL's origin and `(value set by your organization)` in place of each header
value. In the historical 2.1.328 and 2.1.332 source records, a session whose transport persists gets every server with no
configuration, and a persisted lane that redacts gets only each server's name and status (2.1.328 bytes
322923114 and 293760792, 2.1.332 bytes 341356120 and 315576597). It also never says which variable a
resolved value came from. A field the report omits or projects is taken from a definition of the
transport Claude reports, or from Claude's effective settings, when one supplies it; the projection's text
is never learned as a value. When no source supplies such a field of a server that can carry a credential
(a stdio server's `env` among them), readiness reports `claude_code_mcp_fields_unreported`. So the provider
reads, and
never writes, the file the server's scope names (a project's `.mcp.json` files, the user or local scope of
the global config, the enterprise `managed-mcp.json`, managed policy's `managedMcpServers`, which Claude
reads as written, a plugin's `.mcp.json` merged with its manifest's servers, given as a file path, an
object or a list of either, the application's `mcpServers`) and uses it only when its own text matches
what Claude reported at every position, exactly (else `claude_code_configuration_mirror_diverged`).
Claude's report is the authority for its MCP servers, for the fields it carries, whichever of its loaders
found them. One reader runs as the report's read starts and at every arrival, over everything that has
arrived, with the same classification and encoders each time: each reply as it settles, and each file
as a read of the files finds it (the read before Claude starts, however late it completes, one as the
report's read starts, one once the settings reply has settled, and the last once both replies have).
What a read of the files found is kept for the process and replayed by every later run with no I/O, so
a reply arriving after a read is joined against it at once: a plugin's manifest, its options'
sensitivity and its servers' templates, each candidate's on its own. The reads keep their sites and
lifetimes: each still reads its file (from the record, in a replay) where and when it did. What is
reused is the costly half of a parse, in the two configuration JSON readers and the bundle manifest
reader only (the ambient credential stores parse on their own): reading each field's spelling, a walk of
the text's tokens after `JSON.parse`. For a valid text whose document is an object or an array, within
256 levels of nesting and the size limit below, the instance keeps, while the text stays resident, where
its spellings are; every later read of the same text, from whichever file, pass, replay or process, runs
`JSON.parse` on it, the parse's own construction, and gets those spellings, each copied, found by own
properties, so its document is built exactly as a parse builds it, new and mutable. On a host whose
built-in functions are unmodified, a read through the instance equals one without it: the walk and the
records it keeps read only their objects' own properties and create properties only on objects they
made, so no property a host adds to a prototype, and no prototype's changed parent, reaches them. While
the host has a change the instance detects (a parent of `Array.prototype` other than `Object.prototype`,
an own index on `Array.prototype` or `Object.prototype`, or an own `key` or `Symbol.iterator` on
`Object.prototype`), a read neither uses nor adds an entry, and the entries already kept stay. A host
that replaces a built-in function (`JSON.parse`, `RegExp.prototype.exec`, `Map.prototype.get`, ...) is
outside that guarantee, since a read without the instance depends on those functions too. The instance
holds at most 16 Mi UTF-16 units of text, 1 Mi units of documents (a value or spelling offset one, an
object or array eight more) and 8,192 documents, the earliest kept leaving first; a text past them is
parsed at every read, its walk included, and the recording of a walk stops as soon as its document is
known to be past the size limit. Decoding a file's bytes and inspecting a skill's, agent's or command's
frontmatter run at every read. None of this promises the same wall-clock timing as without it, nor the
same interleaving with edits, deadlines or outputs. In a synthetic home with 102 plugin JSON files (one
replay reads 1,431 JSON texts), through one session with one turn, with the same 16,505 path calls
(open, stat, lstat, readdir, realpath, statfs, readFile) up to its disposal, the walks of texts of 256
UTF-16 units or more came to 52, of 0.4 million UTF-16 units, where they came to 21,941, of 516 million,
before; every read still runs `JSON.parse`. In a separate measurement after one pass and four replays,
the instance's kept texts and spellings held 0.45 MB of heap. A read that outlives its budget still runs
to its end after the session closes and the instance is disposed: in that home, with the default budget,
4,699 more path calls followed `dispose()` and the process exited within 0.5 s of it returning (1,919 ms
before), and about 100 s after it with a 50 ms budget (8.7 minutes before). Every guarded release of a
process's stderr (what was held, at the report's deadline, at its 1 MiB bound, when the opening is
cancelled or the process ends, and when the wait ends normally; each later chunk; and the guard's
held-back tail when the stream ends), on a session and on a native read, from spawn on and before any
report read has started, writes only after that reader has run over the process's inputs as they are
when it writes: everything its reads have found, the replies taken so far, the instance's shared
secure storage and the plugins Claude's init names. If an input arrives while it runs, it runs again
before the write. A release whose last run still covers every one of those inputs writes at once; time
is not counted, since it only ever withdraws a value (an expired cached response). A run that fails lets
the bytes go with what is known and reports `claude_code_mcp_values_pending`. A literal in a file
already read is therefore masked on any release, before either reply comes and before the read it came
from has finished the rest of the files: the global configuration's `env` and the managed login's
`primaryApiKey` alike, both read from the one global config Claude selects, as both pinned releases
select it (`tests/support/releases/<version>/global-config.json` cites their bytes). That is its legacy
`.config.json` in its configuration directory when that file is regular and nonempty (or writable) and
the default file is absent, unusable, or beside it while the legacy name is listed; otherwise
`.claude.json` (`.claude-custom-oauth.json` with `CLAUDE_CODE_CUSTOM_OAUTH_URL`) under
`CLAUDE_CONFIG_DIR`, else under Claude's home, which is the account's when its environment has no
`HOME`. A relative `CLAUDE_CONFIG_DIR` names a folder in the directory Claude starts in, the working directory's real path, as Claude's `process.cwd()` gives it. A file read more than once (a plugin updated in
place while Claude starts) keeps every version it was found in; each version is judged with its own
declarations and what any of them protects stays protected, so a value one version of a manifest
declared sensitive stays masked after a reload that drops the declaration (an accepted cost). Each
candidate definition is matched on its own: one whose expansion needs a name not yet final waits, and
never takes another's definite match away. A value is decided as soon as every input it depends on has
arrived. From the settings reply alone: the credentials
of the `env` Claude applies (its top layer, so those names are final), an effective hook's literal headers,
the msal spelling of an Azure secret it sets, managed policy's servers in its effective settings, read as
written whatever the status list holds (one that leaves a server out, or names it without its scope), and
the `Basic` of each client ID, an identity provider's (an empty one included) among them, with the secret
Claude's secure storage held when the provider last read it. From the status reply alone: each server's
URL and each header whose name holds a credential term, read as the report is (outside reference syntax,
which only a definition can tell apart). What an input not yet arrived decides waits for it and is never
guessed: a reference to a name the settings reply does not set while the global configuration's `env` is
unread (or any reference before the settings reply), a reply value only a definition not yet read can
judge, a plugin's values before its manifest is read (a plugin root only Claude's init names among them,
however often the reader has looked for it), a settings file's spelling, and a store a settled settings
value names (Azure's federated token file, say, its path compared as the file system resolves it) until
it is read. What waits joins the same guard
once its input arrives ([Without Claude's report](#without-claudes-report) says what a release before then
reports). Before it, and
when its status read fails, the provider's own reading of the same loaders stands in, a best effort that
does not follow every loader ([Without Claude's report](#without-claudes-report)): each scope Claude
Code loads MCP servers from (`tests/mcpLoaders.test.ts` pins the list in every supported release), with
managed policy's servers also taken from the effective settings Claude reports. Every install of a
plugin `installed_plugins.json` records is read, whatever its project
([Accepted over-masking](#accepted-over-masking)). Where the reading cannot tell which of several
definitions of a name Claude loads, each is a candidate: its values are learned, and its client ID pairs. An agent's
frontmatter servers are untraced, and claude.ai connectors keep no client secret. The project scope is Claude's own
traversal. It reads the `.mcp.json` of the working directory's real path and of each directory above it,
up to but not including the filesystem root, root first, and of a server name loads the nearest
definition its schema accepts. It skips
an automount root (one `CLAUDE_CODE_AUTOMOUNT_ROOTS` lists, or on Linux a top-level autofs mount) and a
directory inside a connector-downloads folder (one holding a downloaded file or ignoring everything, which
no git repository holds) or inside Claude's cloud browser downloads root. Each file is learned before
Claude reports it. Every definition of a name is read in one pass, since a definition alone does not
always say whether Claude accepts it: each one's values are learned and each one's client ID pairs. A
sibling's or a child's `.mcp.json` is never read. The provider launches Claude and
knows what it resolves against, so it evaluates every `${VAR}` itself, as Claude Code does, against the
environment it passes, the global config's legacy `env` (`.claude.json`, which Claude applies beneath its
settings and whose entries are judged as settings `env` entries are) and the settings `env` Claude reports
applying, the layers 2.1.332's expansion registry takes a launch variable's value from: a set variable's value even when
empty, else the default, else the reference as written, and `""` for a name Claude blanks.
Settings `env` values override the launch environment and enter Claude's environment as written.
When Claude inserts a launch value, the provider judges its actual text at that position's credential
floor, even when it looks like a reference. Claude Code 2.1.328 and 2.1.332 expand static MCP headers
once while loading the server configuration and once more at connection time. Both values are judged.
For example, if a settings value inserts `${MY_API_TOKEN}`, that reference stays ordinary in the
configuration report. If the connection resolves it, the resulting token is protected. HTTP hook
headers and stdio server entries each have one expansion pass. Claude
blanks, toward every target, its own credentials, credential files and session variables, and the
telemetry names (`OTEL_*` among them) its environment holds; toward a remote URL or header also
third-party credentials, proxies and package-index settings and a few patterns. A value Claude blanks
reaches nothing, so it is never learned. The source records for 2.1.328 and 2.1.332 list expansion sites,
syntax and blanking rules. The provider retains those protections. On 2.1.351 the private tests
compare the arguments, environment, remote status and HTTP headers that the local receivers and
the installed CLI report. They do not enumerate expansion sites in the binary. Beyond MCP servers the provider evaluates HTTP hooks' headers (in every settings file,
and a plugin's `hooks/hooks.json` and manifest hooks), where Claude fills `$VAR` or `${VAR}` for
upper-case names the hook's `allowedEnvVars` lists (narrowed by `httpHookAllowedEnvVars`), a plugin's
LSP servers (`command`, `args`, `env`, `workspaceFolder`, `initializationOptions`, `settings`) and a
plugin's monitors' commands. Blanking that depends on how Claude was launched (its subprocess-scrub,
hosted or HIPAA modes) or on a value's content (a `*_BASE_URL` carrying a credential, toward a remote
target) is not mirrored: those values are learned, failing closed. A
value is judged by its variable's name: a documented credential at any length, a name holding a
credential term at 8 characters or more, and nothing else; `PWD`, `HOME`, `PATH` and the process's
other own variables, and names ending in `FILE`, `PATH`, `DIR`, `URI` or `HOME` (`SSH_KEY_PATH`), are
configuration where Claude Code's own metadata says nothing. An entry of a map (`env` or `headers`) is a secret when its key or its variable's name
holds a credential term (`GITHUB_TOKEN: "${GH}"`), ordinary when both are category or configuration
names (`HOME: "${HOME}"`), and otherwise fails closed at 8 characters for what the environment filled
in; a header keeps its header-name rule. A literal entry is judged by its key: under a name holding a
credential term (`PRIVATE-TOKEN: <value>`, `Authorization: <value>` with or without a scheme,
`GITHUB_TOKEN: <value>`) it is a secret at 8 characters or more, the token after a scheme counted
alone, in the application's `mcpServers` and in every file Claude Code loads; under any other name
(`X-Team: platform`, `LOG_LEVEL: info`) it contributes only a scheme token of 16 characters or more.
A literal that is only reference syntax Claude uses as written is no secret, whatever its name: an
unset `${GITHUB_TOKEN}` or `Bearer ${GITHUB_TOKEN}` (after any genuine scheme word, `Negotiate
${TICKET}` included) Claude leaves in place, and a settings `env` entry, which Claude never expands. A
value mixing other literal text with a reference keeps its whole-value protection under its entry's
rules. Headers also judge each default independently, including defaults inside mixed text. A genuine
scheme followed by references separated by whitespace still leaves the reference syntax visible. The
credential floor counts only literal text: a reference's spelling and the whitespace beside
it are none, so `${A} ${B}` and `Authorization: ${SCHEME} ${TOKEN}` learn nothing and `${SCHEME} abc`
holds three characters; a reference in an `Authorization` scheme's place is never learned itself, and
the literal after it is learned on its own. A non-empty default inside it, or one the file writes and Claude
substitutes (`${X:-default}`), is judged as the literal it is: a secret only under a credential-term
name, at 8 characters or more, so `${API_KEY:-none}` stays ordinary. Reference syntax is any form
Claude Code's expanders take (`${NAME}`, `${NAME:-default}`, the shell forms `${NAME-}`, `${NAME:=}` and
`${NAME:?}`, and the hook expander's bare `$NAME` for an upper-case name, `[A-Z_][A-Z0-9_]*`) and the
`${env.NAME}` other harnesses write, which Claude never expands, so `echo
${GITHUB_TOKEN:-}` stays visible; each expander's own grammar decides what Claude leaves as written: an HTTP
hook's header keeps `${API_KEY:-none}`, since that expander has no default form. These reference rules apply to configuration entries. Raw ambient credential variables
and named credential-store fields are learned whole at the eight-character floor, including values
such as `$UPPER_NAME`, `${A} ${B}` and `Bearer ${NAME}`. Every non-empty word inside a configuration reference is a literal of its own: a default, one
nested in another default, a `:+` alternate and a `:?` message. A remote server's URL holds a map too: each query
parameter is judged by its name, written literally or filled (`api_key` at 8 characters or more,
`region` ordinary). The provider protects its password and each such secret as written, as the
WHATWG parser serializes it, decoded (both readings of `+`) and inside the
`Authorization: Basic` token Claude sends for the userinfo (a username alone included, each escape
decoded to its byte as Claude's runtime decodes it). The provider also protects an expanded value in
the URL, request target, origin, URL without userinfo, Claude's own redaction, resource and
protected-resource metadata URL. The 2.1.328 and 2.1.332 source inventories establish those forms.
The 2.1.351 tests separately observe the request target, Basic authentication and Bearer selection
on local receivers. Same-shape twins (numbers
kept in range, a default port kept, several tried) only identify which units of each text the value
supplies; a unit is masked whole (an escape with the rest of its UTF-8 sequence, a punycode label, an IP
address, a port, judged after the parser's normalisation, so a fullwidth digit is a digit), as is one
the value overlaps that no twin can vary, and a text no twin keeps the structure of is masked as far as
the value can reach and reported untraced. A host is aligned character by character only when it is
plain ASCII; where it holds an escape, a non-ASCII character or one IDNA maps to a separator or to
nothing, the labels the value reaches are masked whole (the whole host where even labels cannot be
aligned) and the URL is untraced. An HTTP hook's URL is judged the same way, since Claude
requests it and prints it in a failed hook's output. Claude Code's own metadata outweighs every
name rule: a plugin option its manifest marks `sensitive`, which `${user_config.KEY}` puts into the
plugin's MCP config, is a secret at any length. A plugin option is the one value the provider cannot
know, so it is read off Claude's report where its position maps to one reading, and is otherwise
untraced (`claude_code_configuration_untraced`); Claude keeps a sensitive one in
the platform's secure store, which the provider never reads, so one put into a stdio server's `env`
(which Claude does not report) or an LSP server cannot be learned, nor can the options Claude hands a
plugin's command hooks (`CLAUDE_PLUGIN_OPTION_<KEY>`, sensitive ones included). A `headersHelper`'s
output, like an `apiKeyHelper`'s, is invisible to the provider. A skill's, agent's or command's
frontmatter that declares an HTTP hook or an agent's own MCP server is found where Claude finds it
(the managed, user and project `.claude` directories, each nested `.claude/skills` below the working
directory that Claude discovers as it works there, each plugin's own directories and the paths its
manifest names) but not parsed, because Claude parses it with Bun's YAML parser and the package has
none. An MCP bundle (`.mcpb`) a plugin names is read in place, its `manifest.json` filled as Claude's
`getMcpConfigForManifest` fills it; a bundle at a URL, or one the provider cannot read, is not. A
plugin's hooks module (its `hooks/register.ts`) may set Claude's environment with `$.env.set`, which
Claude's expander then reads, and nothing in a file says what it sets. The 2.1.328 and 2.1.332
source inspections found no assignments by built-in modules. The 2.1.351 HTTP hook observations
do not enumerate built-in assignments. Each of
these is untraced too. Readiness includes `claude_code_configuration_untraced` in
`diagnostics.data.outputProtection.reasonCodes` as described under [Untraced sources](#untraced-sources).
A plugin is found under Claude Code's plugin
directory by its manifest's name, by `installed_plugins.json`, and by the root Claude's init gives it (a
built-in plugin's is no directory and is never read); its manifest is its `plugin.json`, else its
marketplace entry (`strict: false`), whose hooks Claude adds either way. Every known marketplace's
entry of its name is a candidate manifest, each read on its own, since a plugin's root does not say which
marketplace Claude installed it from. What a candidate declares, such as which options are sensitive,
holds for its own servers only, and Claude's report decides which candidate a server is: one whose every
native field is what Claude reported (its transport, its OAuth metadata, and the text at each position).
Where several candidates match, each is read with its own declarations, and every value any of them
identifies is protected; declarations are never moved from one candidate to another. A reported server whose definition the provider cannot read is untraced,
and one whose definition disagrees with Claude's report is learned both ways and untraced. When
Claude reports nothing, every file it may read is used instead, managed settings from the folder
`CLAUDE_CODE_MANAGED_SETTINGS_PATH` names among them.

#### The stores Claude Code and its bundled libraries read

Claude Code finds credentials through cloud libraries, its own sign-in stores and the Anthropic
profile store. The private source records for 2.1.328 and 2.1.332 describe the stores, their
readers and the fields that can hold credentials or name credential files. The source sweep
classifies literal and statically resolvable variable and path names. Computed names can remain
unknown. On 2.1.351 the tests check the documented names, SDK declarations and raw executable
strings against independent dispositions. Three joined strings have ambiguous boundaries. The
provider protects each exact supplied spelling at the ambient threshold, as well as the individual
credential names. This does not establish whether Claude reads the joined spellings.

On Linux the private drift tests also trace startup, MCP and plugin loading and a failed
synthetic request under `strace`. The seven routes cover API key, federation, profile, Bedrock,
gRPC telemetry, AWS SSO and AWS web identity. The historical checks retain both trace records.
The 2.1.351 checks classify every observed path, including failed attempts. On the API-key
route a lookup of the absent credentials file is expected. The other six routes must open
each planted store file successfully. The trace matches split calls by thread and syscall
and requires a returned file descriptor. This does not establish which bytes the library
used. Local receivers separately check the selected Bedrock and Vertex identities.

The provider learns entries beyond the selected profile. These include every profile in AWS's shared `credentials` and `config` files (at
`AWS_SHARED_CREDENTIALS_FILE` and `AWS_CONFIG_FILE`, and under the home Claude is given), parsed by a
port of the bundled ini parser, with each profile's web identity token file, every SSO and console-login
cache entry and the token files the environment names (a file it cannot read, a token file that is a
directory among them, is untraced, and every other file, profile and entry is still learned); both of
Google's application-default files (the one `GOOGLE_APPLICATION_CREDENTIALS` names and gcloud's
well-known file), with the credential fields selected by the account type. Impersonation follows its
source credentials. An external-account AWS constructor rejects a credential source paired with a
programmatic supplier. A subject token file supplies the whole text or the selected JSON field.
The certificate supplier reads and parses the certificate before opening the private key file.
An executable supplier validates its command and timeout, then checks its opt-in before reading
the cached `output_file`. A supported, current, successful response supplies its selected JWT,
OIDC or SAML token. Malformed cache text is protected when the library would quote it whole.
URL suppliers use the literal URL and stored-header rules. OAuth sources include the exact
form-encoded refresh token and the `Basic` credential where the selected client uses Basic
authentication, with the client ID as the library interpolates it (an absent ID is `undefined`).
The subject token, from a text file, a JSON field or the executable cache, also keeps the form
spelling the STS exchange's `URLSearchParams` body sends. The reader follows the library's own checks:
a truthy `subject_token_field_name`, a `cloud_resource_manager_url` that `new URL` accepts, and a
`service_account_impersonation_url` of at most 256 characters that names a target. What the reader
also does with fields that are not strings, and with keys that are not PEM, is described under
[Outside the masking guarantee](#outside-the-masking-guarantee).

The provider also covers a Foundry certificate's private key, its federated token
file, every Anthropic profile's credentials file and identity token file
(`ANTHROPIC_CONFIG_DIR`, else `$XDG_CONFIG_HOME/anthropic`, else `~/.config/anthropic`, and
`ANTHROPIC_IDENTITY_TOKEN_FILE`), and every entry of the federation token cache
(`CLAUDE_CODE_FEDERATION_CACHE_DIR` and the store's `credentials/federation`), which a later session sends
without exchanging again; Claude's own session token files (a cloud session's under the `claude` account's
`.claude/remote`, `CLAUDE_CODE_REMOTE_DIRECTORY` in `src/node/ambientClaude.ts`, read whatever the session, the session ingress token, a background session's auth snapshot and
socket tokens), with the proof each session token makes for a self-hosted runner's model socket
(`x-claude-runner-model-proof`, a SHA-256 of the token the provider derives); the self-hosted runner's
environment keys Claude's runner setup saves in the home folder (`~/claude-runner-<last six>.key`, at mode
0600, and `~/claude-runner-setup.key`; one the provider cannot read is untraced); Claude's own sign-in stores, each learned by its credential fields as Claude's own writers
define them and never by its configuration: the secure storage's `.credentials.json` (in
`CLAUDE_SECURESTORAGE_CONFIG_DIR`, a blank one meaning `~/.claude`, else `CLAUDE_CONFIG_DIR`, else
`~/.claude`), whose every sign-in's access and refresh token, every client secret, MCP XAA identity
token, enterprise gateway JWT and IdP refresh token, 2.1.332's organization sign-in (`hybridOauth`), its
gateway's sign-in and its identity provider's grant (`bearer` and refresh token), the trusted-device token, the MCP discovery cache's
key, every plugin secret and every stored device key are replaced while MCP server names and URLs, client
ids, issuers, scopes, subscription types and rate-limit tiers stay ordinary text, so `npx supabase db push`
survives a `supabase` MCP sign-in; the device-key file `~/.claude/.device-keys.json` (each private key as
stored and as PKCS#8 and SEC1 PEM, never the account ids or rows beside it); and, when the host manages Claude's
provider (`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`), the file `CLAUDE_CODE_HOST_CREDS_FILE` names, whose
`env` is learned as the launch environment is. `tests/ambientWriters.test.ts` reads Claude's writers of
these stores (every callback any module hands the secure storage's `mutate`, and the pinned values,
writes and schemas they store) and fails on a key `src/node/ambientClaudeLogin.ts` does not classify. A
field the classification lacks, at any depth the reader walks (a sign-in's record, an MCP entry, its
`discoveryState`), or a configuration field holding more than a value or a list of values (a gateway
pin's entry an object), is learned at the 8-character floor, every string in it, until it is classified
(fail closed), and its store is untraced. This walk covers Claude's own three stores; the cloud libraries'
stores below are read by the fields each library reads as credentials. The legacy `slackTag` section an earlier release wrote, which Claude
still reads, is learned too (its `session` and `lastBinding`). On macOS Claude reads its keychain items
(`Claude Code-credentials`, `Claude Code-device-keys`) before those files. The provider never reads the
keychain, so a credential only the keychain holds is not learned; instead the keychain is untraced, with
readiness `incomplete`, whenever the session may use what it holds: Claude's sign-in on the first-party
route with no `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` or `apiKeyHelper`
standing in for it (the default `harness-login` route), a claude.ai connector or an SSE or HTTP MCP
server Claude gives its OAuth provider (one without an `Authorization` header of the member's), or a
plugin declaring a sensitive option (its `pluginSecrets`). Bare mode never reads it. From 2.1.332,
settings that turn on Claude's organization sign-in (`enforceAnthropicSignIn`) let the organization name a
helper whose minted token Claude sends on the route in place of its own credential; the provider sees
neither the organization's settings nor the token, so that is untraced too. A credential helper or that
sign-in is found in every settings file Claude may read and in the settings Claude reports it merged,
which also hold a policy from the macOS profile or the Windows registry. A running IDE Claude may
connect to (an IDE's lock file in Claude's `ide` folder, outside bare mode, unless
`CLAUDE_CODE_AUTO_CONNECT_IDE` is off) is a process the provider never started, whose environment it
cannot know, so protection is `partial` while one is there. The mTLS client key `CLAUDE_CODE_CLIENT_KEY` names, as Claude reads it (a regular
file of at most 1 MiB whose last PEM block is complete); and the client key each OpenTelemetry exporter
reads (`OTEL_EXPORTER_OTLP_CLIENT_KEY` and each signal's, the path as given and trimmed). A PEM-bearing
store (those key files, a Google service account's `private_key` and a certificate config's `key_path`,
an Azure certificate file) yields each private-key block in it, each block's PKCS#8 form and its
PKCS#1 or SEC1 form, as `openssl rsa` or `openssl ec` prints the file, and for an encrypted key with its
passphrase (which Bun's TLS layer decrypts), the same forms once the background unlocker opens it; a certificate, a public key and PKCS#12 bag
attributes beside a key are public and never learned, so a printed key file shows them with only its key
replaced (`tests/pemStores.test.ts`). A store holding a single private key with only surrounding
whitespace retains the exact file, including its final line terminator. A key file holding no PEM block
is learned whole. Every value from a JSON file is also
learned as the file writes it (escapes such as `\/` or `\u002d`) and as JSON escapes it, the forms a tool
printing the file shows. A store, settings file, plugin, agent or skill reached through a symbolic link
is read through it, as Claude follows it. A credential variable only a bundled library,
or Claude's own undocumented environments, reads (`AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`,
`CLAUDE_CODE_SESSION_ACCESS_TOKEN`, `CLAUDE_CODE_SESSION_IDENTITY_TOKEN`, msal-node's `IDENTITY_HEADER` and `MSI_SECRET` and the rest) is
learned the same way. As a precaution, the provider also masks supplied values of
`AWS_SECURITY_TOKEN`, `S3_SECRET_ACCESS_KEY` and `CLAUDE_CODE_MARKETPLACE_LOGIN_PASSWORD`
at the same eight-character floor. The marketplace password name appears in Claude Code 2.1.345.
These rules protect literal and JSON-escaped values. They do not establish that a particular
release uses those values for authentication or sends a derived encoding. The 30 URL variables whose userinfo or query Claude or a bundled library sends
(`CLAUDE_CODE_URL_VARIABLES`, the sweep's endpoint class: base URLs, proxies, credential endpoints) have
their password and credential query learned by the literal URL rule, a documented one's password at any
length. A URL Claude reads but sends neither from is classified by hand and not judged: `APP_URL`, which
it only tests for a hosting platform's domain, the AWS SDK's `AWS_ENDPOINT_URL`, whose request builder
drops both, an OpenTelemetry endpoint, whose HTTP exporter sends only its path and gRPC exporter only its
host, and one Claude rejects or only compares. The provider does not treat unrelated variables
such as `DATABASE_URL` or `REDIS_URL` as Claude Code URL inputs. The literal rule's 8-character floor applies, so LocalStack's
`test` keys stay ordinary text; Claude's own documented credential variables keep any length. Key ids,
regions and emails stay ordinary. The `.npmrc` and `bunfig.toml` probes in `tests/npmrcProbe.test.ts`
observed no readers through startup, an MCP server's start and a turn. Protection can be incomplete
when a source changes unseen or cannot be read. On the route that uses it, what Claude gets
from a program or a service is untraced, with readiness `incomplete` (a credential process, an SSO
sign-in, STS for a role or a web identity, a metadata endpoint, Google's and Entra ID's token services,
the token a federation exchange mints until Claude caches it, a `user_oauth` profile's token Claude
refreshes mid-session, read again only before the next turn, and likewise a host's credentials file Claude
reads again when the host refreshes), as are Claude's keychain on macOS where the session may use it (above), a store field Claude's writers never produce, a credential descriptor Claude inherits and Claude's own
`awsAuthRefresh`, `awsCredentialExport`, `gcpAuthRefresh`, `apiKeyHelper`, `otelHeadersHelper`,
`proxyAuthHelper` and `customHeadersHelper`.

#### Derived spellings

Every learned value is also protected in the forms a tool prints it or Claude Code or a bundled library
sends it, each built as the sender's own code builds it: as JSON escapes it and as a JSON file writes
it; trimmed and with one final line ending removed; a URL's written, serialized, percent-encoded and
decoded spellings; a key's PEM re-encodings; and these request spellings:

- A URL's userinfo as the `Authorization: Basic` token Claude sends for it.
- Google's form-encoded refresh tokens, client secrets and subject tokens, and an external account's
  `Basic` credential with its client ID.
- Claude Code's MCP OAuth token requests, whose client authentication its bundled MCP SDK picks from
  the server's metadata: an MCP client's secret as `Authorization: Basic` with `btoa` of
  `client_id:client_secret`, and as a `client_secret` form field; a stored refresh token as a
  `refresh_token` form field. A registered client's secret is paired with its own `clientId` in its
  `mcpOAuth` entry (Claude serves that entry only when the ID is not empty). An `mcpOAuthClientConfig`
  secret is paired with every configured `oauth.clientId` of the server name its key gives (the key's
  text before its final `|`, when 16 hex digits follow, in either case), from every loader and every
  candidate definition, whether or not Claude reports them. Which of those definitions Claude sends it
  with is not the provider's to know. A key that gives no server name pairs with every configured client
  ID. Only an SSE or HTTP definition (`http` or `streamable-http`) configures a client, as in Claude's
  schema: a stdio server's leftover `oauth` member configures none. `btoa` takes each character as one
  byte and refuses one above U+00FF; Claude then sends no `Basic`, and none is learned.
- Cross-app access: the configured client's secret as `Basic` over `encodeURIComponent` of the client ID
  and of the secret, as Claude builds it for the MCP authorization server; the identity provider's
  secret (`mcpXaaIdpConfig`, under the issuer key Claude derives from the settings' `xaaIdp.issuer`) as
  the MCP SDK's `Basic` with the settings' `xaaIdp.clientId` (an empty one included, which the settings
  schema allows and the identity provider's login sends as it is), and as a form field; the cached ID
  token as a `subject_token` form field.
- The enterprise gateway's `idpRefreshToken`, as the `refresh_token` and `token` form fields its refresh
  and its revocation send, and, from 2.1.332, the hybrid gateway grant's `refreshToken` and its gateway
  sign-in's `idpRefreshToken` (`hybridGatewayAuth`), each as a `refresh_token` form field.
- msal-node's token-request bodies, which write every value with `encodeURIComponent`:
  `AZURE_CLIENT_SECRET` and `AZURE_PASSWORD` from the environment Claude runs with (its launch
  environment and the settings `env` it applies), each in that spelling.

The bundled Anthropic SDK's credential requests and Claude's own sign-in refresh post JSON, whose
spellings are the JSON ones above.

#### When the provider reads

The provider reads before the native step a credential could reach, as it waits for Claude's own
handshake: the files Claude Code will read before it starts Claude (a session, the version probe, a
`claude auth` command, a native read), Claude's report once Claude has answered its handshake, and
the report again before each turn's prompt is written. A reload Claude reports (an init, changed
commands, an installed plugin) reads it again, and nothing waits for that. A value available only
in a plugin directory first reported at init can appear in output before that read finishes. Declare
known values in `extraSecretValues` before opening the session to cover that interval. Each opening and each turn
start makes its own reads, never shared with another caller, under one budget of
`limits.credentialReadMs` (default 3,000) of waiting on those reads (Claude Code's own start and
handshake between them never draw on it); a read that does not finish
within it, or cannot read or parse a file it needs, lets the step go on with what is known and one
content-free `claude_code_credentials_unsettled` diagnostic, also a `runtime.warning` at the start of
the turn it reaches, before any output held from between turns. A configuration file is opened without
blocking and read only when it is a regular file, so a FIFO or a device never holds a read or a thread
(a hung mount's wait still ends with the budget). Nothing published waits, and no control does: an
interrupt, a permission answer and Claude's own withdrawal of a prompt go through at once, and a turn
canceled while its prompt waits ends with nothing sent to Claude. An abort, a close or the instance's
dispose ends a wait at once and clears its timer, and nothing native (Claude, a probe, a prompt)
starts after it: the teardown, dispose and abort state is checked in one place immediately before any
input is written to Claude's stdin. An interrupt caller can receive `accepted` when its grace expires.
Claude's answer or its observed exit settles the sent interrupt. A steer during a wait is answered at once, and a
steer aborted before it is written is never written. A value learned later reaches every
open stream from its next resolution, matched over every byte. Before any session the instance knows only
the credentials the provider supplies. It still cannot see the output of an `apiKeyHelper` or a `headersHelper`, or raw
stderr when `stderr: 'inherit'` hands Claude Code's stream to the application.

Every Claude Code process that loads MCP servers (a session, and a native read such as the catalog's;
Claude's short commands load none) holds the stderr the application's `stderr` callback receives, from
spawn until the provider's wait for Claude's report ends: the report read, its read failed, its budget
spent, or the process ended. The held bytes then leave through the guard, with everything the report
taught, in arrival order and unaltered but for the guard's replacements. A process holds less than 1 MiB:
when what it holds reaches 1 MiB, output protection is recorded incomplete first, and then everything it
held leaves at once through the guard with what is known then ([Without Claude's report](#without-claudes-report)).
`stderr: 'inherit'` is not held.

### Documented limitations

#### Outside the masking guarantee

Claude Code's own stores (`.credentials.json`, `.claude.json`, the `env` of its settings files) and the
AWS SSO and login caches it reads are covered as their writers produce them: Claude Code's login, the
AWS tools, and settings written as the documentation shows, with every value a string. A credential
written by hand in another format (a number, boolean, array or object, which Claude Code converts to
text before sending) or a key written twice in one file is outside the masking guarantee: some such
values are masked and others are not. Write credentials in these files as strings.

In particular, these formats are outside the guarantee:

- A settings file's `env` value, or the global config's legacy `env` value, that is a number, boolean,
  array or object. Claude Code converts it with `String()` before applying it; the provider learns the
  converted text only where Claude's report of the `env` it applied holds it.
- An AWS SSO cache `accessToken`, `clientSecret` or `refreshToken`, or a login cache `refreshToken`,
  that is not a string (the AWS tools write each as a string).
- A `.claude.json` `primaryApiKey`, or a `.credentials.json` token field, that is not a string (Claude
  Code's `/login` writes each as a string).
- An inline `mcpServers` entry whose `url` is a `URL` object rather than the string the SDK declares:
  the SDK sends its `href`, and the provider reads only strings. The option is not validated for this.
- A Google service account `private_key` that is an object, a JWK or DER rather than PEM, a numeric PEM
  `passphrase`, and an encrypted DER key. Bun's native signer cannot be read, so the provider reads an
  object as Node's key input does; DER and JWK keys are protected as written, without PEM
  re-encodings, and an encrypted DER key is not opened.
- A value that is not a string in the other stores (Anthropic profile credentials, hook and LSP entries,
  the device key, the auth snapshot and socket files), which is not checked against what their
  consumers send.

Handling the provider built for some of these formats stays as it is and is not extended. The Google
reader protects a field that is not a string as the text JavaScript converts it to where the library
sends it (`URLSearchParams`, the `Basic` template, `Headers`, `URL`), with its form, `Basic` and JSON
spellings and its literal in the file (an integer beyond 2^53, an exponent, a one-element array's
element); an object `private_key`'s `key`, `passphrase` and JWK private members; URL-source headers
written as `[name, value]` pairs; and a repeated header name as the `a, b` text `Headers` joins. A value
its library rejects before sending teaches nothing.

#### Display-policy rewrites and credentials learned later

The provider learns some credentials only after the instance starts: values Claude Code reads from its
own configuration, such as a documented sign-in variable in the `env` of its settings files (learned at
any length), and keys it opens in the background. A text field your `displayPolicy` changes is
published as the policy returned it, with the credentials known when the policy ran replaced, and is
not masked again. When such a credential is learned after your policy rewrote a field, and before the
output holding that field reaches your application, that field shows the credential:

- **Turn events.** An event waits in the turn's output until your application reads it, so every text
  field your policy changed (an item's title or command summary, a warning's message) can carry a
  credential learned in the meantime. In the same event, a field your policy returned unchanged is
  masked as it leaves, and so is every field when there is no policy or the policy returns its input.
- **Other results built from rewritten text** (readiness, environment, quota, sign-in) follow the same
  rule, for a credential learned between building the result and returning it.
- **Catalog option labels and descriptions never show it.** An option label such a credential
  reaches, or leaves blank, gives way to its field's fixed label (`Claude model`, `Effort level` or
  `Permission mode`, and `Claude Code default` for the default option); such a description is left
  out, and so is a model's effort menu holding it. An option id is Claude's own value, verbatim, and
  can contain the same text: with a credential `xhigh`, the effort field's `xhigh` option keeps that id.

Values the provider hands Claude Code at launch, including `apiKey` and `extraSecretValues`, are known
before any text is formatted, so they are masked inside a rewrite too. Text already delivered before a
credential is learned shows it under any configuration, and so does text your policy already received.

Declare every credential your application knows in `extraSecretValues`. Return native text (commands,
URLs, tool input, messages) unchanged from your policy where you can, and treat text you rewrite as you
would text delivered before a credential is known: it can hold a credential Claude Code reads later.

#### A credential spelled like a catalog field's label

A credential whose whole value is the `Model` or `Effort` field's label, such as a sign-in variable set to
`Model`, leaves that label empty, so a listing built or rebuilt while the provider knows it fails with
`AgentProtocolValidationError` rather than show it.

#### Accepted over-masking

Over-masking learned from a document Claude Code rejects or never opens is an accepted cost:

- An external account's client secret and its `Basic` form are learned once its client is constructed,
  even when its subject-token source stops before the token exchange that sends them (execution not
  opted in, a missing subject file, no AWS region).
- Object-form Google URL-source headers do not replicate `Headers`' rejections, so an object `Headers`
  would reject still teaches its values and its URL.
- Blanking that depends on how Claude was launched (its subprocess-scrub, hosted or HIPAA modes) or on a
  value's content (a `*_BASE_URL` carrying a credential, toward a remote target) is not mirrored: those
  values are learned.
- A project directory is read wherever Claude Code's releases disagree about skipping it, or wherever a
  check fails, and its `.mcp.json` values are learned. That covers a connector-downloads folder a git
  repository holds (2.1.328 skips it; 2.1.332 reads it unless a feature flag is off), a directory inside
  2.1.332's desktop browser downloads root, and a downloads folder the provider cannot list.
- Every install of a plugin that `installed_plugins.json` records is read, whatever project it was installed
  for, so its definitions' values are learned even where Claude does not load that install. What they hold
  are credentials in Claude's own format, so no ordinary text is masked, and their client IDs pair by
  server name as every configured client's do.
- Every stored secret's form spelling is learned, including one Claude would not send: an entry whose
  key no longer matches any server's configuration, an identity provider's secret under another issuer,
  and a client secret whatever its client ID. A form spelling is the secret's own encoding, so it masks
  only text spelling the secret.
- A learned `Basic` is different: it encodes the public client ID before the secret. At the end of a
  published field, the fragment rule can mask a fragment made only of a long client ID's Base64, once
  that fragment is at least half the `Basic`. This covers every learned `Basic`: a pair Claude sends, and
  a same-name pair Claude would not send. Every configured client ID of a server's name, every
  candidate definition's (each project file's, each marketplace entry's, each install's), is paired with
  every secret stored for that name: a secret saved for another definition of the name (another project,
  an endpoint since changed, a definition without a client ID), and with an unparseable key, every name's.
  It also covers cross-app access's `Basic`, which is learned for every pair, servers that do not use
  cross-app access included. Leaving a `Basic` visible would be the worse failure.

#### Untraced sources

The provider cannot mask values it cannot see. Once it detects an untraced source, readiness
reports `diagnostics.data.outputProtection.status` as `incomplete` and includes
`claude_code_configuration_untraced` in `reasonCodes`. The first reason stays in `reasonCode`.
This code produces one diagnostic per instance and one `runtime.warning` per session on the
first turn that sees it. The diagnostic has an empty `harnessLogs` list because the warning
can arrive before the provider learns which values to mask in paths. Declare known values in
`extraSecretValues` before opening a session.

- The output of Claude's credential helpers (`apiKeyHelper`, `awsAuthRefresh`, `awsCredentialExport`,
  `gcpAuthRefresh`, `otelHeadersHelper`, `proxyAuthHelper`) and of an MCP server's `headersHelper`.
  Claude Code alone runs these commands.
- From 2.1.341, [`customHeadersHelper`](https://code.claude.com/docs/en/settings-reference#customheadershelper)
  can generate rotating HTTP headers for model requests and, under managed policy, gateway requests.
  The provider reports incomplete protection for a user or managed command, including an effective
  command whose source Claude leaves unclear. Project and local settings alone do not trigger it.
  The provider uses Claude's reported sources when available, including an explicitly empty list.
  If the list is missing or the read times out before the report arrives, it uses the available
  file observations. A later reply can add a warning but cannot retract one.
  A host-managed provider ignores the helper. AgenAI skips the header-only drop-in scan for
  these launches and still reads the ordinary credential sources. It checks
  [`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`](https://code.claude.com/docs/en/env-vars) in the launch
  environment. A settings file can echo the flag without establishing host control. The provider
  suppresses the user command warning only when Claude reports `ANTHROPIC_CUSTOM_HEADERS` in a
  loaded managed source. A candidate policy file or matching effective headers alone cannot
  establish that Claude applied the policy. A managed command can still run. When paired with
  `forceLoginGatewayUrl`, it can take precedence over remote policy. For these two fields the provider
  applies `managed-settings.json` first, then non-hidden `managed-settings.d/*.json` files in filename
  order. A later file can replace either field. The provider retains only those two fields and
  directory membership for policy decisions. Changes to these drop-ins do not add credential
  replay versions. The provider learns credentials from other stores while these drop-ins load.
  Once Claude's source list rules out a machine gateway override, the provider stops waiting
  for drop-ins and ignores their read errors. Ordinary credential reads still count against the
  deadline. A missing source list, remote policy or a populated managed source of unknown origin
  keeps the drop-in check in effect.
  If the wait expires, it checks the available policy in the same order, using previous observations
  only for pending files. When two scans list the same filename, their arrival order alone
  cannot invalidate an earlier result. A confirmed removal prevents an old result from
  applying to a replacement, even when the listing showing the removal arrives last. Each source's latest
  observation wins, even if an earlier pass finishes later. The provider never invokes the command
  or inspects its output. The diagnostic and turn warning omit the command and header contents. A known literal in
  `extraSecretValues` covers that value only. Future rotations remain unknown.
- Claude's macOS keychain items (`Claude Code-credentials`, `Claude Code-device-keys`), which the
  provider never reads, wherever the session may use what they hold.
- From 2.1.332, the token an organization sign-in's helper mints (`enforceAnthropicSignIn`).
- A plugin option Claude's report cannot place in one reading, a sensitive one in a stdio server's `env`
  or an LSP server, and the options Claude hands a plugin's command hooks; a plugin's hooks module;
  frontmatter that declares an HTTP hook or an agent's own MCP server; an MCP bundle at a URL or one the
  provider cannot read; a reported server whose definition cannot be read or disagrees with the report.
- On the route that uses it, a credential Claude gets from a program or a service (a credential process,
  an SSO sign-in, STS, a metadata endpoint, Google's and Entra ID's token services, a federation
  exchange's token until Claude caches it, a `user_oauth` profile's refreshed token), a host's
  credentials file while the host may refresh it, a store field Claude's writers never produce, a store
  the provider cannot read or parse, and a running IDE's MCP connection.
- Raw stderr when `stderr: 'inherit'` hands Claude Code's stream to the application.

#### Files that change while Claude starts

When a plugin manifest and its separate MCP definition both change during startup, masking can miss an option from an intermediate combination of those files.

Moving between the legacy and current global configuration files while Claude starts can leave masking based on a different file from the one Claude opened.

#### The system clock

If the system clock moves backwards across a cached Google response's expiry, its credential may stay unmasked until the next configuration read.

#### Without Claude's report

Claude's `mcpServerStatus()` report names every MCP server Claude loaded. A process goes on without it
when the SDK offers no such call or the call fails, when the reply is still pending as its held stderr is
released (the wait for the report ending, or the bound reached, even if the reply comes afterwards), or
when a child it spawned ends before answering, whether or not it wrote anything; a start that fails before
any child exists leaves nothing unprotected and records nothing. The provider's own reading of
the files Claude may load then stands in for it, and readiness reports
`outputProtection: { status: 'incomplete', reasonCode: <the first reason>, reasonCodes: [...] }` with
`claude_code_mcp_status_unreported` among `reasonCodes`. Each such process has its own content-free
diagnostic, whose `outcome` says why (`failed`, `absent`, `pending` or `exited`), and the session's next
turn carries a content-free `runtime.warning` with the same code. That reading does not follow every loader;
these servers are covered once Claude reports, and not without its report:

- a local-scope server Claude keys by the repository root (or a linked worktree's main repository) when
  the session opens below that root;
- managed policy's `managed-settings.d` drop-ins, and on Windows the Program Files managed directory;
- plugins from `CLAUDE_CODE_PLUGIN_DIRS`, from a configured plugin cache or seed directory, from a plugin
  archive, and from a local marketplace that supplies a plugin in place before Claude records it;
- the servers of a POSIX directory whose name holds a backslash, which the connector-downloads check can
  mistake for another folder.

A value whose decision depends on an input not yet arrived waits for it: before any read of the files, a
non-empty status-reply value holding `$` or under a header name that holds no credential term, which only
the server's definition tells apart from a reference Claude left as written or ordinary text (an empty
header waits for nothing), and a plugin's values; the spelling a settings file wrote a value of the
settings reply in (an escape, say), until the settings files are read; an expansion of a name the settings
reply does not set while the global configuration is unread, and, before the settings reply, every
expansion; and a store a settled settings value names until it is read. A session's files are read before
Claude starts, so its replies are joined against them as they arrive. If held stderr is released, at
the deadline or the bound, while a value still waits, readiness and the session's next turn report
`claude_code_mcp_values_pending`, with one diagnostic for the process, and stderr written before its
input arrives may show it. The value is learned as soon as its input arrives. Likewise, if the status reply named a server whose configuration it leaves
out or projects (a stdio server's `env` among them) and no definition has been read when the hold is
released, readiness reports `claude_code_mcp_fields_unreported`; after the read, a definition that does
not supply a field Claude projects (a header it names, its URL) is reported the same way.

Held stderr that reaches its bound leaves before Claude's report with what is known then; readiness
reports `claude_code_stderr_hold_exceeded` the same way, as it does `claude_code_mcp_fields_unreported`
for a field the report leaves out that no source supplies (above). `reasonCode` is the first reason that
happened, `reasonCodes` lists every one in order, and each has its own diagnostic and warning.

### New harness releases

The provider discovers the installed Claude Code at runtime. Recorded versions identify the
evidence behind the advisories. They never restrict launch, updates or credential protection.
A release review covers the following steps in the private repository.

1. Refresh the documentation mirror (`docs/integrations/agents/claude-code/`, from the repository root with
   `pnpm docs:agents:upstream:sync --provider=claude-code`) and compare the credential variables and fields
   that `env-vars.md`, `settings.md`, `mcp.md` and `authentication.md` document with
   `src/node/credentialSources.ts`.
2. Identify the exact SDK, CLI and platform. In `tests/support/release-methods.json` record
   the reviewed digests and evidence method. For source-readable releases such as 2.1.328
   and 2.1.332, compare readers, writers, loaders, helpers, expansion sites and encoders with
   their original source records. For a packaged release such as 2.1.351, compare the two
   configuration and surface records with fresh observations. Review the cases in
   `tests/support/releases/<version>/behavior.json` independently, then repeat them on a
   clean installation. Require the exact configuration selection, paths, settings, receiving
   server data, warnings and published text each case names. Keep historical protections and
   their attribution. A file open alone cannot establish which value was used. These checks
   cannot enumerate hidden writers, built-in assignments or computed names.
3. Review each token encoder and its partners. Distinguish actual local requests, prior source
   evidence and standard encodings covered as a precaution. Use distinct synthetic records and
   reject wrong partners and changed byte spellings. Cover MCP client authentication and refresh,
   cross-app Basic and token exchange, enterprise gateway refresh and revocation, hybrid grant and
   identity-provider refresh, the associated gateway form, Google refresh, client-secret and
   subject-token forms, external-account Basic, Azure MSAL serialization and URL userinfo Basic.
4. Check the following for drift.
   - whether Claude starts overriding the MCP SDK's client authentication or passing a client's
     `token_endpoint_auth_method`;
   - configuration scopes, plugin names, parent traversal, collisions and managed projection.
     Keep the original parser checks for readable binaries. Exercise the selected servers on
     the target. Compare all three verified executables in the private range run with
     `AGEN_AI_CLAUDE_CODE_RELEASE_BINARIES`. A new scope needs a reader in
     `claudeCodeConfiguredServers`. Verify the store key's
     shape (a name, `|`, 16 hex digits), whose name the
     pairing reads; the project scope's traversal of ancestor `.mcp.json` files (its start directory,
     order and skips, `src/node/projectMcpFiles.ts`); managed policy's servers, read as written; and where
     `installed_plugins.json` records a plugin's installs, every one of which the provider reads;
   - the MCP status reply's serializer: which transports it gives a configuration, and how it projects a
     managed server (the `(value set by your organization)` text and the URL shortening,
     `src/node/configurationReport.ts`), and Claude's Git marker walk, which the connector-downloads check
     uses (`src/node/projectMcpFiles.ts`);
   - the identity provider's issuer key;
   - any new gateway sign-in record with a refresh token.
5. Add every new credential field to the independent test contract. Verify publication with
   the credential, ordinary text on the same route and ordinary text without it. Exercise the
   default and exhaustive suites and the private baseline, target and range checks. Keep the
   scope of each observation explicit. Stop on missing evidence, a changed protection or an
   unexplained new candidate. A passing startup or recording replay cannot supply that evidence.
6. When the release becomes the recorded release, set `CLAUDE_CODE_RECORDED_RELEASE` or
   `CLAUDE_AGENT_SDK_RECORDED_RELEASE` in `src/recordedReleases.ts`; the readiness advisories and
   `CLAUDE_CODE_PROVIDER_DESCRIPTION` both read them. Regenerate the capability matrix, whose "Recorded against"
   row comes from the description. The generator reads the built packages: in the monorepo,
   `pnpm agent-sdk:docs:capabilities` builds them first; in the public repository, run `pnpm build`, then
   `pnpm docs:capabilities`, then `pnpm check:capabilities`. Then update the copies written by hand: the version
   table under Run a session in this README, the Claude Code harness guide (`docs/harnesses/claude-code.md`)
   and this package's entry in the public `CHANGELOG.md`.

## Host ownership contract

The provider implements the [host's provider contract](../agent-host/README.md#what-the-host-relies-on).
Claude Code runs in its own process group. The provider passes the SDK's `spawnClaudeCodeProcess`
only to own that process: the command, arguments, working directory and environment the SDK hands
over reach Claude Code byte for byte (only `undefined` environment values are dropped, as Node's own
spawn does), through the process's own stdin and stdout pipes, with its stderr bytes forwarded
unchanged. The SDK's abort signal sends SIGTERM and `kill()` answers as Node's `ChildProcess.kill`
does. No sandbox, wrapper or substitute executable is involved: the executable is the one resolved
above. The startup call, the query and that process group are owned from the moment each is
created. Failed or aborted openings close them and end the group before returning.
The short-lived queries for the catalog, environment and quota are closed on every exit, within a
deadline, and disposing the instance joins any read still running.

A completed close has ended Claude Code and everything it started. Close joins the entered turn's
native interruption (the same dispatch an interrupt uses), publishes every frame Claude Code had
already written, in order (the SDK's decoded queue included), ends the turn as canceled if Claude has
not settled it within the grace period, answers open prompts with Claude's native cancel, closes the
query (Claude Code's own graceful exit when stdin closes) and then ends the process group. Nothing
in it waits on a reply Claude may withhold, such as a steering withdrawal or a plan-mode restore.
Interruption is dispatched once per turn; a repeated interrupt joins it, and its receipt is
`completed` only once Claude's result has ended the turn (`accepted` otherwise). Authentication
state, configuration and readiness reads run independently of login progress. An aborted read
releases its caller while disposal owns any probe or status process still shutting down.
A login iterable
registers its attempt immediately and starts polling when first read. Its ID stays registered for the
instance's life, and once the attempt ends only the outcome a later cancel returns is kept: a start
reusing the ID is refused (`claude_code_login_attempt_reused`). Cancel stops admission of
status commands. A cancel caller still waiting once the attempt has ended, before the cancel or
because of it, receives its outcome (`canceled`, also for one that expired; `completed` for a login
Claude Code had already confirmed; or `failed`); one whose own signal ends its wait first gets `accepted`. A reader still holding
the iterable receives the single terminal outcome either way. A known completion survives a later cancel. A cancel caller
can leave independently of cleanup. A terminal outcome no reader received (one returned, thrown or aborted before it, or that held
the iterable and returned it unread) is reported once, even when a waiting cancel caller received it: the cancel's result is the
cancel's own receipt. An aborted, returned or thrown reader leaves promptly, and the instance owns the status
process until its group ends. Failure to confirm an empty `claude auth` process group within the
2-second grace reports `claude_code_auth_process_group_unconfirmed`.

The turn iterator publishes Claude's output live and in Claude's order, and nothing is dropped.
Ingress and publication are separate. Ingress reads every frame as soon as the SDK decodes it,
whatever the application reads, into a queue bounded by frame count: past 1,000,000 unread frames the
session fails visibly (`claude_code_ingress_ceiling`). A router takes frames from that queue in order
and pauses while the turn holds `limits.outputCapacity` unread outputs (default 20,000), or, between
turns, `limits.idleCapacity` held frames (default 512). So the frame a prompt's subject needs, and
every frame a close must publish, is always read; only publication waits for the application. A
turn past 1,000,000 unread outputs, or 1 GiB of them measured as their serialized size, fails
visibly. A live bound of the collaboration graph or Claude's plan fails the turn with its own code
(`claude_code_collaboration_capacity_exceeded`, `claude_code_plan_capacity_exceeded`); finished
subagents, background commands and settled plan steps never count against it.
An interrupt Claude Code fails to take stays owed: it is sent again, ever less often, until Claude
reports the turn ended, takes one, or its output ends (its process is gone), past close's deadline too.
Session writes share a receipt in the instance ledger. This covers prompt and steering input,
`/compact`, settings, interrupts, subagent stops and queued-input withdrawals. Claude can answer
directly, report a setting that shows the change, or emit events identifying the work it ran.
A read-back missing the effect leaves the receipt pending. The receiver's verified exit after its
output drains settles an outstanding receipt as unanswered. A refused stop releases the caller's
pending entry. Close or disposal retries a refused stop or withdrawal.

Joined application callers each have their own wait. An interrupt caller gets `accepted` if its
signal, its grace, or a local close ends the wait before Claude confirms the turn ended. Once every
application caller leaves a sent operation, `claude_code_abandoned_call_settled` reports the native
outcome once. A caller that receives the definitive result suppresses that diagnostic. A caller still
waiting when Claude answers has not received the answer until its own wait returns it (an interrupt's
caller waits for the turn's end, a mode selection's for Claude's report of the mode, `/compact`'s for
the compaction, a plan turn's setter's reader for the turn's start), so one that leaves before then is
owed that report as well. A turn reader has observed its own prompt's settlement while it waited. A close or `dispose` caller
told `owed` at its deadline has observed what settled by then; close-owned work that settles afterwards (close's interrupt, a
prompt or `/compact` handed to close) is reported once. A prompt handed to close's callers is observed only with close's result.
Close's own writes (its interrupt, or one in flight it took; its restores; the stops and withdrawals it retries) owe callers who
left before they settled one report of close's outcome, not one per write. It follows once Claude Code has ended: on a restore that
failed (with its restore code), otherwise on another write Claude refused or never answered, otherwise on the last to settle. A
write handed to close keeps its own report.
Whether a departed caller's write is close's or disposal's is decided as that caller leaves. An interrupt close joined, or a sign-out or
an opening's mode selection disposal stopped, while its caller still waited is theirs: close's or disposal's callers receive or abandon
it. One whose caller had already left on its own keeps its one report, whatever close, disposal or the registry's own close after a
returned reader follows, and nothing is reported twice. Close and disposal join as they begin; the registry calls the provider's
`dispose` a microtask after its own, so a caller that leaves within that microtask has left before disposal. Close's callers, a
second close's and disposal's, joined to one write, are one group of owners: while any of them still waits it receives the
settlement, and one report follows only once all have left, a deadline return counting as leaving. Internal
cleanup observes the write without adding a waiter. A new call can join only a live operation.
Close reserves a quarter of its grace for teardown even when joining an interrupt. It can return
`owed` while the session drains output and reaps the process.

Claude's frames settle prompt, steering and compaction receipts when they name the input UUID
in a consumption field or command lifecycle. A plain init from a background task leaves the
receipt owed. Model and effort writes use the SDK's reply for the specific control request.
Init frames still report effective settings for the catalog. A lost reply leaves the write owed
until the receiver's verified exit after output drains.

Every compaction output reaches `onOutput` in Claude's order. Each failure of that callback is
reported once as `claude_code_application_callback_failed`, on both provider entry points, and every
later output still reaches it; the caller still receives Claude's operation result and summary. A
caller's abort after `/compact` went out ends only its own wait (`accepted`). Claude's later output
(the compaction's closing item, its usage and context usage) still reaches `onOutput` on both entry
points, in order behind any callback still pending: the registry admits output for an invocation that
has settled. Closing the registry session while `/compact` runs aborts the operation's signal with the
runtime's own close reason: the caller's wait ends (`accepted`, or the close's `AbortError` while an
output callback is still running), the `/compact` write becomes close's (see the turn reader below),
and the runtime completes the compaction's open item as `canceled` at close's stop, refusing the
provider's later copy. On the raw driver close's teardown of the compaction turn completes an item
Claude left open (`canceled`, or `failed` where Claude reports it), and the callback receives it, whether
or not its caller still waits.

Close and disposal publish their cleanup attempt before running its start listeners. A joining call
waits for that attempt and starts no listeners of its own. The TypeScript census resolves cleanup
calls and aliases, including destructured SDK methods and bound or unbound methods in object
initializers. It checks native SDK writes against the sender. The test preload observes platform
timers, aborts and event listeners in the cleanup coordinators. Indirect callbacks outside those
coordinators remain unverified when the suite doesn't exercise them.
The provenance census (`tests/provenanceCensus.test.ts`) traces each caller wait's signal and each
write's owner back through the sources: locals, helpers at every call site, object members, `??`
and conditionals. Every caller wait and join must reach its own public caller's signal: that signal
itself, an `AbortSignal.any` holding it, the left side of a `??`, the branch a test of that signal takes
when the caller supplied one, or a controller that caller's abort, or its own reader leaving, ends. A wait
that reaches none (the instance's lifetime, a signal no caller holds, an explicit `undefined`) fails it, and
only the opening's and the disposal's waits have no signal of their own. The census does not judge what
else can end a wait: a timer beside the caller's signal in `AbortSignal.any`, as a `??` fallback, or in
the branch taken without a caller's signal passes it. Public tests cover those instead: a timer ending
a joined sign-out, steering, an interrupt, close or a joined status read early fails, in that order,
`authenticationSignOut`, `receiptAttribution`, `joinedInterrupt`, `closeShapes` and `sessions`, and
`authentication`. Each write carries its own operation's owner, one someone waits on,
with the background owner only where the census names why (a fallback where no caller supplied an
owner, or a status read whose settlement a sign-out's or sign-in's own receipt reports), and close's
owner only on close's own writes. The status read takes its owner as a required argument, so a path
that drops it does not compile. `tests/provenanceBreaks.test.ts` breaks each class deliberately.
The caller-wait census excludes signals used only to bound a read, such as a learning budget or the start
of a native read. The mode controller hands every write to the runtime's forwarding,
whose owner defaults to the background owner (for the controller's reapply, which has none), and the
census judges that hand-off as one site for all kinds: an owner dropped there for one kind (a plan
turn's setter, one selection), or replaced by an aliased import of the background owner (the census
finds its uses by name), passes it. `tests/modeWriteOwner.test.ts` guards it instead: on both entry
points, each selectable mode and a plan turn's setter whose caller left is reported exactly once.
A first close with an already-aborted signal rejects with the caller's reason before starting
cleanup. Close publishes its attempt before any stop listener runs. A call during that attempt
joins it, even if its own signal has already aborted; such a call returns `owed` at once on the raw
driver, and the registry rejects it at once with its own reason. Each close caller can leave its wait
independently. Claude Code's shutdown goes on past the deadline
with its normal grace (its input closed, 3 s to exit, then SIGTERM and SIGKILL to the group), still owned
and reaped, so it can stop the tool processes it started. The SDK's query is closed only once Claude
Code has exited, so a request already sent is answered by Claude during that grace rather than
rejected by the shutdown. A plan turn's restore still undecided when close returns keeps its receipt
open through that grace. An unconfirmed restore reports `claude_code_mode_restore_unconfirmed`.
Only Claude's answer and report, or
Claude Code's observed exit, settle it afterwards (never a timer; a restore already waiting on a timer
when close begins is taken over), reported once, as close's one report when it carries close's outcome, with its operation and outcome
(`operation: 'mode_restore'`) as `claude_code_mode_restored_after_close`,
`claude_code_mode_restore_refused_after_close` when Claude refuses it, or
`claude_code_mode_restore_ended_unconfirmed` when Claude never shows it or ends without answering. Once
Claude Code's exit is observed, the sender settles writes still awaiting their matched replies as
unanswered, so a restore queued behind one can settle too. Settings sent without a matched answer return `accepted`
with a `claude_code_setting_unconfirmed` warning. The native receipt remains owned. A process exit
or close leaves a waiting caller eligible to receive its result. A turn reader whose signal aborts
returns promptly. If its pending prompt acknowledgement arrives after it leaves, the acknowledgement
is reported once as `claude_code_abandoned_call_settled` with `operation: 'prompt'`. The registry's
own close aborts a running turn's signal, and a running compaction's, before it calls the provider's
close; the provider recognizes that reason (`isAgentRuntimeSessionCloseReason`) as close's, not the
caller leaving. Close's callers then own the prompt's or `/compact`'s receipt, as they own close's own
interrupt: a close caller that receives close's result observes its settlement, and once every close
caller has left before then, before or after Claude's answer, it is reported once. A settlement before
close's callers reach the provider's close waits for them. A pull pending at that close rejects with the
close's `AbortError`; on the raw driver close's interruption reaches it as the turn's end. The registry gives
a session's provider only that session's own close reasons (an application abort reusing another session's
reaches it as an ordinary `AbortError`), so there such an abort is the caller's own departure, reported once.
The runtime's own close after a returned reader observes the provider's close as an explicit close does: an
application close that joins it and leaves is owed close's one report. On the raw
driver no validated session stands between the application and Claude Code, so an abort reusing a close
reason a registry session's stop issued is still taken for close. Its write waits for this session's close
and is reported once only if every close caller leaves; a disposal without a close never reports it. A turn or sign-in reader's `throw(cause)` releases it as `return()` does (a pending pull
resolves `done`, and the same native cleanup starts) and rejects with `cause`, on both entry points.
Claude's own error reply marks a write
refused (the SDK's `control_request_failed`). A lost output stream or request timeout leaves the
write owed until observed exit. A group not confirmed ended, or one the SDK
launches after close, is ended the same way and reported (`claude_code_process_group_termination_unconfirmed`),
and it stays owed: the session's next close stops it again, within a deadline of its own. A resume or
a branch of a conversation whose session is still closing starts its own Claude Code once the old one's
end is observed (or could not be confirmed), and waits for nothing else: not close's return, not a
restore's receipt, never an application's callback.
The instance keeps one ledger of what it still owes: every Claude Code process it started, from its
launch until its group is confirmed ended (a `claude auth` command's included), and every opening,
session close, read and restore receipt while it runs. The instance's `dispose` publishes its attempt
before the instance's abort runs its listeners, closes each session still open once (its plan turn's
restore is written before its process is stopped), joins every close still running and every entry of
the ledger, and has every group whose stop could not be confirmed stopped again (three more times,
then reported) for as long as any of that work is pending, a read included. A step that fails (a read,
a close or an opening that rejects, a close that returns `owed`) is owed work: it never ends `dispose`
early, and the outcome says `owed`, unless a later step of the same attempt finished it (a close whose
failed stop the registry then confirmed is closed once more and judged by that). `dispose` ends only at
its seal, the one synchronous step that finds nothing pending, decides the outcome from the ledger and,
only when nothing is owed, ends admission: an opening after it starts nothing. A `dispose` called while
one runs joins it, with its outcome; one called after an owed one starts another. It returns by its own
deadline (`limits.disposeTimeoutMs`, by default the interrupt grace plus Claude Code's whole end, 7 s,
and a second), whatever a read or a callback waits on; work still running then goes on owned, a group
that survives it is reported, and a later `dispose` stops it again. A call refused because the session
stopped names the stop: `claude_code_instance_disposed` after the instance's disposal, else
`claude_code_session_closed` (or the exit that ended it). A session's `close` and the instance's `dispose` resolve with
`{ cleanup: 'completed' }` once every step finished and every Claude Code they ended is confirmed gone,
and `{ cleanup: 'owed' }` while work goes on past their return (Claude Code's shutdown still running)
or a stop is owed to the next call. The raw driver uses these interim receipts. The registry
normalizes completed cleanup to `undefined` and owed cleanup to an `AgentCleanupOutcome` with
kind `cleanup_owed`. `tests/lifecycleEnumerator.test.ts` runs the public `close()` and `dispose()` of the
real driver, with a fake SDK and a fake operating system, under the model's own deadlines in fake time,
and checks every millisecond: stops that succeed, fail once, survive, reject or never settle; Claude
Code that exits on its input closing or only when stopped; restores and interrupts answered,
unreported, refused, held, lost at the exit or failed in transport; a plan turn running or still
entering; SDK launches during close and after it; a resume racing the old process; a held read; and
cleanup entered again, with other inputs, from the application's diagnostic listener. Each return
must come by its own deadline, `completed` only with every group gone, `owed` only with something
owed, a plan turn's restore before its process stops, one interrupt and one restore, the right stop
reason after, and a resume only once the old process exited. An abort
of the opening, or of a catalog read every caller has given up, ends the process group before it
rejects. Every exit (Claude's result,
an interrupt, a crash, a close) goes through one teardown, which publishes held text, keeps every
detail Claude reported on each open item (a command's duration from `tool_progress`, a hook's
progress output) and settles the item before `turn.completed`. An early `return()` waits for that
cleanup. A teardown step
that fails still completes the turn (as failed), so neither the turn nor a close can stall. A request
reports `delivered` once Claude Code's callback has been answered while the request is pending, and
`delivery_uncertain` when the session or turn ended first. A request is retired when its execution
ends, and a withdrawn request rejects a later answer as unavailable. Frames Claude Code sends between
turns are read when they arrive: a subagent stop is confirmed from Claude's own terminal frames
whether or not a turn is running, and their publications are held for the next turn.

## Testing

The reviewed Claude Agent SDK 0.3.351 / Claude Code 2.1.351 recordings used the bundled
executable on Linux x64 (glibc), Node.js 24.18.0. Signed-out checks covered initialization
and discovery. Two authenticated SDK recordings covered local MCP tools, approvals and
elicitation, and an interrupt while Bash approval was pending. The saved interrupt request
map was reconstructed from the assistant tool call. Its original wire ID, description and
command cannot be verified independently. These checks do not establish authenticated
execution from the packaged candidate or on other platforms.

Scripted inputs exercise the five-hour stop and usage retry. No live quota exhaustion or
retry was observed. The 2.1.351 configuration and credential checks use controlled inputs
and observed behavior. They cannot enumerate all native readers, writers or encodings.
The public `CLAUDE_CODE_FIXTURE_RELEASE` remains `claude-code-2.1.328`.

`pnpm test` loads `tests/support/homeGuard.ts` before anything else in every test file: a throwaway
`HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `XDG_*` directories (every other `XDG_*` variable
cleared), and a `TMPDIR` outside the home, which each subprocess inherits. Any other inherited value
naming the real home is cleared (a list, `PATH` included, loses only those entries). Paths are compared
as resolved real paths: a file operation that reaches the real home fails the test file, and so does a
subprocess whose environment lacks the throwaway `HOME` or `CLAUDE_CONFIG_DIR`, or holds a value of
any name that names the real home (an absolute path, a `~` form or a `file:` URL, alone or in a `:`
list), or whose command's `PATH` lookup, `#!` interpreter or shell would reach it. Exemptions are
exact: the repository root (found by its workspace marker; without one nothing is exempt), another
checkout of the same repository that its `node_modules` resolves into, the Node executable, and, above
a root, only a module resolver's lookups (metadata and `package.json` reads) in each ancestor's
`node_modules`. A value naming the SDK's bundled `claude` inside the repository passes.

It then loads `tests/support/netGuard.ts`: tests reach loopback only. A connection or UDP send to any
address but loopback, or to any name but `localhost`, is refused before it starts, and no name is
resolved for it. A unix socket connection is refused unless it leads, through every link, under the
run's temporary root, where the tests' own listeners and every launch's directory are (a `path`, an
HTTP `socketPath`, a bare path string), and an abstract one (`\0…`) always is. Run under a fake key, the installed Claude Code calls Anthropic's API and its
feature-flag service whatever its base URL says, and as a Bun executable it is beyond that preload, so
every test that runs it hands it `CLAUDE_CODE_LOOPBACK_ENV`: its documented proxy variables name a
closed loopback port, and it resolves no name for what it would send elsewhere (`tests/netGuard.test.ts`
watches it under `strace` on Linux). So that no host unix socket (Docker's, a local proxy's) can relay its
traffic, every test launch of it is also confined (`tests/support/confinement.ts`): on macOS a sandbox
allowing outbound traffic only to loopback addresses and to unix sockets in a directory only that launch
uses (its `TMPDIR`, never the shared per-user one), with no keychain; on Linux bubblewrap, in a user
namespace. Its mount namespace is built from an allowlist: `/usr`, `/etc`, `/bin`, `/sbin`,
`/lib`, `/lib32`, `/lib64` and `/libx32` read-only (a merged-`/usr` link stays a link); the binary's own install (its platform package
directory when that package's manifest names it, else the file alone) and Node's file; a fresh tmpfs
for `/tmp` and `/var/tmp`, never the host's; bubblewrap's fresh `/dev` and its own `/proc`, so no host
`/dev/shm`; and, of the run's root, only the launch's private directory (its `TMPDIR`), its home and
working directory, and the run's files it names. Nothing of `/run`, `/var/run`, `/var` or `/home` is
bound, and a launch whose bound trees hold a unix socket it did not create is refused. It also has a
network namespace of its own, holding only its loopback: no host address, host loopback listener or
abstract unix socket is there. A test that runs its own listener names its port, and the launch
reaches it only through a unix socket bound into its private directory, relayed to that loopback
port inside its namespace. The relay starts Claude Code in its own process group, the one the
provider signals, holds none of its stdio and exits with it; a listener Claude Code opens inside the
namespace is out of a test's reach (unsupported: no test connects to one). Where neither sandbox exists the launch is refused. macOS cannot nest sandboxes, so those files run outside any sandbox a
runner applies. The shared harnesses run on the API-key route with a fake key unless a
test asks for another (`tests/support/testRoute.ts`), so Claude's macOS keychain is untraced only where a
test asks for the sign-in route.

The credential cross-products have two lanes. `pnpm test` (`tests/*.test.ts`) runs the representative
cases: every credential source and every spelling class through the public driver, each replay
recording's every position at every location with the route classes in turn and wherever the full
cross plants a short credential or a scheme token, one route of each factor class (the route classes
split by the plant's half-value threshold, a scheme token's bounds and a second protected value) in each stream and
key cell, each source matrix rule's
16 shapes once and every source's spelling-bearing shapes, each protocol word in the recordings whose
published text it can reach, and a rotation of the routes, blank values and ports of the interleaving,
blank-value and port tests. `pnpm test:exhaustive` (`tests/exhaustive/*.test.ts`) runs the full
cross-products: every route class at every location of every replay position, every route in every
stream and key cell, every shape on every source, every word in every recording both declared and
inherited, every route of every interleaving and blank value, and every port. A change to credential source code (the credential,
ambient-store, configuration, expansion and key-unlocking modules under `src/node/`) runs
`pnpm test:exhaustive` before merge. With `AGEN_AI_CASE_LOG` set to a file outside the home, each
cross-product logs the cells it ran (`tests/support/caseLog.ts`), and
`node --import ./tests/support/homeGuard.ts --import tsx tests/support/coverageProof.ts <baseline> <default> <exhaustive>`
checks, from three directories of such logs, that the exhaustive lane runs exactly the cells the old files
ran and the default lane exactly the ones each group's specified selection keeps
(`tests/support/coverageSelections.ts`), with no cell skipped. The structure words come from what the
recordings publish, so for them the exhaustive lane must run every cell the old files ran and exactly the
cells its logged texts give, and the default lane exactly the cells its own logged texts select; self-checks
show that a recording whose texts gain or lose a word gains or loses that word's default cells. Removing a
required structure word, the `fields` cells the `claude_code_mcp_fields_unreported` warning brought, one
scheme's ports or one shape's cells of one factor class is caught.

The recordings in `/testing` (`fixtures/claude-code-2.1.328/`) are sanitized local runs through Claude
Agent SDK 0.3.328, made with an Anthropic API key. Most ran Claude Code 2.1.328; the two `owner-executable`
recordings ran a Claude Code 2.1.325 executable, `user-dialog` places constructed dialog frames in a
recorded session, and the subscription answer among the CLI probes (`cli/probes.json`,
`authStatus.subscription`) has the shape of a signed-in Claude Code 2.1.325's login status, with every
account value replaced. They hold the protocol frames, the prompts this repository wrote, the operator's
answers, the commands' output and the runs' model output, which Anthropic's Commercial Terms assign to the
customer who made the runs, and they ship under this package's MIT license. Text that Claude Code or the
SDK wrote is replaced with synthetic text: the `--help` and `auth` help output (a short stand-in), the
command, agent and model catalogs' descriptions, argument hints and pricing text, the context-usage
category labels, the built-in skill, command, agent and plugin names (fixed-length hashed aliases), the
tools' own result messages, the verbs of tool progress labels, the harness's notices and instructions, a
killed process's error, and the web search results, whose links point to `example.com`. Catalog
descriptions, argument hints, progress labels and most harness messages keep their lengths, so offsets and
fitted text replay as recorded. What stays as Claude Code wrote it is what the provider or the SDK reads:
tool names, the `compact` and `general-purpose` names, the workspace's own `reviewer` agent, model
identifiers and display names, the help output's usage lines, `--permission-mode` choices and sign-in
flags, the version line and the auth-status JSON fields, and protocol identifiers such as message types,
capability, hook and event names, CLI flags and the `[structured-output-enforce]` and `<system-reminder>`
tags. The tests construct the SDK's own message for a killed process where they compare it.
The private recording workflow checks the SDK, executable, route and scenario, then sanitizes the
recording and binds its digest to a reviewed manifest. The recorder, release records, qualification
tests and their helpers stay in the monorepo. Public testing still loads the historical .328 fixtures.
The public suite retains documented credential checks and driver publication tests.

A replay tests mapping and redaction, never timing: its drive deadline and the provider's
`credentialReadMs`, `contextUsageReadMs` and `probeTimeoutMs` default to 60 seconds, and a comparison
reports a deadline or bound that fired as a timing failure in that run, never as a difference. Timing
has its own tests.
Nor does a replay depend on the host: every absolute path the provider reads outside a session's home
(a cloud session's token files, the managed configuration folder) is fixed as absent for it
(`tests/support/replayHost.ts`), which `tests/replayHost.test.ts` holds to the provider's source, and
proves with a host that fails such a read mid-replay. The run-time trace keeps everything it starts,
Claude's own temporary files included, inside its throwaway root, and records any directory above that
root as `<above>`, so it runs wherever the runner keeps its temporary files.

The live smokes are paid and opt in with `AGEN_AI_LIVE_SMOKE=1`. `pnpm test:live` runs the API-key
route (`ANTHROPIC_API_KEY`) under the home guard, with Claude in a throwaway `HOME` and
`CLAUDE_CONFIG_DIR`. `pnpm test:live:owner` runs the logged-in route outside the guard, against the
owner's own Claude Code login with no `ANTHROPIC_API_KEY` in Claude's environment, only when
`AGEN_AI_LIVE_SMOKE_CREDENTIALS` is `harness-login` or `both`; it removes exactly what the run created
in `~/.claude` and `~/.claude.json` and fails if any of it remains. `pnpm test:live:login` is the
owner-attended sign-in flow (`AGEN_AI_LIVE_SMOKE_LOGIN_FLOW=terminal`), also outside the guard.

From this package directory in the repository, run `pnpm mutations` or select mutation IDs with
`pnpm mutations --only id1,id2`. The runner reports JSON lines for the baseline test (which must
select at least one test), whether the mutant built, mutant failure, and restored checksum and build,
followed by an overall result and count. A mutant's test run is bounded by four times its point's
baseline (at least 60 seconds); a mutant stopped at that bound is reported as `mutantTimedOut` and
counts as caught.
Platform-specific mutations are skipped on other platforms. Use `pnpm mutations --check` to
verify the source anchors and test files without building.

The lifecycle mutation tests leave these cases unverified:
- Equivalent or unobservable: `r5-dispose-write`, `r9-closing-reapply-as-restore`, `r9-closing-plan-shortcut`, `r9-close-waits`,
  `r8-answers-on-arrival` and `r9-unsent-interrupt-writes`; `owner-active-stranded` (it needs a throw between the turn
  taking the session and its prompt's write, a synchronous span `writable()` guards); `r11-census-hand-back-unawaited` (only close's
  `finished` step, the status flag and the stderr guard's settle, moves before the hand-back ends; close's outcome still awaits it);
  `r12-ledger-owed-outcome-ignored` (only a session close resolves to `owed`, and disposal judges those separately);
  `r11-close-cleanup-completed` (a group not confirmed ended keeps close owed anyway); `r11-close-unadmitted` (the session's cleanup
  stays in the instance's set while its close runs); `r11-registry-retry-limit-plus-one` (one more stop of a group that survives).
- Mutations that affect settlement or warning reports only include `owner-unsent-unchanged` (no warning for a restore close could not send),
  `r11-restore-receipt-waits-hand-back` and `r12-modes-exit-unread` (a restore whose report Claude writes just before it exits is
  reported unconfirmed, not restored); `r12-receipt-unowed` (an after-close restore report can follow dispose's return).
- Timing windows, each with an honest result: `owner-close-leaves-writes` (a selection Claude never answers gets the same
  `unconfirmed` at Claude Code's exit, not at close); `r12-close-kept-share-none` (no teardown reserve, so close says `owed` where it
  could have completed); `r5-stop-deadline-from-answer` (an unconfirmed subagent stop stays `accepted` sooner);
  `r12-outcome-without-exit` (close says `owed` before Claude Code's end instead of waiting for it); `r11-registry-seals-with-stop-running`
  (disposal says `owed` while a stop still runs); `owner-openings-unjoined` (disposal says `owed` while an opening still unwinds).
- Close-time races the scripted peers cannot separate include `r5-stop-close`, `r3-withdrawal-close` and
  `r11-census-seal-unchecked` (work registered while the registry settles).
- Platform-only: `r11-census-late-children-unretired` (Linux child retirement; the group's stop still ends them).

Open cases for late reports:
- Raw route: an application interrupt that joins close's interrupt and ends its wait with `accepted` while the session is closing
  leaves no report if close then returns `owed` (or its caller leaves) and Claude answers afterwards. The joiner counts as departed
  with its result whenever the session isn't open (`src/node/session/runtime.ts`), so close's interrupt is taken as received.
  Dropping that open check gives one `interrupt:answered` report. The registry refuses an interrupt during close.
- Both routes: a close caller who leaves just before `dispose()` begins gets no report when Claude later answers close's interrupt,
  because disposal owns close's interrupt and handed writes from the moment they are sent.
- Test gap: `closeOwed`'s "what settled before close returned owed is never reported" asserts 1.5 s after close returns, before
  Claude Code ends; it should wait past Claude Code's end. A 10-second wait on r22 found no report.

In an earlier external-consumer qualification for `agent-history`, Codex 0.163.0 answered
`thread/items/list` with `-32601` (method not found) in two of about 22 runs.

MIT licensed.
