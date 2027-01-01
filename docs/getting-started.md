# Getting started

This guide takes you from an empty directory to a completed turn in a real coding harness. You will:

1. run the SDK's session example offline, to see what a session sends back and how a host answers it;
2. install a harness with its vendor's installer, and the provider package for it;
3. sign in, either with an API key or with the harness's own login;
4. run a turn through `@agen-ai/agent-host`, answer an approval, resume the session and clean up.

The five native providers are `@agen-ai/provider-codex`, `@agen-ai/provider-grok-build`,
`@agen-ai/provider-opencode`, `@agen-ai/provider-cursor` and `@agen-ai/provider-claude-code`. Each runs its
harness as the vendor ships it and only translates what the harness does into Agent Protocol events. The examples
below use Codex; the [harness guides](harnesses/) give the same steps for the others, and the
[capability matrix](provider-capabilities.md) compares them.

You need Node.js 22 or newer (22.13 or newer for Cursor) on macOS or Linux, and pnpm for the repository steps.
Windows is not supported.

## 1. See a session offline

This step runs from a clone of this repository, which builds the packages itself:

```sh
pnpm install
pnpm build
pnpm examples:local
```

`pnpm examples:local` runs [`examples/local-command.ts`](../examples/local-command.ts). It starts a small
scripted ACP agent ([`examples/fixtures/credentialless-peer.mjs`](../examples/fixtures/credentialless-peer.mjs))
through `@agen-ai/provider-acp` and hands it to `runExampleSession` in
[`examples/run-session.ts`](../examples/run-session.ts). No harness, account or key is involved.

`run-session.ts` is the smallest complete session loop on the provider registry, and every host does the same
things in the same order:

- It creates a registry with one driver and one instance, and opens a session in a working directory. The
  session's opaque binding (`onBindingCreated`) is what an application stores to resume the session later.
- It starts one turn and reads `execution.outputs` in order. Each output is written as one JSON line, and the loop
  waits until the write is acknowledged before it reads the next one, so a slow consumer slows the harness down
  instead of buffering without bound.
- When a `request.opened` event arrives, it answers from a separate task, so the reader keeps reading while the
  application decides. The answer observes the turn's signal and is delivered with `execution.resolveRequest`.
  `approveSyntheticRequest` picks the once-only option, and only because the scripted agent asks for it; a real
  host gets that decision from its user or its own policy.
- It requires a `turn.completed` event with outcome `completed`.
- It always closes the session and disposes the registry. If cleanup fails, it throws an
  `ExampleSessionCleanupError` whose `retryCleanup()` finishes the work, instead of retrying on its own.

The example prints ten JSON lines. The first one is:

```json
{"kind":"event","event":{"protocolVersion":14,"sessionId":"example:session","occurredAt":"<time>","type":"turn.started","turnId":"example:turn","payload":{}}}
```

and the events, in order, are:

| Event | What it carries |
| --- | --- |
| `turn.started` | The turn began. |
| `item.started` | Item `acp:item:1`, a `dynamic_tool_call` titled "Approve this synthetic action". |
| `request.opened` | An `approval` with two options: "Allow once" (`approved`) and "Deny once" (`denied`). |
| `turn.state_changed` | `waiting_for_request` while the approval is open. |
| `turn.state_changed` | `running` once the answer was delivered. |
| `item.started` | Item `acp:item:2`, the agent's message. |
| `content.delta` | "Completed the original native prompt." |
| `item.completed` | Item `acp:item:2`, `completed`. |
| `item.updated` | Item `acp:item:1`, status `unknown`, because the agent never reported its outcome. |
| `turn.completed` | Outcome `completed`. |

A native provider produces the same kinds of events with the harness's own content: `command_execution` and
`file_change` items, the harness's approval options, subagents as `collaboration.updated` events, and usage.

## 2. Install a harness and its provider

Install the harness the way its vendor documents, then the host and the provider. No provider pins or restricts a
harness version: each one finds the installed harness, reads its version and adapts. A version newer than the one
the provider was recorded against runs with a compatibility advisory in readiness.

