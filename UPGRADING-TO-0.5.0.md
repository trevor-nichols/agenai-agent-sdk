# Upgrading to 0.5.0

Coordinated `0.5.0` replaces the controlled provider packages of `0.4.14` with native providers that run each
harness exactly as its vendor ships it. Upgrade all `@agen-ai/*` packages together to `0.5.0`.

Read it if you use any of:

- `@agen-ai/provider-claude`, `@agen-ai/provider-grok`, `@agen-ai/provider-opencode` or `@agen-ai/provider-tools`
  from `0.4.14`;
- the Grok mappings of `@agen-ai/provider-acp` (`protocolDialect`);
- a hand-written session loop over `createAgentProviderRegistry`;
- `@agen-ai/agent-history` with a pinned harness SDK.

Agent Protocol stays at V14.

## What changes for every controlled provider

The controlled packages ran a pinned harness release, replaced its tools with the seven owned tools of
`@agen-ai/provider-tools`, and required a prepared workspace, Bubblewrap and a filesystem helper. The native
providers do none of that:

| Controlled `0.4.14` | Native providers |
| --- | --- |
| An exact harness release, checked by hash | The installed harness, any version, detected at run time |
| The harness's tools replaced by `@agen-ai/provider-tools` | The harness's own tools, subagents, skills, hooks, plugins, MCP servers and settings |
| A prepared workspace (`prepareNodeProviderWorkspace`), Bubblewrap and a filesystem helper | The session's own working directory; isolation is optional and yours (for example `@agen-ai/sandbox`) |
| An explicit API key only, passed as a factory option | `credentials` (per instance, or a driver option for Cursor and Claude Code), or the user's logged-in harness, including starting the harness's own login |
| `approvalPolicy: { kind: 'provider_accept_edits' }` at opening | The harness's own permission mode, chosen in the configuration catalog |
| Approvals once-only for the exact action | The harness's own approval options, including the answers it remembers itself |
| One live session per instance, fresh sessions only | Several sessions per instance, resume, and branching where the harness offers it |
| `driverConfiguration: { model }` only | A configuration catalog read from the installed harness (`listConfiguration`) |

The native providers declare no normalized approval policy, so an explicit opening `approvalPolicy` is refused as
unsupported. Remove it, and select the harness's permission mode instead: Claude Code's `permission_mode`, Grok
Build's `permission_mode`, Codex's `approval_policy`, `sandbox_mode` and `permission_profile`, or OpenCode's own
permission configuration and `agent`. Each field starts at the harness default, which sends nothing.

Remove `@agen-ai/provider-tools` and its prerequisites (the prepared store, its lease, the Bubblewrap and
filesystem-helper paths, the deny lists). It has no replacement: the harness's own tools run.

## From `@agen-ai/provider-claude` to `@agen-ai/provider-claude-code`

Before (`0.4.14`):

```ts
import { createNodeClaudeProviderDriver } from '@agen-ai/provider-claude/node';
import { prepareNodeProviderWorkspace } from '@agen-ai/provider-tools/node';

const workspace = await prepareNodeProviderWorkspace({ directory: '/absolute/owned-store' });
const driver = createNodeClaudeProviderDriver({
  executablePath: '/absolute/claude',
  credential: { kind: 'api_key', value: apiKey },
  usageLimits: { maxBudgetUsdPerSession: 1 },
  tools: { workspace, stateParentDirectory, bubblewrapPath, filesystemHelperPath },
});
const definitions = [{ providerKey: 'claude', instanceId, driverConfiguration: { model } }];
```

After:

```ts
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

const driver = createClaudeCodeProviderDriver({
  credentials: { apiKey }, // or omit it for the user's Claude Code login
  executionLimits: { maxBudgetUsd: 1 },
});
const instances = [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }]; // 'claude_code'
// Open with: configuration: { model: chosenModelOptionId, permission_mode: 'acceptEdits' }
```

- Install `@anthropic-ai/claude-agent-sdk` (any release from `0.3.328`). `executablePath` becomes
  `pathToClaudeCodeExecutable` (absolute), which wins when set. Otherwise the provider runs the first `claude` on the
  child's `PATH`, then the binary bundled with the SDK. `'bundled'` selects the bundled binary directly.
- The provider key is `claude_code`, not `claude`.
- `usageLimits.maxBudgetUsdPerSession` becomes `executionLimits.maxBudgetUsd`, passed only when set; `maxTurns`
  and `taskBudget` are available the same way.
- `apiBaseUrl` is gone: Claude Code reads its own settings and environment, such as `ANTHROPIC_BASE_URL`.
- Approvals offer Claude Code's own choices (allow once, allow and remember, deny), and Claude Code keeps the
  rules it remembers. Questions, plan approvals, subagents with `stop`, resume, fork, steering, images and
  structured output are now supported.

See the [Claude Code guide](docs/harnesses/claude-code.md).

## From `@agen-ai/provider-opencode` (controlled) to `@agen-ai/provider-opencode` (native)

The package name stays; its API is new.

Before (`0.4.14`):

```ts
import { createNodeOpenCodeProviderDriver } from '@agen-ai/provider-opencode/node';

const driver = createNodeOpenCodeProviderDriver({
  executablePath: '/absolute/opencode',
  provider: 'anthropic',
  credential: { kind: 'api_key', value: apiKey },
  usageLimits: { maxOutputTokensPerRequest: 4096, maxModelStepsPerTurn: 12 },
  tools: { workspace, stateParentDirectory, bubblewrapPath, filesystemHelperPath },
});
```

