# Codex native CLI sandbox example

| Goal | Choose | Billing and state |
| --- | --- | --- |
| Run your task through Codex CLI `exec` | Call `reserveSandboxCodex` with `{ kind: 'api_key', value: selectedKey }` | Uses the selected OpenAI API key. Each invocation gets a fresh home and an ephemeral credential store. |
| Try ChatGPT device sign-in | Follow the [separate native account example](../native-auth/README.md) | Requires user interaction and may use plan quota. The Linux x64 proof retained the guest account across sequential fixed smoke tasks with one active owner. |
| Keep working on your local machine | Use [local Codex sign-in](../../../docs/harnesses/codex.md) | The local harness manages its own account. |

## Upgrade a copied recipe

Remove `auth_json`, both `caller_quiescent` and `access_token_only` lineages, the host path, `bootstrapExecutable` and `preparationTimeoutMs`. Dynamic calls with either obsolete route fail before a file read or process reservation. Leave the original host login untouched. Remove only disposable copies you own. Use the provider's account controls for remote revocation.

For arbitrary CLI tasks, supply a real API key through the key route. Never relabel a session token as a key. To test account persistence, start fresh with the device flow above. It has its own guest, identity checks, logout and removal. This CLI reservation does not accept an account reference or switch billing sources after failure.

## Prepare a trusted guest

Verify the Linux image, installed CLI, launcher dependencies and architecture before borrowing a sandbox. Use the canonical absolute guest executable path. Start with an empty private home at `/home/sandbox`. The recipe sets `CODEX_HOME` to this existing directory and supplies the key only as `CODEX_API_KEY`. It sets PATH, HOME, TMPDIR and locale directly. Restricted HTTPS must allow `api.openai.com:443` and adds the relay variables. The controller's environment and configuration stay outside the guest.

The CLI runs with `--ask-for-approval never`, `--sandbox danger-full-access`, model `gpt-6-luna`, low reasoning effort, JSON output and a prompt on stdin. The outer sandbox provides containment. Native configuration, instructions, plugins, MCP definitions, hooks and skills in the image or workspace can affect execution. Use only trusted inputs. The Engine and code running as the guest user can read the key. Keep diagnostic output and exported files private until checked.

## Run and clean up one task

Supply the verified image, a finite execution policy, resource limits, deadlines and the required network destinations in the backend request. The following caller imports known inputs, starts the CLI, stops its descendants, exports one artifact and releases the owner's storage. If the optional signal is already aborted, reservation rejects with an `AbortError` and keeps the caller's reason private. Pass the signal to `runSandboxCli` for cancellation after reservation.

```ts
import { SandboxCleanupError, type SandboxBackend, type SandboxRequestInput, type SandboxTreeSource } from '@agen-ai/sandbox';
import { reserveSandboxCodex, type SandboxCodexCredential } from './index.js';
import { runSandboxCli, SandboxCliRunError } from '../credentials/index.js';
import { collectSandboxFiles } from '../collect.js';

async function runPreparedCodex(input: {
  backend: SandboxBackend;
  request: SandboxRequestInput;
  entries: SandboxTreeSource;
  credential: SandboxCodexCredential;
  guestExecutable: string;
  signal: AbortSignal;
}) {
  const owner = input.backend.reserve(input.request, { kind: 'in_process' });
  let observed;
  try {
    const sandbox = await owner.start({ signal: input.signal });
    await sandbox.importTree(input.entries, { signal: input.signal });
    const launch = await reserveSandboxCodex(sandbox, {
      guestExecutable: input.guestExecutable,
      credential: input.credential,
      signal: input.signal,
    });
    const result = await runSandboxCli(launch.reservation, {
      stdin: { kind: 'utf8', text: 'Read input.txt and write its uppercase contents to result.txt using guest tools.' },
      signal: input.signal,
    });
    // Native descendants have stopped. Check the bytes against the known expected task effect.
    const files = await collectSandboxFiles(sandbox, ['result.txt'], 64 * 1024);
    observed = { kind: 'observed' as const, preflight: launch.preflight, result, files };
  } catch (error) {
    if (error instanceof SandboxCleanupError
      || (error instanceof SandboxCliRunError && error.cleanupFailure !== undefined)) {
      // Return the exact cleanup obligations to the caller; do not replay the task.
      return { kind: 'cleanup_pending' as const, error, owner };
    }
    await owner.destroy();
    throw error;
  }
  await owner.destroy();
  return observed;
}
```

Keep the sole reader in `runSandboxCli` active during cancellation. If the result is `cleanup_pending`, retain the owner and error, await `error.retryCleanup()` and then `owner.destroy()`. Never replay a task to finish cleanup. The runner discards diagnostics and returns the original leader receipt. Check the artifact before inferring task success. To read native JSONL directly, own `launch.reservation.start()`, both output drains and the same stop, export and destruction sequence.

Preflight describes the selected model, native destination and required HTTPS destination without including the key. Its qualification labels refer to [recorded Linux x64 and native arm64 Docker Desktop API-key tests](../HANDOFF.md) with Codex 0.163.0. The CLI reports its own version. Those observations do not validate a new image, a new key or device sign-in.