| Harness | Install the harness | Provider |
| --- | --- | --- |
| Codex | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh` | `@agen-ai/provider-codex` |
| Grok Build | `curl -fsSL https://x.ai/cli/install.sh \| bash` | `@agen-ai/provider-grok-build` |
| OpenCode | `curl -fsSL https://opencode.ai/v2/install \| bash` | `@agen-ai/provider-opencode` |
| Cursor | `npm install @cursor/sdk` (Cursor's agent runs inside your process) | `@agen-ai/provider-cursor` |
| Claude Code | `npm install @anthropic-ai/claude-agent-sdk`, which brings Claude Code. An absolute `pathToClaudeCodeExecutable` wins; otherwise the provider runs the first `claude` on the `PATH`, then the SDK's bundled binary | `@agen-ai/provider-claude-code` |

For the pending 0.5.5 candidate, use a built checkout or matching archives. After publication,
install the packages together with npm.

```sh
npm install @agen-ai/agent-host@0.5.5 @agen-ai/agent-protocol@0.5.5 @agen-ai/provider-codex@0.5.5
```

To work from a clone of this repository instead, run `pnpm install` and `pnpm build`. Packed tarballs work only as
a complete matching set:
- pack every `@agen-ai` package your provider depends on (for Codex: `validation`, `agent-protocol`,
  `agent-runtime`, `provider-kit`, `agent-host` and `provider-codex`);
- point every `@agen-ai/*` dependency, transitive ones included, at its tarball, as
  `pnpm test:external-consumer` does.

Keep earlier releases separate from the candidate. SDK 0.5.4 introduced
[Codex verification](../UPGRADING-TO-0.5.4.md). The [opt-in session controls](native-controls.md)
require 0.5.5. The earlier controlled `@agen-ai/provider-opencode@0.4.14` is deprecated.

Check the harness works in the same environment your application runs in, for example `codex --version`.

## 3. Sign in

These instructions use the local harness. For a fresh Docker guest, start with
[choosing a sandbox sign-in route](../examples/sandbox/authentication.md). Keep local logins
with the harness that created them.

Every local provider supports two routes.

- **An API key.** The key goes in the provider's `credentials` option, and the provider hands it to the harness in
  the vendor's own variable or option. The harness never stores it.
- **The user's logged-in harness.** The provider uses whatever login the harness already holds, exactly as the
  harness would on its own. If there is none, you can start the harness's own login flow from your application.

The host never stores, logs or returns a credential. The providers never store, log or forward a credential the
harness keeps. By default, Codex, OpenCode, Cursor and Claude Code read the
harness's credential stores into memory and replace those values with `[REDACTED]`. Grok Build cannot read Grok's.
The masking covers string credentials in the formats each harness's vendor writes and documents, including the
spellings the harness derives from them on its own traffic, such as `Bearer` and `Basic`. Formats only a hand edit can
produce, such as a number where the vendor writes text, are outside it. Each provider README lists its own under
"Documented limitations": [Codex](../packages/provider-codex/README.md#documented-limitations),
[OpenCode](../packages/provider-opencode/README.md#documented-limitations),
[Cursor](../packages/provider-cursor/README.md#documented-limitations) and
[Claude Code](../packages/provider-claude-code/README.md#documented-limitations).

### Create a host

```ts
import { createAgentHost } from '@agen-ai/agent-host';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { CODEX_PROVIDER_KEY } from '@agen-ai/provider-codex';
import { createCodexProviderDriver } from '@agen-ai/provider-codex/node';

const instanceId = parseAgentInstanceId('codex');
const host = await createAgentHost({
  drivers: [createCodexProviderDriver()],
  instances: [{ providerKey: CODEX_PROVIDER_KEY, instanceId, driverConfiguration: {} }],
});
```

An empty `driverConfiguration` selects the logged-in harness route. This guide uses the
ordinary Codex driver. To bind a session to a fresh account check and an approved model
and effort, follow the [verified workflow](../UPGRADING-TO-0.5.4.md#approve-a-session)
before creating the host. That workflow narrows masking to declared inputs and changes
the terminal evidence. Codex still reads its own login and settings.

### Route 1: an API key

Put the key in the instance's `credentials`. Read it from your server's secret store; never send it to a browser,
and don't log an instance definition that carries it.

```ts
const host = await createAgentHost({
  drivers: [createCodexProviderDriver()],
  instances: [{
    providerKey: CODEX_PROVIDER_KEY,
    instanceId,
    driverConfiguration: { credentials: { apiKey: process.env.OPENAI_API_KEY! } },
  }],
});

const state = await host.getAuthentication(instanceId);
console.log(state.account.status, state.account.method); // "authenticated" "api_key"
```

By default Codex receives the key in `OPENAI_API_KEY` and through ephemeral stdio login.
To omit the environment copy, set [`apiKeyDelivery: 'stdio-only'`](harnesses/codex.md#api-key)
on the driver. Codex, Grok Build and OpenCode take `credentials` per instance, in `driverConfiguration`. Cursor and
Claude Code take no per-instance configuration, so their `credentials` is a driver option:

| Provider | API-key route |
| --- | --- |
| Codex | `driverConfiguration: { credentials: { apiKey } }`, native login plus `OPENAI_API_KEY` by default |
| Grok Build | `driverConfiguration: { credentials: { apiKey } }`, sent as `XAI_API_KEY` |
| OpenCode | `driverConfiguration: { credentials: { providerEnv: { ANTHROPIC_API_KEY: '...' } } }`, under the variable names OpenCode reads for each model provider |
| Cursor | `createCursorProviderDriver({ credentials: { apiKey } })`, passed as Cursor's `apiKey` option |
| Claude Code | `createClaudeCodeProviderDriver({ credentials: { apiKey } })`, sent as `ANTHROPIC_API_KEY` |

On the API-key route the login flows and sign-out are unavailable, because the key belongs to your application.

### Route 2: the user's logged-in harness

First read the current state. `getAuthentication` asks the harness itself:

```ts
const state = await host.getAuthentication(instanceId);
console.log(state.account.status);   // "authenticated", "unauthenticated" or "unknown"
console.log(state.account.method);   // "harness_login" when the harness's own login is in use
console.log(state.account.accountLabel, state.account.planLabel);
console.log(state.flows);            // the login flows this instance can start, for example ["device_code", "browser"]
```

If the account is `authenticated`, you are done: sessions use that login as it is. The user signed in with the
harness's own command (`codex login`, `grok login`, `opencode auth login`, `claude auth login`, or Cursor's SDK
login), and the harness keeps the login in its own home.

If the user needs to sign in, call `host.listAuthenticationMethods(instanceId)` on a host created by
`createAgentHost`. An empty list means no method is available. For a nonempty list, offer the exact
choices and pass the selected `{ flow, methodId }` to `host.startAuthentication`. When discovery
returns `undefined`, use the flows in `state.flows`. A flow alone also works for a unique match
or an explicit provider default. See [host authentication](../packages/agent-host/README.md) for
selection and cancellation.

These are the possible interactions, subject to the installed harness and selected integration.
- Codex, Grok Build and OpenCode: `browser` or `device_code`;
- Cursor: `browser`;
- Claude Code: `terminal`.

If a choice disappears or is ambiguous, refresh the list and let the user choose again.
`watchAuthentication` yields the current state first and then every change. This local terminal
example assumes an unambiguous device flow. Only use it in a private, unrecorded terminal.
In an application, render challenges temporarily for the account owner and clear them on expiry
or cancellation. Never send interactions to logs or telemetry.

```ts
import { createInterface } from 'node:readline/promises';

const started = await host.startAuthentication(instanceId, { flow: 'device_code' });
const watching = new AbortController();
const input = createInterface({ input: process.stdin, output: process.stdout });
let printedThrough = 0;

for await (const update of host.watchAuthentication(instanceId, watching.signal)) {
  if (update.flowId !== started.flowId) continue;
  const interaction = update.interaction;
  if (update.phase === 'waiting' && interaction) {
    switch (interaction.kind) {
      case 'browser':
        console.log(`Open ${interaction.url} to sign in.`);
        break;
      case 'device_code':
        console.log(`Go to ${interaction.verificationUrl} and enter ${interaction.userCode}.`);
        break;
      case 'command':
        console.log(`Run this in your own terminal: ${[interaction.command, ...interaction.args].join(' ')}`);
        break;
      case 'terminal': {
        const windowStart = interaction.outputOffset;
        const newOutput = interaction.output.slice(Math.max(0, printedThrough - windowStart));
        if (newOutput.length > 0) process.stdout.write(newOutput);
        printedThrough = Math.max(printedThrough, windowStart + interaction.output.length);
        if (interaction.acceptsInput) {
          const line = await input.question('> ');
          await host.respondToAuthentication(instanceId, {
            flowId: started.flowId!,
            input: { kind: 'terminal', data: `${line}\n` },
          });
        }
        break;
      }
    }
  }
  if (['succeeded', 'failed', 'canceled', 'expired'].includes(update.phase)) {
    console.log(update.phase, update.account.status, update.account.accountLabel ?? '');
    break;
  }
}
watching.abort();
input.close();
```

For a `terminal` interaction, `outputOffset` marks the start of the output window. Keep the end of the text
already shown for this login attempt so repeated or overlapping windows only print new text.

What each phase means:

| Phase | Meaning |
| --- | --- |
| `starting` | The host asked the harness to begin its login. |
| `waiting` | The harness is waiting for the user; `interaction` says what to show. |
| `verifying` | The harness reported a result and the host is reading the account back. |
| `succeeded` | The harness stored the login; `account` shows it. |
| `failed`, `canceled`, `expired` | The attempt ended without a login. `error` explains a failure. |

Which interaction appears depends on the harness: a `browser` URL or a `device_code` for Codex, Grok Build and
OpenCode, a `browser` URL for Cursor, and a `command` for Claude Code, which you run in your own terminal while the
provider watches Claude Code's status. Only one flow runs per instance at a time, and while it runs the host opens no
new session on that instance. A login that nobody completes is canceled natively after
`limits.authenticationTimeoutMs` (five minutes by default).

To stop an attempt, cancel it. The host sends the harness's own cancel:

```ts
await host.cancelAuthentication(instanceId, started.flowId!);
```

To sign out, use the harness's own sign-out. It removes the login from the harness's home, as running the harness's
logout command would, so use it only when the user asks for it:

```ts
const after = await host.signOut(instanceId);
console.log(after.account.status); // "unauthenticated" once the harness confirms it
```

A login or sign-out changes the harness's home for every program that uses it. To keep a login separate from the
user's own, give the instance a home of its own: `homePath` for Codex, Grok Build and OpenCode, and `configDir` for
Claude Code. Cursor's SDK keeps its login in the user's home and has no per-instance home option.

## 4. Run a turn

With the instance signed in, open a session and run a turn. `run` reads every event in order, waits for your
handlers, and routes each request to `onRequest`:

```ts
const session = await host.openSession({ instanceId, cwd: '/path/to/project' });
const result = await session.run('Add a test for the parser and run it.', {
  onEvent: (event) => {
    if (event.type === 'content.delta') process.stdout.write(event.payload.delta);
    if (event.type === 'item.started') console.log(`\n[${event.payload.itemKind}] ${event.payload.title ?? ''}`);
  },
  onRequest: async (request) => {
    if (request.requestKind !== 'approval') return null;
    // Show request.prompt and every option to the user, and return the one they choose.
    const once = request.options.find((option) =>
      option.decision === 'approved' && option.consequence.kind === 'scoped' && option.consequence.persistence === 'once');
    return once
      ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: once.optionId }
      : null;
  },
});
console.log(result.outcome, session.usage());
```

Returning `null` from `onRequest`, or not answering before `limits.requestTimeoutMs`, sends the harness's own
cancel for that request. The options are exactly the ones the harness offers, in its order; remembered answers
("allow for this session", "always allow") stay the harness's to keep.

The session keeps its native conversation, so the next `run` continues it. `close` ends the native session and
deletes the session's stored record:

```ts
await session.run('Now explain what you changed.');
await session.close();
```

### Choose a model and its effort

The session above opens with the harness's own defaults. To let the user choose, read the instance's catalog first.
Each model option carries its own effort menu in `dependentOptions`: every effort that model offers, with the
harness's wording, and the model's advertised default as `defaultOptionId` when the harness reports one.

```ts
const catalog = await host.listConfiguration(instanceId);
const modelField = catalog.fields.find((field) => field.key === 'model');
const effortField = catalog.fields.find((field) => field.key === 'reasoning_effort');
if (modelField?.fieldKind !== 'single_select' || effortField?.fieldKind !== 'single_select') {
  throw new Error('This instance lists no model or reasoning effort choices.');
}

// A model's own efforts, or the effort field's options when the model carries no menu.
const effortsFor = (modelOptionId: string) => {
  const model = modelField.options.find((option) => option.optionId === modelOptionId);
  const menu = model?.dependentOptions?.find((entry) => entry.fieldKey === 'reasoning_effort');
  return { options: menu?.options ?? effortField.options, defaultOptionId: menu?.defaultOptionId };
};

for (const model of modelField.options) {
  const efforts = effortsFor(model.optionId);
  console.log(model.label, efforts.options.map((effort) => effort.label), efforts.defaultOptionId);
}

// Open with the pair the user chose: here GPT-6.1-Sol at `ultra`, an effort Sol lists.
const session = await host.openSession({
  instanceId,
  cwd: '/path/to/project',
  configuration: { model: 'gpt-6.1-sol', reasoning_effort: 'ultra' },
});
```

The host checks the chosen effort against the chosen model's menu. This opening succeeds even when the effort
field's own options, which describe the default model, lack `ultra`, and an effort the chosen model does not list is
refused with `agent_host_configuration_invalid`. An effort you leave out stays at `codex-default`, which every menu
lists. A menu is always complete: a provider leaves out a menu it cannot represent whole, so a model without one is
unknown, and so is the `codex-default` model, whose model Codex picks at run time. Offer the effort field's own
options for those.

When the user switches to another model, propose an effort from the new model's menu with the switch: keep the
chosen effort if that menu lists it, and otherwise preselect its `defaultOptionId`, or the harness-default option
such as `codex-default`. Each harness names its own field: `reasoning_effort` for Codex and Grok Build, `effort` for
Claude Code, `variant` for OpenCode, and one `model-param.<id>` field per model parameter for Cursor; each
[harness guide](harnesses/) gives its details.

If the switch keeps an effort or variant the new model does not list, OpenCode and Grok Build do not send it, and the
harness applies its own handling. The first time in a session that a choice is left out for a given model, the
selection's result or the next turn carries a `runtime.warning`, `opencode_variant_not_sent` or
`grok_build_effort_not_sent`; later omissions of the same choice for the same model are not repeated, and the message
names the model and value only by option IDs the catalog publishes and your display policy permits, in generic words
otherwise. Codex receives the selection and, from
0.168.0, corrects it itself where the thread's catalog allows. In every case the catalog keeps showing the selection
as your application's intent, not as what the harness holds: switching back to a model that offers it applies it
again, and choosing a value from the new model's entry changes it.

### Resume a session later

The host stores each session's record (the instance, the working directory and the provider's opaque binding).
Without a `store`, records live in memory for the host's lifetime; pass a durable `AgentSessionStore` (see the
`@agen-ai/agent-host` README) to keep them across restarts. Create the first host with that same `store` too: a
session from a host without one can't be resumed by another host. `dispose` closes every native session but keeps
their records, so a later host with the same store resumes one through the harness's own resumption:

```ts
const sessionId = session.sessionId; // from a session you did not close
await host.dispose();

const later = await createAgentHost({ drivers, instances, store });
const resumed = await later.resumeSession(sessionId);
await resumed.run('Continue where we left off.');
await resumed.close();
await later.dispose();
```

### Clean up

When the application is done, dispose the host. It closes every session, cancels any login in progress, and waits
for the harness processes to end. If a close or disposal cannot confirm that native work ended, it rejects with an
`AgentHostCleanupError`; call its `retryCleanup()` to try again rather than discarding it. Dispose the host on
`SIGINT` and `SIGTERM` too, so no harness process outlives your application.

## Next steps

- Read the guide for your harness in [harnesses](harnesses/).
- Compare harnesses in the [capability matrix](provider-capabilities.md).
- Look up a reason code in [troubleshooting](troubleshooting.md).
- Each provider's package README is the full reference for its options and behavior.
