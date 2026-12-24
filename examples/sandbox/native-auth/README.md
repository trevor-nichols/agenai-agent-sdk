# Qualify native sign-in in fresh Linux guests

This is a single-user qualification program. It exercises an installed Codex binary and a fixed smoke prompt. Only the guest sees the native credential file. Your application sees a temporary challenge, an opaque identity check and a completion or failure outcome. Never pass a host login, token, API key, custom endpoint, project or prompt to this example. The device sign-in must be enabled on the selected account.

**Trust requirement.** Use your own rootful Linux x64 Engine, a trusted image, trusted harness and a private local directory. A Docker administrator or program running as the harness user can read the account. Do not run untrusted tasks or share a login across users. A successful task may consume plan usage. Keep the network and VPN configuration stable during a lease.

## Prepare the images

Install the matching local SDK archives including `@agen-ai/provider-codex`, `@agen-ai/sandbox` and `@agen-ai/sandbox-docker`. Run the following commands from an installed ESM consumer. Use a clean Docker configuration directory and an empty builder home. Work in a new private directory and set `BASE` to the exact local ID of an approved Linux amd64 image with Node 22 or newer at `/usr/local/bin/node`, a CA bundle, GNU coreutils and `/bin/sh`. The image may contain only the environment settings documented in [the Docker package](../../../packages/sandbox-docker/README.md). Keep the shared base free of Codex. Only the workload image receives the executable.

```sh
umask 077
mkdir -m 700 docker-config builder-home context state spill
export DOCKER_CONFIG="$PWD/docker-config"
export DOCKER_HOST=unix:///var/run/docker.sock
export BASE
node --input-type=module <<'JS'
import { prepareCodexGuest } from '@agen-ai/provider-codex/node'
import { prepareDockerSandboxEgressHelpers } from '@agen-ai/sandbox-docker/node'
await prepareCodexGuest('context/guest')
await prepareDockerSandboxEgressHelpers({
  directory: process.cwd() + '/helper',
  baseImageDigest: process.env.BASE,
  user: { uid: 65534, gid: 65534 },
})
JS
cp -L "$(command -v codex)" context/codex
chmod 755 context/guest context/codex
chmod 444 context/guest/* helper/runtime/package.json helper/runtime/*/*.js
printf 'FROM %s\nCOPY guest/ /opt/agenai/codex/\nCOPY codex /usr/local/bin/codex\n' "$BASE" > context/Dockerfile
HOME="$PWD/builder-home" DOCKER_BUILDKIT=0 docker build --pull=false --network=none --iidfile=workload.id context
HOME="$PWD/builder-home" DOCKER_BUILDKIT=0 docker build --pull=false --network=none --iidfile=helper.id helper
```

The copy step requires the native Linux executable. If `codex` is a package-manager launcher, install the complete vendor distribution in the workload image instead. Never add a home directory to either build context. Use the Docker package guidance for builders that require a repository digest. The images are local, borrowed resources. Keep the original images and directory until the account is removed.

## Run one operation per process

Create a local configuration once. Replace the owner and trust boundary with stable application-controlled values. The example allows only `auth.openai.com:443` and `chatgpt.com:443` through the restricted HTTPS relay. Only the user's browser opens the verification page.

```sh
cat > fixture.json <<EOF
{
  "directory": "$PWD/state",
  "spillDirectory": "$PWD/spill",
  "imageDigest": "$(cat workload.id)",
  "helperDigest": "$(cat helper.id)",
  "owner": "local-owner",
  "trustBoundary": "private-smoke",
  "ipExecutable": {
    "path": "$(realpath "$(command -v ip)")",
    "sha256": "$(sha256sum "$(command -v ip)" | cut -d' ' -f1)"
  }
}
EOF
```

Use the compiled `native-auth/cli.js`. In the installed sandbox-platform proof set `CLI=platform-dist/examples/sandbox/native-auth/cli.js`. Run these **individually** and check each result before continuing. Stop on failure. Do not redirect or record the terminal during login.

```sh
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

`create` saves a new pending reference in the private directory. `login` requires a private terminal with an alternate screen and at least 48 columns by four rows. Complete the challenge on OpenAI's site. Ctrl+C requests cancellation. `inspect` should report `ready`. Each `work` should complete one minimal turn with a fresh home and workspace. The final `work` must fail with `sign_in_required` before dispatch. `verify` requests a managed refresh and rechecks identity. An unchanged file fails this check. Observed file replacement alone cannot establish which fields changed. No credential contents are examined.

A `busy` account already has an owner. Wait for it to settle. After a controller crash, use `inspect`, then `reconcile` for `needs_reconciliation`. Reconciliation never starts a task. A `needs_verification` account requires an explicit identity check. If the original account cannot be verified, purge it with `remove`. Use a fresh private directory for another login. Do not delete the journal manually. If `logout` fails, keep work disabled and use `remove` after reconciliation. Remote revocation is separate from confirmed local removal. For an actual application, use `qualifyCodexAccount` with a private display that clears on abort, and authorize access to the reference in your application.

## Linux evidence

The Linux x64 device test with Codex 0.180.0 and Docker Engine 29.1.3 completed one real sign-in. Task A, an explicit native refresh request and task B each ran in a separate application process and guest. The user and workspace matched. The file was replaced during the refresh operation, and the next guest completed the fixed prompt. This is evidence of a persisted update. The native account response does not independently confirm OAuth token rotation. Logout succeeded, local removal was confirmed, and task C returned `sign_in_required`. No test authorized multiple writers on one account. The versions identify this observation only.

## Other providers

| Route | Qualification limit |
| --- | --- |
| Claude Code subscription, Console or SSO | Local selection is available. A guest URL and return-code prompt do not establish an isolated reusable account with a stable identity. |
| Grok Build device login | The native store also holds unrelated state. Require an isolated account layout and verified identity. |
| Cursor | The SDK and CLI use separate stores. Never move a browser-created SDK credential to a CLI guest. |
| OpenCode | Method discovery is integration-specific. The observed database includes history and permissions. Do not retain it across guests. |

Use the existing local native sign-in or documented explicit key route where available. The SDK never falls back from this example to a different credential.