After:

```ts
import { OPENCODE_PROVIDER_KEY } from '@agen-ai/provider-opencode';
import { createOpenCodeProviderDriver } from '@agen-ai/provider-opencode/node';

const driver = createOpenCodeProviderDriver();
const instances = [{
  providerKey: OPENCODE_PROVIDER_KEY,
  instanceId,
  driverConfiguration: { credentials: { providerEnv: { ANTHROPIC_API_KEY: apiKey } } },
}];
```

- `provider` and `credential` become `credentials: { providerEnv }`, under the variable names OpenCode reads for
  each model provider (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and others). Omit `credentials` to use the accounts
  OpenCode saved with `opencode auth login`.
- The executable is the first `opencode` on the child's `PATH`, or `binaryPath`. Any version runs; the provider
  speaks OpenCode's 2.x HTTP API.
- `usageLimits` is gone: OpenCode's own configuration sets its limits.
- The catalog offers `agent`, `model` and `variant`. Permission prompts offer OpenCode's own "Allow once",
  "Always allow" and "Reject".
- `server: { kind: 'attach', url }` uses an OpenCode server you run.

See the [OpenCode guide](docs/harnesses/opencode.md).

## From `@agen-ai/provider-grok` to `@agen-ai/provider-grok-build`

`@agen-ai/provider-grok` was a fixed Docker composition of Grok Build `1.0.77` with one policy per instance
(`host`, `provider_auto_review` or `provider_bypass`), prepared offline into an image.

After:

```ts
import { createGrokBuildProviderDriver } from '@agen-ai/provider-grok-build/node';

const driver = createGrokBuildProviderDriver();
const instances = [{ providerKey: driver.providerKey, instanceId, driverConfiguration: {} }];
// Open with: configuration: { permission_mode: chosenPermissionOptionId }
```

- Install Grok Build with xAI's installer; the provider runs the installed `grok agent stdio` in each session's
  working directory. There is no image to prepare and no profile to admit.
- The policy is now Grok's own `permission_mode`, listed from Grok's help. Grok's native denials, remembered
  answers (`allow_always`, `reject_always`) and auto-review stay Grok's.
- Sign in with `credentials: { apiKey }` (`XAI_API_KEY`), `credentials: { authProviderCommand }`, or Grok's own
  login (`grok login`, `grok login --device-auth`).
- If you need the Docker isolation, run the host inside your own sandbox, for example with `@agen-ai/sandbox`;
  the provider never wraps the harness.

See the [Grok Build guide](docs/harnesses/grok-build.md).

## From `@agen-ai/provider-acp`'s Grok mappings

`@agen-ai/provider-acp` no longer selects Grok compositions: `protocolDialect` and
`NodeAcpProtocolDialectSelection` are gone from `@agen-ai/provider-acp/node`. Generic ACP agents are unchanged.

Before:

```ts
createNodeAcpProviderDriver({ providerKey: 'grok', launch, protocolDialect: grokSelection });
```

After:

```ts
createGrokBuildProviderDriver();
```

## Hand-written session loops can move to `@agen-ai/agent-host`

If your application drives `createAgentProviderRegistry` directly, as
[`examples/run-session.ts`](examples/run-session.ts) does, `@agen-ai/agent-host` now does that work: one turn per
session, ordered output reading, request routing with the harness's own cancel as the fallback, idle and capacity
limits, a session store with conditional ownership, the harness's own sign-in, and cleanup owners that retry
native cleanup. Moving is optional; the registry API is unchanged.

```ts
import { createAgentHost } from '@agen-ai/agent-host';

const host = await createAgentHost({ drivers: [driver], instances });
const session = await host.openSession({ instanceId, cwd });
const result = await session.run('Explain this repository.', {
  onRequest: async (request) => chooseAnswer(request), // null sends the harness's own cancel
});
await host.dispose();
```

See [getting started](docs/getting-started.md).

## `@agen-ai/agent-history` accepts any harness version

`@agen-ai/agent-history` no longer checks harness versions or executable hashes. Its harness SDK peers are open
ranges (`@anthropic-ai/claude-agent-sdk >=0.3.306`, `@cursor/sdk >=1.0.40`, `@opencode/client >=2.1.2`), so
install whichever release you use. It reports the version it detects. If you excluded a pinned release from your
package manager's minimum-release-age rule for it, you can remove that exclusion.

## Runtime changes to check

These runtime changes ship in the same release; the [changelog](CHANGELOG.md#050---2026-12-11) has the details.

- A session's `close()` and the registry's `dispose()` resolve to an `AgentCleanupOutcome`: `undefined` when cleanup
  completed, or `{ kind: 'cleanup_owed', owed }` when native work is still owed. Pass it to
  `requireAgentCleanupComplete` where cleanup must complete.
- Registry construction that fails after other instances materialized disposes them all at once and may throw
  `AgentProviderRegistryCleanupError`, whose `retryCleanup()` resolves to the work still owed or rejects with a
  new `AgentProviderRegistryCleanupError` carrying its own retry.
- Exhaustive handling of steering results must include `accepted`.
- Terminal `item.completed` snapshots can carry `finalContent`.
