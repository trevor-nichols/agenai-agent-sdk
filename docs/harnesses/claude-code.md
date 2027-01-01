# Claude Code

`@agen-ai/provider-claude-code` runs Claude Code through Anthropic's Claude Agent SDK. It starts one SDK query per
session in that session's working directory and turns Claude Code's native tools, prompts and events into Agent
Protocol events. Claude Code owns its tools, subagents, skills, hooks, plugins, MCP servers, settings files, memory,
web tools, account state and self-updates. The ordinary driver preserves those defaults.
SDK 0.5.5 adds [one controlled Local session](#one-controlled-local-session) with explicitly approved settings.

The [package README](../../packages/provider-claude-code/README.md) is the full reference. The
[capability matrix](../provider-capabilities.md) compares Claude Code with the other harnesses.

## Install

Install `@anthropic-ai/claude-agent-sdk >=0.3.328` beside the provider. While the
0.5.5 candidate is pending, use a built checkout or
matching local archives for all AgenAI dependencies as described in
[getting started](../getting-started.md#2-install-a-harness-and-its-provider).
After publication, install the packages together.

```sh
npm install @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-claude-code@0.5.5 @anthropic-ai/claude-agent-sdk
```

An absolute `pathToClaudeCodeExecutable` selects that file. Set `'bundled'` to select the
SDK's binary directly. Otherwise the provider tries the first executable `claude` on the
child's `PATH`, then the bundle. To install Claude Code separately, use Anthropic's installer
(`curl -fsSL https://claude.ai/install.sh | bash`).

Readiness reports the detected versions in `diagnostics.data`. A CLI newer than 2.1.351
gets a `compatibilityAdvisory` and an SDK newer than 0.3.351 gets a separate
`sdkCompatibilityAdvisory`. Neither prevents launch. “Recorded against” identifies the pair
used for [specific recordings and checks](../../UPGRADING-TO-0.5.2.md#what-recorded-against-means)
on Linux x64 (glibc), Node.js 24.18.0. Public `/testing` samples remain `claude-code-2.1.328`.

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

const driver = createClaudeCodeProviderDriver();
const instanceId = parseAgentInstanceId('claude');
const host = await createAgentHost({
  drivers: [driver],
  instances: [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }],
});
```

`env` replaces the inherited environment; Claude Code and the commands it runs can read it. `mcpServers` adds MCP
servers beside Claude Code's own, and `executionLimits` passes Claude Code's `maxTurns`, `maxBudgetUsd` and
`taskBudget` only when you set them.

## Sign in

Keep subscription, Console and SSO sign-in local. The [sandbox example](../../examples/sandbox/claude/README.md)
takes an explicit Anthropic key. An isolated reusable Claude guest login remains unverified.

### API key

Claude Code instances take their settings from the driver options, so the key is a driver option:

```ts
createClaudeCodeProviderDriver({ credentials: { apiKey: process.env.ANTHROPIC_API_KEY! } })
```

The key is added to the session's environment as `ANTHROPIC_API_KEY`, and nothing else changes. Claude Code's status
then reports that key, so login and sign-out are unavailable on this route.

### The logged-in harness

With the default `credentials: 'harness-login'`, Claude Code uses its own login (for example a Claude Pro or Max
subscription from `claude auth login`), cloud provider variables, or an `apiKeyHelper`, exactly as it would on its
own. When Claude Code reports no usable credential, readiness reports `claude_code_login_required`. A sign-in Claude
reports by a method it does not name (such as an OAuth token in the environment) is ready, with Claude's method in
the readiness diagnostics.

Use `host.listAuthenticationMethods(instanceId)` to discover the installed CLI's `terminal`
choices. Pass the selected `{ flow, methodId }` back to `host.startAuthentication`. The default
when offered is `claudeai` for a Claude subscription. `console` uses API billing. `sso` displays
the native SSO command, but CLI status cannot verify SSO. The provider reports
`claude_code_login_sso_unverified` if sign-in changes on that route.

Show the `command` interaction for the person to run in their own terminal. It uses
`claude auth login` with the selected flag and, when configured, `CLAUDE_CONFIG_DIR`. The
provider polls native status and checks the selected route. After a mismatch, inspect
the current sign-in before proceeding. Claude may have changed accounts.

An account signed in before the attempt never counts as new. One login or logout owns a config home at a time,
symlinked homes included.

### Where the login lives

On macOS, Claude Code stores its login in the macOS Keychain, falling back to `~/.claude/.credentials.json` when the
Keychain refuses the write; on Linux it uses `~/.claude/.credentials.json`. Set `configDir` to give an instance its
own `CLAUDE_CONFIG_DIR`; Claude Code then keeps its credentials file, and its Keychain entry, under that directory.

### Sign-out

`signOut` runs Claude Code's own `claude auth logout`. The instance owns the logout command and the fresh status read
that confirms it; a caller that stops waiting gets `accepted` at once.

### When the login changes during a session

The configuration catalog is read again after a sign-in or sign-out. The host lets sessions that are already
running continue.

## Configuration

The catalog has `effort`, `model` and `permission_mode`, from Claude Code's model list and the installed CLI's
`--help` choices. Each offers `claude-default`, which sends nothing and keeps the user's own settings. `auto` is
listed only when the model in effect supports it, and `bypassPermissions` only when the process is not root. A
selection applies through Claude Code's own `setModel`, `setPermissionMode` and flag settings.

Each model option also carries that model's own levels in `dependentOptions`: an entry for `effort` with the levels
its row reports. A picker can show every model's levels before a session, and the host opens `{ model, effort }` with
a level only that model offers. Claude Code reports no default level per model, so entries carry no
`defaultOptionId`. A model whose row says `supportsEffort: false` lists only `claude-default`. A row that states
neither its support nor its levels, which is how Claude Code 2.1.328 reports a model without effort, carries no entry,
nor does the `claude-default` model; offer the `effort` field's own options for them. A model switch writes only the
model, and the chosen effort stays even when the new model lacks it, so propose a level from the new model's menu
with the switch. [Getting started](../getting-started.md#choose-a-model-and-its-effort) shows the code.

## One controlled Local session

The Node export `createClaudeCodeControlledProvider` requires `version: 1`, `readAuthority`,
`readApproval`, a credential route, a path to the executable or `bundled`, a private
`configDir`, `env` with an absolute `HOME` and the policy below. Create the directories
first. Supply only the process variables needed to run Claude, such as `HOME`, `PATH`,
`LANG` and `TMPDIR`. Never spread `process.env`. Leave the CLI's private login store in
the approved location for that account. Give each concurrent Trial its own working and
state directories. Rotate the authority revision if a credential, store, seed or policy changes.

```ts
const sourcePolicy = { settingSources: [], strictMcpConfig: true, mcpServers: 'empty' } as const
// Supply sourcePolicy to the provider factory before discovery, then include it in the proposal.
const selection = {
  ...sourcePolicy,
  model: selectedRow.value,
  permissionMode: 'default',
  disallowedTools: ['WebSearch', 'WebFetch'],
  persistSession: false,
  autoMemoryEnabled: false,
} as const
```

Materialize the driver once. Use `discover({ instanceId, workingDirectory })` with the
canonical Trial path. Discovery uses a separate nonpersistent query without a prompt.
Choose one concrete menu row. For an explicit effort use only that row's offered levels.
The host grants consent by returning the original `launch.approval` from `readApproval`
for the exact session. Use `launch.configuration` with Agent Host and
`launch.sessionConfiguration` plus `onBindingCreated` with the driver. Send one text Task
with `launch.interactionMode`. Keep handling native approvals and questions normally.
A failed discovery, stale selection or missing required report calls for a new decision.

Use `requireBeforeInput` for `permissionMode`, `effort`, `hooksApplied`, `hooks`,
`permissionRules`, `autoCompactEnabled`, `autoCompactThreshold` or `fastModeState` when a
reported value is essential. The startup mode must match any explicit mode. A catalog row
cannot prove the active model, tool inventory or connected servers before the Task. Review
the [evidence table](../native-controls.md#claude-code) before requiring a control.
An explicit empty tool inventory differs from omission and `'preset'`. `allowedTools` grants
approvals. Excluding web tools provides no network containment. Empty settings sources still
allow managed policy. Tool limits, native sandboxing and workspace isolation are distinct.

Close the session and dispose the host before saving `launch.receipt()`. Use the root
`parseClaudeCodeControlReceipt` export to check its structure. Preserve conflicting readback
and uncertain delivery. A receipt cannot authorize a replay. The ordinary factory retains
its existing sign-in, layered settings, default tools preset and session operations.

## Permission modes and approvals

`permission_mode` is Claude Code's own permission mode, written through `setPermissionMode` and confirmed from Claude's
reports. A mode Claude names that the provider does not know is kept as Claude named it, with a
`claude_code_permission_mode_unrecognized` diagnostic.

Approvals offer exactly Claude Code's own choices: allow once, allow and remember (only when Claude suggested rules,
carrying Claude's whole suggestion set) and deny. Claude Code owns what a remembered rule covers. `ExitPlanMode`
publishes a plan artifact and a plan approval with the rows Claude's own plan dialog offers. Returning `null` sends
Claude Code's own cancel.

## Questions

`AskUserQuestion` becomes an elicitation with Claude's options, previews and multi-select, answered with Claude's
exact question text. MCP elicitations keep every field's type and optionality, and the provider never cancels them.

## Subagents

Native subagents appear as `collaboration.updated` nodes with `stop` and `inspect`, one node per run. `stop` goes to
the run's own task through Claude's `stopTask` and is confirmed by Claude's terminal frames. A subagent's text,
reasoning, tool calls and file changes are its own items, and its prompts open on its own tool item.

## Usage

Two views that never add together: the authoritative `claude-code-query-model-usage` for the whole query (subagents
included), and the detail view `claude-code-main-loop-turn` for each turn. Context usage comes from Claude's
`getContextUsage` after each turn and compaction. On the login route, account quota reports each window Claude's
usage control reports; the API-key route reports it as inapplicable.

## Resume, branching and steering

- **Resume** reopens a saved Claude Code session.
- **Branching** uses Claude Code's own fork and leaves the source intact.
- **Steering** pushes input into the running turn. It is `delivered` only when Claude Code shows the turn consumed it.
- **Compaction:** `/compact` and automatic compaction become context-compaction items; the manual compaction
  operation sends Claude's own `/compact`.
- **Structured output** uses Claude Code's native JSON schema option.

## Images

Local PNG, JPEG and WebP files reach Claude Code as base64 image blocks.

## Platforms

macOS and Linux with Node.js 22 or newer. Windows is not supported.

## Limitations

- Claude alone runs `customHeadersHelper`. When it may supply rotating headers, the provider
  reports incomplete output protection. The warning omits commands and header values.
  Declare known literals in `extraSecretValues` before opening a session. Future rotations
  remain unknown. See [untraced sources](../../packages/provider-claude-code/README.md#untraced-sources).
- After `/clear`, the session's stored binding still names the conversation it opened with, so closing and resuming
  restores the conversation from before the clear.
- Steering is rejected while the turn's output is paused because the application is behind
  (`claude_code_steering_unread`).
- Tool result text for MCP, web, collaboration and other tools streams as `unknown` output, because the Agent
  Protocol has no stream kind of its own for them.
- Credential masking covers the formats Claude Code and the tools it uses write and document; the README's
  [documented limitations](../../packages/provider-claude-code/README.md#documented-limitations) list what is outside
  it.

## Troubleshooting

| Code | Cause | Fix |
| --- | --- | --- |
| `claude_code_five_hour_line_reached` | The turn failed at Claude's five-hour limit (`rate_limited`). | Show the stop. Requested structured output is unavailable. |
| `claude_code_usage_limit_retry` | Claude is waiting to retry after a recognized usage limit (`rate_limited`). | Keep reading the turn. Do not resend the prompt. |
| `claude_code_api_retry` | Claude is retrying without recognized usage-limit data (`transport`). | Keep reading the turn. The optional `delayMs` is the retry delay. |
| `claude_code_configuration_untraced` | The provider cannot see some configuration values. | Check `diagnostics.data.outputProtection.reasonCodes` and review logging and display of output. |
| `claude_code_login_required` | Claude Code reports no usable credential. | Run `claude auth login`, start the `terminal` flow, or configure an API key. |
| `claude_code_plan_mode_not_applied` | A plan turn could not start from a mode Claude's `--help` lists. | Select a known `permission_mode` first. |
| `claude_code_mode_not_restored` | Claude did not show the mode the provider wrote back after a plan turn. | Read the session catalog; select again. |
| `claude_code_steering_unread` | The turn's output is paused because the application is behind. | Read the turn's events, then steer. |
| `claude_code_context_usage_unanswered` | Claude did not answer the context-usage read in time. | Nothing to fix; raise `limits.contextUsageReadMs` if it recurs. |
| `claude_code_session_closed` | A call came after the session's close began. | Open or resume a session. |

`onDiagnostic` receives content-free codes: a process exit or startup failure with its exit status or signal, the
stderr byte count and Claude Code's own log location. API retries are `runtime.retrying` events.
Separate rate-limit notices can produce `runtime.warning`. Only `turn.completed` gives the final
turn outcome. Pass `stderr: 'inherit'` to hand Claude Code's stderr to your process. See
[troubleshooting](../troubleshooting.md) for codes shared by every provider.
