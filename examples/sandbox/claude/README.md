# Claude Agent SDK sandbox consumer example

| Goal | Choose | Billing and state |
| --- | --- | --- |
| Run Claude Code in a guest | Supply an explicit Anthropic API key to `createSandboxClaudeRun` | Uses the selected API key and a fresh guest home. Supply the key for each workload. |
| Use a subscription, Console login or SSO | Use [local Claude Code sign-in](../../../docs/harnesses/claude-code.md) | The local harness owns the account. [Persistent guest login remains unverified](../native-auth/README.md#other-providers). |

## Upgrade a copied recipe

Remove `oauth_token`, `auth_json`, the host path, `caller_quiescent` lineage, `bootstrapExecutable` and `preparationTimeoutMs`. These inputs fail synchronously before any source read, SDK query or process reservation. Never pass a session token as an API key. Leave your original login untouched and remove only disposable copies you own. Use Anthropic's account controls to revoke remote access.

## Run a task with an API key

This example connects a caller-supplied Claude Agent SDK (`>=0.3.273`) to a borrowed `@agen-ai/sandbox` instance. The SDK runs as trusted controller code. Its native Claude Code process and descendants run in the guest. The API-key call still returns a run synchronously.

```ts
import * as claude from '@anthropic-ai/claude-agent-sdk';
import { createSandboxClaudeRun } from './index.js';

const run = createSandboxClaudeRun(claude, sandbox, {
  credential: { kind: 'api_key', value: apiKey },
  guestExecutable: '/opt/agenai/native-harness/claude-tools',
  model: 'claude-sonnet-4-6',
  tools: ['Read', 'Write', 'Bash'],
  maxTurns: 8,
  prompt: 'Perform the admitted local scripted tool sequence.',
  signal: controller.signal,
});
try {
  for await (const message of run.messages) {
    // The caller owns consumption and any further controller effects.
    observe(message);
  }
  const nativeObservation = await run.settled;
  observe(nativeObservation);
} finally {
  await run.cleanup();
  // The original caller still owns final export and sandbox-owner destruction.
}
```

The executable must already exist at a canonical absolute path in the verified guest image. JavaScript and TypeScript extensions are rejected because the SDK treats them as controller launch configuration. The example never searches the controller PATH. The path above belongs to the scripted test image. Supply your own verified guest path when running the installed binary. Restricted HTTPS requires `api.anthropic.com:443`.

## What reaches the guest

| Facility | Behavior |
| --- | --- |
| Native built-ins and permissions | Claude Code keeps its default permission mode and native tools. `allowedTools` pre-approves the caller's duplicate-free subset of `Read`, `Write`, `Edit` and `Bash`. Other tools follow native permission handling. |
| Files and shell commands | Native children run in the guest. Stopping the workload covers its descendants. |
| Environment and working directory | The guest gets a private home, config and temporary directory. The working directory is `sandbox.workspace`. The only selected credential is `ANTHROPIC_API_KEY`. |
| Controller effects | Request fields for hooks, callbacks, custom tools and in-process MCP are rejected. |
| Guest integrations and persistence | Claude Code keeps its native defaults for settings, MCP, plugins, skills, instructions, session persistence, auto-memory, background tasks, telemetry and updates. Verify the image and workspace before use. |

The credential must be a plain object with exactly `kind: 'api_key'` and `value`. The key is preserved exactly. Supply a nonblank, well-formed Unicode string of at most 8,192 UTF-8 bytes without NUL, CR or LF. The trusted SDK, native process and Engine receive the secret. Code running as the guest user may also read it. JavaScript strings and environment copies have no zeroization guarantee. Keep messages and raw diagnostics private.

The example copies plain enumerable data properties synchronously. Unknown fields, accessors, symbols and hidden fields fail before SDK entry. The prompt's JSON string is limited to 32 KiB, the model to 128 ASCII identity characters and turns to 1–32. The spawn callback checks the guest command, working directory and supplied variables, and rejects competing bearer credentials. The installed SDK supplies its own arguments and additional variables such as `CLAUDE_AGENT_SDK_VERSION`.

## Streams, cancellation and cleanup

The facade returns synchronous Node streams while sandbox startup proceeds asynchronously. Both `write` and `end(payload)` enforce a shared 64 KiB buffered-input limit. The input high water mark is 8 KiB. The stdout high water mark is 16 KiB with at most one 64 KiB source chunk in progress. The bridge caps stdout at 8 MiB or 4,096 newline frames and stderr at 1 MiB. The sandbox also enforces its own limits. The stderr getter returns a copy. Keep the sole message reader active during cancellation. A second reader or concurrent pull rejects.

The bridge preserves numeric exits and supported signal receipts. A successful `kill('SIGTERM'|'SIGKILL')` acknowledges dispatch of whole-sandbox teardown. Physical cleanup can still be pending. An unavailable native exit produces an error with the unavailable receipt in `settled`. An already aborted signal produces an `AbortError` without exposing the caller's reason or entering the SDK. Later cancellation initiates whole-run cleanup immediately. The SDK's forwarded spawn signal retains its separate graceful-EOF meaning.

Query completion leaves the owner available for admitted artifact inspection. Early reader retirement or failure starts cleanup. Calling `cleanup()` closes the SDK query, stops the workload and joins the process pumps and reader. Retain the run for explicit retry on cleanup failure. The original owner still controls final export and storage destruction.

## Evidence

The isolated consumer tests use a memory backend. Rejection tests use an owned temporary directory with synthetic credentials and check that retired inputs cause no source reads. These tests have no real authentication or billing effects. [Recorded campaigns](../HANDOFF.md) cover Agent SDK 0.3.273 with Claude Code 2.1.273 on Linux x64, including scripted tools, key-based tasks and cancellation. The versions describe the evidence only.
