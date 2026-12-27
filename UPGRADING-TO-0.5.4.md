# Upgrading to 0.5.4

**Pending candidate.** Use a [built checkout](README.md#work-from-source) or matching local
archives for every direct and transitive `@agen-ai` dependency. After publication, upgrade the
installed family together and check the resolved versions. All seventeen packages keep Agent
Protocol V14, sandbox recovery v3 and the existing native SDK peer ranges.

Existing Codex hosts can keep their 0.5.3 configuration and native completion attachment.
Use the ordinary driver for individual options. Use the verified factory when work must stop
if the account, destination or approved model menu changes before dispatch.

## Check the SDK contract

Use a static named import even for the individual options. Older JavaScript drivers can ignore
unrecognized options. Stop if the import fails or the marker differs. This checks the SDK
contract. The provider detects the installed Codex capabilities at runtime.

```ts
import { CODEX_VERIFICATION_VERSION, createCodexProviderDriver } from '@agen-ai/provider-codex/node';

if (CODEX_VERIFICATION_VERSION !== 1) throw new Error('Codex verification v1 required');

const driver = createCodexProviderDriver({ apiKeyDelivery: 'stdio-only' });
```

These options belong on the driver. Keep them out of instance JSON.

| Option | Ordinary default | Opt-in behavior |
| --- | --- | --- |
| `credentialDiscovery` | `'ambient'` | `'declared-only'` skips Node searches of credential stores and configuration for masking. |
| `apiKeyDelivery` | `'environment-and-stdio'` | `'stdio-only'` supplies an explicit key through ephemeral native login without an environment copy. A harness login keeps its own store. |
| `turnSelectionEvidence` | `false` | `true` replaces the provider's native terminal attachment with a versioned selection report. |

Declared-only discovery **reduces masking coverage**. The guard covers the supplied key,
recognized credential variables in an explicit `env` and `extraSecretValues`. Codex can still
read its files and launch tools. The ordinary driver can still inherit the parent environment.
Pass a minimal environment, declare additional sensitive values and protect outputs, diagnostics
and stderr. See [masking limits](packages/provider-codex/README.md#limiting-credential-discovery).

With stdio-only delivery, omit `OPENAI_API_KEY`, `CODEX_API_KEY` and `CODEX_ACCESS_TOKEN`
from an explicit environment. The adapter strips inherited copies for an explicit key and
rejects duplicate key material in launch inputs. The ordinary driver still honors custom
destinations. Enabling all three switches on it leaves admission unchecked.

## Approve a session

`createVerifiedCodexProvider` enforces all three opt-ins, rejects conflicting options and adds
account and destination checks. Trust the executable, spawner, environment, Codex home,
project settings and host callbacks. A spawner can read stdin. A substituted binary can
misreport its configuration. Use an isolated, controlled home with one writer and keep it
fixed for the instance. Supply absolute `binaryPath`, `homePath`, `catalogWorkingDirectory`
and an explicit `env`. Use the session's real directory for the catalog because Agent Host
reads the instance catalog separately when opening.

Each verified app-server must report `codexHome` during initialization. The reported and
configured paths must resolve to the same approved directory before login or thread work.
A missing field, an unreadable directory or a redirected home stops verification. Keep the
home under one writer, including during process replacement.

Choose the route before creating the instance.

- **ChatGPT** uses `credentials: 'harness-login'`. Codex must report the user ID and
  `workspaceRouting.chatgptAccountId` with supported routing at `https://chatgpt.com`.
  A plan label, a stored API key or a missing workspace cannot establish this identity.
  The host must know whose login it approved in that home. Discovery keeps these IDs private.
- **Explicit key** uses `credentials: { apiKey }`. Each process must report the built-in
  OpenAI provider, the exact `https://api.openai.com/v1` destination and ephemeral login
  configuration before the key is sent. The provider checks the destination again and
  confirms the API-key method after login. The host owns key identity and rotation.

Avoid proxies, custom providers, profiles and conflicting endpoint overrides. Missing or
contradictory native evidence stops verification. A successful login cannot establish API
entitlement, the paying organization or the eventual bill.

This sketch shows one session. Your application supplies trusted launch settings, the task,
consent UI, request handler and journal callback. `readAuthority(instanceId)` synchronously returns a non-secret, never-reused
revision covering the launch inputs, destination and credential version, or `null` on
revocation. Rotate the revision when any of these change and create a new instance.
`approve` returns a choice and expiry only after consent. Offer concrete `optionId` values
from the model and its own `reasoning_effort` entry in `dependentOptions`. Exclude
`codex-default` from both lists.

```ts
import { realpath } from 'node:fs/promises';
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import {
  CODEX_VERIFICATION_VERSION, createVerifiedCodexProvider, type CodexApproval,
} from '@agen-ai/provider-codex/node';

if (CODEX_VERIFICATION_VERSION !== 1) throw new Error('Codex verification v1 required');

const cwd = await realpath(projectDirectory);
const instanceId = parseAgentInstanceId('codex');
const sessionId = parseAgentSessionId(crypto.randomUUID());
let approval: CodexApproval | null = null;
const verified = createVerifiedCodexProvider({
  binaryPath, homePath, env, catalogWorkingDirectory: cwd, credentials,
  readAuthority,
  readApproval(scope) {
    return scope.instanceId === instanceId && scope.sessionId === sessionId &&
      scope.workingDirectory === cwd ? approval : null;
  },
});
const host = await createAgentHost({
  drivers: [verified.driver],
  instances: [{ providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
});
try {
  const found = await verified.discover({ instanceId, workingDirectory: cwd });
  if (found.kind !== 'verified') throw new Error(found.reason);
  const choice = await approve({ instanceId, sessionId, cwd, route: found.route, catalog: found.catalog });
  if (!choice) throw new Error('Session declined');
  const { model, reasoningEffort, expiresAtMs } = choice;
  approval = { binding: found.binding, model, reasoningEffort, expiresAtMs };
  const session = await host.openSession({
    instanceId, sessionId, cwd, configuration: { model, reasoning_effort: reasoningEffort },
  });
  try {
    await session.run(task, { onOutput: capture, onRequest: handleNativeRequest });
  } finally {
    await session.close();
  }
} finally {
  approval = null;
  await host.dispose();
}
```

Materialize the driver before discovery, either through Agent Host as above or with
`await verified.driver.materialize(definition)`. Direct callers own `instance.dispose()`.
Use the same instance for the session. Discovery checks the account on both
sides of a fresh, bounded catalog read. A readiness result or `listConfiguration` alone
cannot authorize a task. On `unavailable`, stop and review the reason. For example,
`identity_unavailable` can mean missing workspace evidence, `route_unverified` a rejected
destination and `catalog_incomplete` an ambiguous or incomplete menu.

Keep the binding in memory. `readApproval` must synchronously return that exact binding,
pair and unchanged expiry in Unix milliseconds for this scope, or `null` to revoke.
Claiming consumes the binding even if opening later fails. Rediscover and approve again
for a new opening, resume or branch. Never serialize the binding or reuse the latest
discovery across sessions.

The executing connection checks the account, route and menu again before sending work.
A detected change before dispatch prevents the task write. Checks cannot exclude a change
between native calls or undo submitted work. Preserve native approval prompts and retain
cleanup handles until cleanup succeeds. On `AgentHostCleanupError`, keep the error and use
its `retryCleanup()` for outstanding cleanup. Never replay a task or fall back to ordinary
admission automatically.

An accepted interrupt can precede the native terminal. If the connection is replaced
before that terminal arrives, its approval is retired. Reconcile the task and use fresh
discovery and approval before submitting new work. Recovery notifications can invalidate
an active admission, even when their sensitive values are withheld from the warning.

Pending refusals and interruption remain available during a recheck. Wait for a successful
check before approving a pending action. Canceling the check after it starts retires the
binding. A verified steer requires matching active settings and no reroutes. If those
facts are missing or disagree, do not resubmit the input automatically.

A provider or directory change on the bound thread requires fresh approval. A verified
start cannot add input to a running native turn. Reconcile any work already in progress
at resume. Manual compaction requires a loaded, explicitly idle thread with the approved
model and effort through dispatch.

## Read a saved terminal

Have `capture` retain the full `onOutput` record when `output.kind === 'event'` and
`output.event.type === 'turn.completed'`. The `onEvent` callback omits evidence. Store the
original approved pair and expected session, turn and provider references independently.
Keep this journal private and authenticate it before replay. Exclude credentials, account
identifiers, authority revisions and the in-memory binding.

```ts
import { CODEX_TURN_SELECTION_SOURCE, parseCodexTurnSelection } from '@agen-ai/provider-codex';

if (output.evidence?.source !== CODEX_TURN_SELECTION_SOURCE) throw new Error('Selection absent');
const report = parseCodexTurnSelection(output.evidence);
```

The portable root needs no CLI or login. The parser checks the entire `provider_event`
attachment with source `codex.turn_selection.v1` and throws `TypeError` on malformed data.
It cannot authenticate the journal or correlate the outer event for you. Keep the legacy
`turn/completed` reader for older records.

- `reported` includes the outgoing `requested` pair and `observed` settings from a
  `settings_update` or an `active_thread_read` without history. A single differing
  observation remains a reported mismatch. A null effort stays unknown.
- `conflict` means native settings disagree. `unavailable` covers missing settings,
  ambiguous attribution, protected data or limits. Either can omit context.
- `admission` can be `unchecked`, `checked_before_send` or `invalidated`. The ordered
  `reroutes` describe native changes for this turn. Neither field proves hidden backend
  routing. The selection describes the primary turn only.

For a strict evaluation require one successful terminal, successful cleanup and matching
SDK session and turn IDs. Require a `reported` result with `checked_before_send`, no reroutes,
the expected `observed.modelProvider`, and exact equality of the approved, requested and
observed model and effort. Match `report.threadId` and `report.turnId` to
`event.providerRefs.conversationId` and `event.providerRefs.turnId` respectively.
Send missing evidence and every discrepancy for review even if the turn completed.

## Verify the candidate

Run `pnpm test:external-consumer --output <fresh-directory>` from the built checkout. Keep the
archives in its `packs` directory for subsequent checks. With those archives and a
scripted peer, check the ordinary terminal, change the approved ChatGPT workspace under
the same plan and count zero task writes. Restore it, obtain a fresh approval, run a new
turn and parse the saved terminal offline. Also check rejection of an unapproved destination
before key delivery. Record installed harness checks separately for each route and archive
set. A scripted result alone cannot qualify a live account or backend.

To roll back, explicitly disable the new workflow and restore the complete previous package
set. Preserve the v1 reader for existing journals. For earlier authentication and sandbox
changes, see [Upgrading to 0.5.3](UPGRADING-TO-0.5.3.md).
