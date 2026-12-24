# Cursor CLI with a user API key

[`reserveSandboxCursor`](index.ts) runs the installed Cursor CLI in headless stream-JSON mode.
Choose a Cursor **user API key** and one explicit model ID available to that user. Empty, `auto`
and malformed model IDs fail before reservation. The CLI exchanges the supplied key. Check the
account's usage terms and set spend limits before starting a task.

| Goal | Route |
| --- | --- |
| Run the CLI in a fresh guest | Pass `credential: { kind: 'api_key', value: selectedUserApiKey }` as shown below. |
| Sign in locally | Follow the [Cursor harness guide](../../../docs/harnesses/cursor.md). The SDK browser flow and CLI use separate credential stores. |
| Reuse a signed-in CLI across guests | [Unavailable](../native-auth/README.md#other-providers). Keep the account local. |

**Migrating an older example.** Remove `auth_token`, `auth_json`, the file path, `lineage` and
credential bootstrap options. The recipe refuses saved credentials before opening a file or
reserving a process. Never pass a saved token or a key from the SDK store as the user API key.
Leave original credentials alone. Remove only copies you own after their users have stopped.
Use Cursor's account controls to revoke past access.

## Prepare and run

Before construction, independently verify the caller's immutable prepared image, Linux
platform and complete Cursor bundle (including Node/native assets).
Place the launcher at `/opt/agenai/native/cursor-agent`, use `/workspace/work`, and supply a fresh
private ephemeral `/home/sandbox`. This example borrows an abstract `Sandbox`, which cannot
attest the image or native tuple. Its fixed `preflight` declares the selected route and historical
qualification labels. It never reports the key, task, host source path or caller model text.
The historical run used Cursor CLI `2026.10.22-27dcf5f`. Recheck your own image and account.

```ts
import { reserveSandboxCursor } from './cursor/index.js';
import { runSandboxCli, SandboxCliRunError } from './credentials/index.js';

// All inputs and prepared image/tuple selection belong to the caller.
try {
  const selected = reserveSandboxCursor(sandbox, {
    credential: { kind: 'api_key', value: selectedUserApiKey },
    guestExecutable: '/opt/agenai/native/cursor-agent',
    model: selectedAccountModelId,
    task: nonsecretTask,
    signal,
  });
  const observation = await runSandboxCli(selected.reservation, { stdin: 'none', signal });
  // Whole-sandbox stop has settled. Independently inspect the expected exported task artifact.
  await exportAndVerifyExpectedArtifacts(sandbox);
} catch (error) {
  if (error instanceof SandboxCliRunError) await error.retryCleanup();
  throw error;
} finally {
  await sandbox.stop();
  await sandbox.destroy();
}
```

`exportAndVerifyExpectedArtifacts` denotes caller-owned explicit export and byte verification
through `sandbox.exportTree` or the [stopped-tree directory helper](../filesystem.ts).
Retain the original owner for any failed stop/destruction. The shared runner sends EOF, owns
one reader per native output stream, bounds and discards raw output, preserves the original
leader exit receipt and stops the whole sandbox. Exit code, stdout bytes or an empty stderr
alone never establish authentication, model entitlement or task success. If the caller needs
native events, it may consume the reserved streams itself under the same bounded single-reader
and cleanup contract. Those events are sensitive and do not belong in reports.

The argv is `agent --print --force --trust --output-format stream-json --model <selected-model>
-- <task>`. Cursor's updater and project configuration keep their native defaults. Each value is a distinct native
argument. The explicit `agent` command and `--` keep the task a
prompt operand. Option-shaped text such as `--model=auto` or a subcommand name such as `login`
cannot select a native flag or command. `--force` permits native guest tools within the caller's
sandbox. It grants no host filesystem callbacks. The task must contain no secret.

The only secret destination is `CURSOR_API_KEY`. The replacement environment fixes
`AGENT_CLI_CREDENTIAL_STORE=memory`, `CURSOR_CONFIG_DIR=$HOME/cursor/config`,
`CURSOR_DATA_DIR=$HOME/cursor/data` under the guest HOME, fresh XDG roots, and
`CURSOR_API_ENDPOINT=https://api2.cursor.sh`. No argv secret, host dotenv, service-account document or endpoint override is accepted.
The empty in-memory store avoids reusing native persisted refresh state. Home/config/data must
remain outside workspace exports. Use separate fresh homes for parallel jobs. Code running as
the CLI user can read the key. Run only trusted code, stop the whole sandbox and destroy its
storage after each job. Supply a valid replacement key explicitly if the old one expires.

The selected user-key exchange is
`https://api2.cursor.sh:443/auth/exchange_user_api_key`. The declared HTTPS/443 hosts are
`api.cursor.com`, `api2.cursor.sh`, `api5.cursor.sh`, `agent.api5.cursor.sh`, `agentn.api5.cursor.sh`,
`agent.us.api5.cursor.sh`, `agentn.us.api5.cursor.sh`, `agent.global.api5.cursor.sh` and
`agentn.global.api5.cursor.sh`. The native campaign observed this set as sufficient for a CLI file
task. MCP servers configured on the Cursor account (for example Slack or Notion) are separate
destinations. Restricted HTTPS refuses them unless the caller admits them.
Configure the sandbox network policy separately. These declarations alone grant no access.
A denied destination stays a failed attempt requiring evidence and an intentional policy revision.

The [historical API-key record](../HANDOFF.md#credential-reuse-native-campaigns-2026-10-28)
covers normal file tasks and cancellation with `grok-4.7-medium` on Linux x64 and Docker Desktop
native arm64. Other combinations need separate verification. The recipe makes no claim about
Cursor SDK tasks, service accounts or persistent CLI sign-in.
