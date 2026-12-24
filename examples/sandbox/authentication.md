# Choose how a sandbox signs in

| What you need | Route | Who signs in and pays | State and concurrency |
| --- | --- | --- | --- |
| Use the harness on the same machine | [Local host](../../docs/getting-started.md#3-sign-in) | The user signs in through the harness. Its selected account and provider terms apply. | Native storage and renewal. Follow that harness's limits. |
| Check ChatGPT sign-in across fresh Linux x64 Docker guests | [Codex device example](native-auth/README.md) | The account owner approves one fresh device login. Work can use their plan allowance. | One private account volume. Codex manages renewal. One active owner per account, including during verification and cleanup. |
| Run an isolated task with a key | [Claude](claude/README.md), [Codex](codex/README.md), [Cursor CLI](cursor/README.md), [Grok](grok/README.md), [OpenCode](opencode/README.md) | The caller supplies a key for this task. Check the associated account, billing and rate limits. | Each sandbox starts clean. The caller manages key rotation and task concurrency. |

These are separate choices. A missing login never selects a key automatically. A successful sign-in
does not establish billing, available models or permission to run a particular workload.
Use trusted images, projects, plugins, tools and harnesses. Code running as the harness user and
the Docker administrator may see credentials. Never share one account across users.

## Sign in once and exercise two guests

Follow [image and fixture preparation](native-auth/README.md#prepare-the-images) in an installed
consumer. This single-user qualification runs a fixed prompt on a local rootful Linux x64 Engine.
Use a private terminal. Run each command separately and stop on unexpected results.

```sh
CLI=platform-dist/examples/sandbox/native-auth/cli.js
node "$CLI" fixture.json create
node "$CLI" fixture.json login
node "$CLI" fixture.json inspect
node "$CLI" fixture.json work
node "$CLI" fixture.json verify
node "$CLI" fixture.json work
node "$CLI" fixture.json logout
node "$CLI" fixture.json remove
node "$CLI" fixture.json work
```

Approve the device challenge on OpenAI's site. Expect `ready` on inspection. Each invocation
restarts the controller. Both work calls before logout should complete in separate guests.
Verification requests a native refresh and checks identity and file replacement. It cannot tell
which tokens changed. Logout asks Codex to sign out. Removal purges the local account and the last
call should report `sign_in_required` before inference. For `busy`, failed logout or interruption,
follow [account recovery](native-auth/README.md#run-one-operation-per-process). Keep the private
journal and images until removal succeeds. Never mount a home or put a login in a build context.

The device example is a qualification tool. Reusable guest login remains unavailable for the other
four harnesses and unverified on Docker Desktop. Use the local harness or a supported explicit key.

## Use a key for one task

From this example directory, with a [prepared Codex CLI sandbox](codex/README.md), a ready borrowed
`sandbox` and a key obtained from the application's secret manager, reserve and run one task.

```ts
import { reserveSandboxCodex } from './codex/index.js';
import { runSandboxCli } from './credentials/index.js';

const { reservation } = await reserveSandboxCodex(sandbox, {
  guestExecutable: '/opt/agenai/native/codex',
  credential: { kind: 'api_key', value: openaiApiKey },
});
const result = await runSandboxCli(reservation, {
  stdin: { kind: 'utf8', text: 'Reply with OK.' },
});
```

The runner stops compute and returns a process receipt. The original owner must still destroy
storage. See [cleanup and retries](credentials/README.md) before handling a failed stop. Never
serialize the key, native environment or challenge. Do not retry a task just because cleanup failed.

## Migrate copied recipes

Replace copied example code and its matching dependencies together. Existing installations keep
their old behavior until their owners adopt these changes. The following inputs are retired even
for a valid, unexpired session. Omit `lineage` (both `access_token_only` and `caller_quiescent`),
the account file path and any refresh metadata.

| Old input | Action |
| --- | --- |
| Claude `oauth_token` or `auth_json` | Use native local Claude sign-in or the example's explicit Anthropic `api_key`. |
| Codex `auth_json` | Start a new device login using the dedicated example above or select an OpenAI `api_key` for CLI exec. |
| Cursor `auth_token` or `auth_json` | Use a Cursor user `api_key` for the CLI. Keep local Cursor SDK browser login in its own store. |
| Grok `auth_json` or catalog `GROK_AUTH_PATH` | Use an xAI `api_key` for the task recipe. The live first-party account catalog is unavailable. Its offline fixtures remain usable. |
| OpenCode `auth_export` and `credentialId` | Sign in locally through the selected integration or supply its supported `api_key`. Keep the provider, model, destinations and key preparation settings for a configured task. |

Do not relabel a token as an API key. Stop old workloads first. Leave the original login untouched.
Remove only copies and volumes you independently own after confirming their identity and quiescence.
If a credential may have been exposed, revoke it with the vendor and sign in again. Deleting a local
copy alone cannot revoke remote access. The generic `@agen-ai/sandbox/node` file helpers remain
available for caller-authorized files and do not enforce provider-specific authentication policy.
