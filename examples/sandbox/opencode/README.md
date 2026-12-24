# OpenCode CLI with an explicit provider API key

[`reserveSandboxOpenCode`](index.ts) runs the installed OpenCode CLI in standalone JSON mode.
Select a key for the intended provider and check its usage terms before running a task.

| Goal | Route |
| --- | --- |
| Use Anthropic Messages | Pass an Anthropic key to the synchronous recipe below. |
| Choose a provider, plugin and model | Pass the integration's API key to the [configured recipe](#select-a-provider-and-model). |
| Sign in to an account | Use [local native sign-in](../../../docs/harnesses/opencode.md) for that integration. Guest account reuse is [unavailable](../native-auth/README.md#other-providers). |

**Migrating an older example.** Remove `auth_export`, `path`, `credentialId` and the
`caller_quiescent` or `access_token_only` lineage. The recipe refuses OAuth exports before opening
a source file or reserving a process. Leave original accounts untouched. Delete only exported
copies you own after their users have stopped. Use the integration's account controls for
revocation. Never supply an OAuth token as the API key.

## Prepare and run

Before construction, the caller must independently verify its immutable prepared image,
Linux platform and complete native dependency closure. Install the
executable at `/opt/agenai/native/opencode`, use workspace `/workspace/work`,
and start with a fresh private ephemeral `/home/sandbox`. The abstract `Sandbox` handle has no
image attestation API, so accepting this recipe does not perform those checks. No installer,
model catalog download or credential discovery runs here.

```ts
import { reserveSandboxOpenCode } from './opencode/index.js';
import { runSandboxCli, SandboxCliRunError } from './credentials/index.js';

// `sandbox` is a caller-owned ready sandbox whose prepared tuple was verified before start.
// `selectedKey` is explicitly supplied by the caller. `task` is bounded nonsecret text.
try {
  const selected = reserveSandboxOpenCode(sandbox, {
    credential: { kind: 'api_key', value: selectedKey },
    guestExecutable: '/opt/agenai/native/opencode',
    task,
  });
  const observation = await runSandboxCli(selected.reservation, { stdin: 'none', signal });
  // The returned leader receipt and output byte counts do not establish auth or task success.
  // The runner has stopped the whole sandbox. Export selected artifacts and verify expected bytes.
  await exportAndVerifyExpectedArtifacts(sandbox);
} catch (error) {
  if (error instanceof SandboxCliRunError) await error.retryCleanup();
  throw error;
} finally {
  await sandbox.stop();
  await sandbox.destroy();
}
```

`exportAndVerifyExpectedArtifacts` is the caller's own explicit artifact selection and
verification, using `sandbox.exportTree` or the [stopped-tree directory helper](../filesystem.ts).
Retry any failed stop or destruction with the original sandbox owner. The shared
runner closes stdin, consumes stdout and stderr once under fixed byte/event bounds, retains the
original leader receipt (including nonzero exits), and discards raw output. It does not parse
native events into an authentication assertion. Callers needing sensitive native events can own
the reserved streams directly, with one reader and the same stop/export/destruction obligations.

The task is exactly one argv element after `run --standalone --format json --model
anthropic/claude-haiku-4-5-20251001 --agent build --auto --`. The `--` delimiter makes it the
run message, so option-shaped text such as `--model=…` or `--server=…` cannot select a native
flag. Native tools run inside the sandbox. The `--auto` flag grants no host access. Do not place secrets in the task,
workspace, image or output artifact.

For the original key-only call, only the supplied key enters `ANTHROPIC_API_KEY`. The replacement environment fixes fresh XDG
roots and `OPENCODE_DB=$HOME/data/opencode/opencode.db` under the guest HOME. Updates, model fetching, project configuration, Claude Code imports,
free models, file watching, warming, snapshots, automatic compaction and the browser plugin keep
their native defaults, and no provider policy narrows which providers it may use. Nonsecret
`OPENCODE_CONFIG_CONTENT` selects the model, the `build` agent and
`providers.anthropic.settings.baseURL` `https://api.anthropic.com/v1`.
It contains no auth/key field. System provider configuration, plugins, MCP or skills in the
prepared image take effect natively. Exclude all workspace `.env` files, saved accounts and legacy state.
Saved native accounts take precedence over environment connections, so a fresh home and DB
are part of the route contract. Do not mount or copy the host V2 SQLite database.

Runtime generation selects `https://api.anthropic.com:443/v1/messages`, the only endpoint the
native campaign needed. The caller separately prepares its explicit networking policy and
spend bounds. Missing credentials, unavailable
models or denied destinations are failed/unavailable inputs, with no model or credential fallback.

## Select a provider and model

Use this asynchronous call inside the same cleanup block as above. Choose the exact native
integration ID and full `provider/model` name. Supply the HTTPS origins required by that
integration. Restricted HTTPS must admit them all before reservation. Plugins keep their
native endpoint selection. The recipe provides no fallback if key authentication is unsupported.

```ts
const selected = await reserveSandboxOpenCode(sandbox, {
  guestExecutable: '/opt/agenai/native/opencode', task,
  selection: {
    provider: 'openai', model: 'openai/gpt-5.4',
    httpsDestinations: ['https://api.openai.com'],
  },
  preparation: { bootstrapExecutable: '/opt/agenai/bin/agenai-credential-bootstrap', preparationTimeoutMs: 10_000 },
  credential: { kind: 'api_key', value: selectedOpenAIKey },
  signal,
});
```

The configured recipe encodes exactly one key in memory for the native importer. It sets
no API-key environment variables and reads no host credential file.

Prepare the public credential bootstrap and copy `guest/launch-opencode.sh` to
`/opt/agenai/examples/opencode/launch-opencode.sh`. The image also needs `/bin/sh` and GNU
`/usr/bin/timeout`. The same owned process privately receives `auth-export.json`, imports it with
`auth import --standalone` into a fresh `$HOME/.agenai-credentials/opencode.db`, removes the export,
then executes the task. Import output is discarded and import failure has a content-free error before
inference. The preparation timeout bounds file delivery and separately bounds native import, followed
by at most one second of termination grace. No existing database is accepted. The original sandbox
owner still owns cancellation, every subprocess and cleanup.

Code running as the harness user may read the key. Use trusted images, tasks, plugins and
workspace contents. Give each parallel job its own private home and fresh database.
Keep the home and database out of exports and destroy them with the guest. Supply a new
key explicitly if the old one expires.

The [historical API-key results](../HANDOFF.md#authentication-parity-native-campaigns-2026-10-28)
cover OpenCode `2.1.2` with Anthropic and OpenAI on Linux x64 and Docker Desktop native arm64.
Recheck other combinations separately. A successful free model request alone does not prove
the selected integration authenticated.
