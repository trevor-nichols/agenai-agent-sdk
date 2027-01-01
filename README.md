# AgenAI Agent SDK

A provider-neutral TypeScript contract for hosting coding agents.

The SDK preserves native harness functionality. Adapters normalize supported types, events,
capabilities and configuration. Custom tools are additive and opt-in, and execution isolation
is optional.

## Native harness providers

Five provider packages run coding harnesses exactly as their vendors ship them, and
`@agen-ai/agent-host` runs any of them for an application: sessions, turns, request routing,
limits, a session store and the harness's own sign-in.

| Harness | Provider | Guide |
| --- | --- | --- |
| Codex | `@agen-ai/provider-codex` | [docs/harnesses/codex.md](docs/harnesses/codex.md) |
| Grok Build | `@agen-ai/provider-grok-build` | [docs/harnesses/grok-build.md](docs/harnesses/grok-build.md) |
| OpenCode | `@agen-ai/provider-opencode` | [docs/harnesses/opencode.md](docs/harnesses/opencode.md) |
| Cursor | `@agen-ai/provider-cursor` | [docs/harnesses/cursor.md](docs/harnesses/cursor.md) |
| Claude Code | `@agen-ai/provider-claude-code` | [docs/harnesses/claude-code.md](docs/harnesses/claude-code.md) |

Each provider finds the installed harness, detects its version at run time and adapts, never pinning
or restricting it. It keeps the harness's own tools, approvals, subagents, skills, hooks, plugins, MCP
servers, settings and login, and signs in either with an API key or with the user's logged-in harness,
including starting the harness's own login flow.

- [Getting started](docs/getting-started.md): from an empty directory to a completed turn, with both
  sign-in routes.
- [Provider capabilities](docs/provider-capabilities.md): a table generated from each provider package.
- [Troubleshooting](docs/troubleshooting.md) covers reason codes, harness stderr and display policies.
- [Upgrading to 0.5.5](UPGRADING-TO-0.5.5.md) covers one approved Local session, native
  settings, evidence and [examples](examples/native-controls/).
- [Upgrading to 0.5.4](UPGRADING-TO-0.5.4.md) covers Codex credential handling, account
  checks before dispatch and offline verification of turn settings.
- [Upgrading to 0.5.3](UPGRADING-TO-0.5.3.md) covers login selection, account recovery and
  migration from copied sandbox credentials.
- [Upgrading to 0.5.2](UPGRADING-TO-0.5.2.md) covers Claude Code limits, rotating request headers
  and the independent SDK and CLI version advisories.
- [Upgrading to 0.5.0](UPGRADING-TO-0.5.0.md): moving to the native providers from the controlled
  `0.4.14` provider packages and from `@agen-ai/provider-acp`'s Grok mappings.

The [0.5.1 upgrade guide](UPGRADING-TO-0.5.1.md) covers two changes to Cursor.
For [credential discovery and primary run evidence](packages/provider-cursor/README.md#before-creating-a-driver),
use matching SDK packages and verify the v1 exports before constructing the driver.
The default guard reads credential stores. Opting into `declared-only` narrows masking and leaves
Cursor's native login and settings intact. In either mode, full terminal outputs can now contain
native identifiers and model parameters. Event-only consumers receive the same portable events.

The generic `@agen-ai/provider-acp` package supports stable ACP. The former controlled Grok driver selections and
the earlier `protocolDialect` option were removed from generic ACP. Grok Build runs through
`@agen-ai/provider-grok-build`.

## Releases

**0.5.5 is a pending candidate.** Use [native controls](docs/native-controls.md) to review
one Local session and its first text input on Codex, Cursor, Claude Code or Grok Build.
Choose from the active workspace's menu, require the evidence you need before dispatch and
keep a portable receipt. See [the upgrade guide](UPGRADING-TO-0.5.5.md) and
[changelog](CHANGELOG.md#055---pending). Ordinary drivers keep their defaults.

The [Codex provider](docs/harnesses/codex.md) can check
the account, destination and model menu before sending a task and report the settings Codex
observed. These checks are opt-in. Read the [upgrade guide](UPGRADING-TO-0.5.4.md) and
[changelog](CHANGELOG.md#054) before enabling them.

The [0.5.3 guide](UPGRADING-TO-0.5.3.md) covers native sign-in methods, explicit keys for
sandbox tasks and a separate Codex device login for trusted Linux x64 guests.

The **0.5.2** release of the [Claude Code provider](docs/harnesses/claude-code.md)
distinguishes a five-hour stop from a retry Claude still owns and warns when rotating headers
can leave output protection incomplete. The patch keeps Agent Protocol V14 and the existing
Claude Agent SDK peer range. See the [changelog](CHANGELOG.md#052---2026-12-18).

The **0.5.1** patch keeps the seventeen packages on Agent Protocol V14. See the
[changelog](CHANGELOG.md#051---2026-12-14) for the Cursor changes.

The published coordinated **0.5.0 release** replaces the controlled providers with five native harness
providers, `@agen-ai/provider-kit` and `@agen-ai/agent-host`, across seventeen packages, and keeps Agent
Protocol **V14**. Upgrade the complete package family together. Read
[UPGRADING-TO-0.5.0.md](UPGRADING-TO-0.5.0.md) before upgrading; the
[changelog](CHANGELOG.md#050---2026-12-11) records this breaking change. See the [v0.5.0 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.5.0).

The preceding published **0.4.14 release** used fourteen packages and introduced Agent Protocol **V14**.
Its published archives are unchanged. Its removed names `@agen-ai/provider-claude`, `@agen-ai/provider-grok`
and `@agen-ai/provider-tools`, and `@agen-ai/provider-opencode@0.4.14`, are deprecated on npm.
Use the matching release checkout for its examples and read
[UPGRADING-TO-0.4.14.md](UPGRADING-TO-0.4.14.md) before upgrading from V13.

The preceding coordinated **0.4.13 release** is a Docker Desktop coordinator patch: `journal_invalid`
reason `missing` now proves that no coordinator store exists, and partial or unopenable stores
report `corrupt`. At that publication, npm `latest` and `beta` selected `0.4.13` for all ten packages. Read the
[v0.4.13 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.13) and
[upgrade guide](UPGRADING-TO-0.4.13.md); the coordinator helper must be prepared again.

The preceding **0.4.12 release** let Resource Saver stay on and kept stopped sandboxes removable
after an Engine restart. Read its [release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.12) and
[upgrade guide](UPGRADING-TO-0.4.12.md); it changed no helper source.

The preceding **0.4.11 release** corrected bounded CONNECT User-Agent compatibility. Read its
[release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.11) and
[upgrade guide](UPGRADING-TO-0.4.11.md) for exact scope and explicit helper rebuilding.
The recorded native-arm64 Desktop/Grok 1.0.70 tuple passed no-Task remote catalog refresh with
Grok 4.7 advertised. Updating host packages does not rebuild an existing helper image or qualify
model execution. Agent Protocol V13, recovery v3 and backend identities are unchanged.
The retained example handoff preserves its original candidate observations; this README, the
upgrade guides and registry tags describe completed publication.

The preceding **0.4.10 release** introduced explicit cleanup-only recovery for uncertain Docker
Desktop container creates. Its [release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.10),
[upgrade guide](UPGRADING-TO-0.4.10.md) and [operator runbook](examples/sandbox/recovery/README.md)
retain the original authority, caller-owned lifecycle, helper succession and exact native profile.

> The preceding **ten-package 0.4.9 release** introduced original-owner cleanup retry after entered
> Docker Desktop coordinator failures. Its [release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.9),
> [upgrade guide](UPGRADING-TO-0.4.9.md) and [original cleanup record](examples/sandbox/HANDOFF.md#original-owner-cleanup-correction-2026-11-01-unreleased)
> retain that release's original development-archive identities and qualification limits.
> The preceding **ten-package 0.4.7 release** completed the authentication-parity update. It introduced explicit API-key and existing-login sandbox recipes for Claude, Grok, OpenCode, Cursor and Codex. Agent Protocol **V13** and sandbox recovery **v3** are unchanged.
> See the [v0.4.7 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.7), [upgrade guide](UPGRADING-TO-0.4.7.md) and [authentication parity record](examples/sandbox/HANDOFF.md#authentication-parity-native-campaigns-2026-10-28). Original Linux/native-arm64 Desktop campaigns retain their development archive identities and finite access-only/refresh limits.
> The preceding ten-package [0.4.6 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.6) introduced explicit credential reuse. Its [upgrade guide](UPGRADING-TO-0.4.6.md), API-key evidence and deferred-account record remain historical; the 0.4.7 parity record supplies the separate subsequent account evidence.
> The preceding ten-package [0.4.5 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.5) added restricted HTTPS, live guest files and confined symbolic-link transfers on explicit Linux/Desktop profiles. Its [upgrade guide](UPGRADING-TO-0.4.5.md) retains the caller/driver and recovery migration instructions.
> The preceding ten-package [0.4.4 release](https://github.com/trevor-nichols/agenai-agent-sdk/releases/tag/v0.4.4) introduced native structured final responses, optional runtime execution input, history and sandbox packages. Execution input has no supported public native provider. Its [upgrade guide](UPGRADING-TO-0.4.4.md) retains that release's migration instructions.
> The preceding seven-package `0.4.3` release did not include history or either sandbox package.
> See [UPGRADING-TO-0.4.3.md](UPGRADING-TO-0.4.3.md) for the preceding patch’s lifecycle fixes. Earlier `0.4.1` artifacts retain V11 and their original qualification.
> See [MIGRATING-TO-0.4.2.md](MIGRATING-TO-0.4.2.md) for request withdrawal, typed session continuations and store compatibility.
> See [MIGRATING-TO-0.4.1.md](MIGRATING-TO-0.4.1.md) for approval consequences and the session-lifetime interaction API,
> and [MIGRATING-TO-0.4.md](MIGRATING-TO-0.4.md) when upgrading from `0.3.1`.

## Why this exists

Claude Code, Cursor, Codex, OpenCode, Grok, and custom agent CLIs all model sessions differently.
Their turn APIs, interaction requests, streaming output, capabilities, and shutdown behavior rarely
line up. A host that supports several agents can end up rebuilding the same lifecycle code for every
provider.

The AgenAI Agent SDK gives those providers one process-local interface to implement. A driver
materializes an instance, the instance exposes an adapter, and the adapter opens sessions. The host
works with the same validated session contract regardless of the native API behind it.

Credentials, process management, native session identifiers, and provider adapters stay with the
adapter owner. The optional ACP transport exposes bounded ACP wire mechanics for adapter authors.
Product concerns such as users, workspaces, authorization, billing, persistence, and scheduling
stay in the host.

The SDK does not require an API key or rank credential mechanisms. An adapter can use an existing
subscription login, an interactive account flow, an API credential, or another provider-supported
mechanism. The host decides which configured adapter an authorized caller may use; the adapter
keeps its credential material and native login lifecycle private.

Write the host once. Adapt each agent once.

## Packages

| Package | Purpose |
| --- | --- |
| `@agen-ai/validation` | Validator-neutral issue data with an optional Zod 4 adapter. |
| `@agen-ai/agent-protocol` | Sessions, turns, structured-output schemas and definitions, requests, capabilities, failures, artifacts, environment catalogs and parsers. |
| `@agen-ai/agent-runtime` | Validated drivers, instances and sessions, optional execution input, object generation through `/generation`, lifecycle handlers, registry mechanics and conformance tools. |
| `@agen-ai/agent-orchestration` | Optional certified target policy, scoped managed tasks and tools, completion inbox delivery, and bounded storage contracts. |
| `@agen-ai/acp-transport` | Optional Node.js ACP JSON-RPC transport with explicitly selected pinned schemas, bounded framing, correlation, and standard session operations. |
| `@agen-ai/provider-acp` | Optional ACP driver with explicit connection ownership, a Node process launcher, and bounded session/permission lifecycles. |
| `@agen-ai/acp-registry` | Optional bounded catalog validation, deterministic search and exact plans, with explicit Node fetching, verified installation and retained launch. |
| `@agen-ai/agent-history` | Optional native saved-conversation catalogs, transcripts, separate metadata/content search and explicit management through qualified provider entrypoints. |
| `@agen-ai/sandbox` | Optional neutral sandbox ownership, bounded commands, streams, files and recovery, with an explicit ACP integration entrypoint. |
| `@agen-ai/sandbox-docker` | Optional explicitly configured local Docker backend with bounded resources and cleanup ownership. |
| `@agen-ai/provider-kit` | Shared helpers for provider authors: cancellation and cleanup, harness discovery and process groups, version advisories, local image checks, the redacting display policy and live-smoke settings. |
| `@agen-ai/agent-host` | A small standalone host that runs providers for an application: sessions, turns, request routing, idle and capacity limits, a session store and the harness's own sign-in. |
| `@agen-ai/provider-codex` | Runs the installed Codex (`codex app-server`) natively. |
| `@agen-ai/provider-grok-build` | Runs the installed Grok Build (`grok agent stdio`) natively. |
| `@agen-ai/provider-opencode` | Runs OpenCode (`opencode serve`, spawned or attached) natively. |
| `@agen-ai/provider-cursor` | Runs Cursor's local agent in-process through `@cursor/sdk`. Includes [primary run evidence](packages/provider-cursor/README.md#check-a-primary-run). |
| `@agen-ai/provider-claude-code` | Runs Claude Code through `@anthropic-ai/claude-agent-sdk`. |

All seventeen source packages are ESM, require Node.js 22 or newer, use explicit public entrypoints, and are
MIT licensed. Imports have no side effects. The transport also distributes upstream Apache-2.0
schema assets. Every candidate package manifest declares `0.5.5`. The published `0.4.14` set includes
eleven of these package names, including `@agen-ai/provider-opencode` with its earlier controlled
implementation. `0.5.0` is the first release of the other six names:
`@agen-ai/provider-kit`, `@agen-ai/agent-host`, `@agen-ai/provider-codex`,
`@agen-ai/provider-grok-build`, `@agen-ai/provider-cursor` and `@agen-ai/provider-claude-code`.
The root requires Node >=22; the optional Cursor history constructor requires Node >=22.13.
Native qualification retains its exact platform/runtime and archive identities.

The dependency chain is intentionally narrow:

```text
@agen-ai/agent-runtime
  -> @agen-ai/agent-protocol
       -> @agen-ai/validation
       -> zod

@agen-ai/agent-history (optional)
  -> @agen-ai/agent-protocol
  -> @agen-ai/validation
  -> zod

@agen-ai/agent-orchestration
  -> @agen-ai/agent-runtime
  -> @agen-ai/agent-protocol
  -> @agen-ai/validation
  -> zod
  -> @modelcontextprotocol/sdk@1.29.0 (explicit /mcp transport graph only)

@agen-ai/acp-transport
  -> ajv@8.17.1

@agen-ai/provider-acp
  -> @agen-ai/acp-transport
  -> @agen-ai/agent-runtime
  -> @agen-ai/agent-protocol

@agen-ai/acp-registry
  -> @agen-ai/validation
  -> zod
  -> pinned archive readers (Node installation graph only)

@agen-ai/sandbox
  -> @agen-ai/validation
  -> zod
  -> optional @agen-ai/provider-acp peer (explicit /acp entrypoint only)

@agen-ai/sandbox-docker
  -> @agen-ai/sandbox
  -> @agen-ai/validation
  -> zod

@agen-ai/provider-kit
  -> @agen-ai/agent-runtime
  -> @agen-ai/agent-protocol
  -> remark and its Markdown utilities (plan artifacts)

@agen-ai/agent-host
  -> @agen-ai/agent-runtime
  -> @agen-ai/agent-protocol

@agen-ai/provider-codex, -grok-build, -opencode, -cursor, -claude-code
  -> @agen-ai/provider-kit
  -> @agen-ai/agent-runtime
  -> @agen-ai/agent-protocol
  -> @agen-ai/validation
  -> zod
  -> Codex: smol-toml; Grok Build: @agen-ai/acp-transport; Cursor: jsonc-parser
  -> Cursor: optional @cursor/sdk peer; Claude Code: @anthropic-ai/claude-agent-sdk peer
```

The optional transport has no dependency on the core packages, and the core packages do not
depend on it. It accepts host-owned streams and adds no process launcher, provider credentials,
registry installer, or authorization policy. Native ACP data stays at that explicit boundary.
The optional provider composes the transport with the runtime's existing driver/session API.
Its `/node` entrypoint adds explicit POSIX process-group launch and cleanup, plus a host-supplied
execution-boundary port for workloads whose descendants need broader ownership. The caller owns
confinement and credentials. Windows hosts supply an owned connection through the root provider API;
the built-in launcher rejects Windows before spawning.
The optional registry validates and searches inert catalog metadata and creates exact install plans.
Fetching and verified binary/npm/uv installation live under `/node`, with explicit origin policy,
caller-selected toolchains and an owned installation store. Retained launch verifies the complete
payload and requires an active reference. Catalog parsing and planning do not perform network,
filesystem or child-process operations or grant provider execution authority.

## Install

While `0.5.5` is pending, [build the checkout](#work-from-source) or use matching local
archives for every SDK dependency. The npm commands below apply after publication.

```sh
pnpm add @agen-ai/agent-runtime@0.5.5
```

The protocol and validation packages are installed automatically. Install them directly when you
need their public APIs without the runtime:

```sh
pnpm add @agen-ai/validation@0.5.5 @agen-ai/agent-protocol@0.5.5
```

Keep every SDK package at the same coordinated version, including optional packages. Run examples
from the same built checkout as the packages. Read
[UPGRADING-TO-0.5.5.md](UPGRADING-TO-0.5.5.md) for native session controls,
[UPGRADING-TO-0.5.4.md](UPGRADING-TO-0.5.4.md) for Codex verification,
[UPGRADING-TO-0.5.3.md](UPGRADING-TO-0.5.3.md) for authentication and sandbox recipes,
[UPGRADING-TO-0.5.2.md](UPGRADING-TO-0.5.2.md) for Claude Code,
[UPGRADING-TO-0.5.1.md](UPGRADING-TO-0.5.1.md) for Cursor,
[UPGRADING-TO-0.5.0.md](UPGRADING-TO-0.5.0.md) for the native providers,
[UPGRADING-TO-0.4.14.md](UPGRADING-TO-0.4.14.md) for Agent Protocol V14,
[UPGRADING-TO-0.4.13.md](UPGRADING-TO-0.4.13.md) for coordinator store reporting and the helper rebuild,
[UPGRADING-TO-0.4.12.md](UPGRADING-TO-0.4.12.md) for the Desktop coordinator patch,
[UPGRADING-TO-0.4.11.md](UPGRADING-TO-0.4.11.md) for CONNECT compatibility and helper rebuilding,
[UPGRADING-TO-0.4.10.md](UPGRADING-TO-0.4.10.md) for administrative recovery,
[UPGRADING-TO-0.4.9.md](UPGRADING-TO-0.4.9.md) for the cleanup patch,
[UPGRADING-TO-0.4.8.md](UPGRADING-TO-0.4.8.md) for Desktop coordination and typed stream closure,
and [UPGRADING-TO-0.4.7.md](UPGRADING-TO-0.4.7.md) for historical authentication recipes.
Use the [current authentication guide](examples/sandbox/authentication.md) when porting old examples.
The 0.5.5 candidate keeps V14, which 0.4.14 introduced, and sandbox recovery v3. Repository
`pnpm examples:*` commands require the matching built checkout; example source files are not additional
npm entrypoints.

Agent Protocol V14 replaces V13 in `0.4.14`. Releases `0.4.4` through `0.4.13` use V13. Historical `0.4.3` and `0.4.2` retain V12,
`0.4.1` retains V11 and `0.4.0` retains V10. The live parser has no older-version compatibility mode.
Decision responses carry `{ kind: 'decision', choiceId }`; the
[0.4.2 migration guide](MIGRATING-TO-0.4.2.md) documents the generic lifecycle boundary.
Use each historical release's matching checkout and upgrade guide when inspecting its artifacts.

## Generate a typed object

Use `generateObject` from **`@agen-ai/agent-runtime/generation`** when a task should return a
small validated JSON object. It borrows a validated provider instance, creates a fresh session,
runs one turn, consumes its single output stream and closes the session before returning
`{ value, sessionId, turnId }`. The application owns instance selection, credentials, tool and
sandbox policy, persistence and eventual instance or registry disposal.

[`examples/generate-title.ts`](examples/generate-title.ts) is the complete public-entrypoint
example. It derives a title from a conversation's first prompt and calls the application's
`saveTitle` only after generation and session cleanup succeed. Its output definition uses plain
JSON Schema and an actual decoder, so `result.value.title` is inferred as `string`:

```ts
import {
  createAgentOutputDefinition,
  parseAgentConfigurationRevisionId,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import { AgentGenerationError, generateObject } from '@agen-ai/agent-runtime/generation';

const titleOutput = createAgentOutputDefinition({
  type: 'object',
  properties: { title: { type: 'string', minLength: 1, maxLength: 80 } },
  required: ['title'],
  additionalProperties: false,
}, (value) => typeof value.title === 'string'
  ? { success: true, data: { title: value.title } }
  : { success: false, issues: [{
    code: 'title_required', path: ['title'], message: 'A title is required.',
  }] });

export async function generateAndSaveTitle(input: Readonly<{
  instance: ValidatedMaterializedAgentProviderInstance;
  conversationId: string;
  firstPrompt: string;
  workingDirectory: string;
  saveTitle: (conversationId: string, title: string) => Promise<void>;
  signal?: AbortSignal;
}>): Promise<{ kind: 'saved'; title: string } | { kind: 'unsupported' }> {
  try {
    const result = await generateObject({
      instance: input.instance,
      session: {
        sessionId: parseAgentSessionId(`title:${input.conversationId}`),
        workingDirectory: input.workingDirectory,
        configuration: {
          kind: 'managed', revision: parseAgentConfigurationRevisionId('title:configuration:1'),
        },
      },
      turn: {
        turnId: parseAgentTurnId(`title:${input.conversationId}:1`),
        interactionMode: 'default',
        parts: [{
          type: 'text',
          text: `Create a short conversation title for this first prompt:\n${input.firstPrompt}`,
        }],
      },
      output: titleOutput,
      timeoutMs: 30_000,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    await input.saveTitle(input.conversationId, result.value.title);
    return { kind: 'saved', title: result.value.title };
  } catch (error) {
    if (error instanceof AgentGenerationError && error.code === 'unsupported') {
      return { kind: 'unsupported' };
    }
    throw error;
  }
}
```

The example passes this definition as `output: titleOutput` alongside its host-selected
`instance`, create-session input, turn input and a 30-second `timeoutMs`. The helper selects the
provider's declared schema lifetime automatically. No generic type assertion supplies the result
type. Omitting the decoder produces `AgentJsonObject`; supplying one infers its successful data
type. The runtime validates both native data and decoder output, requires the same JSON value and
returns deeply frozen data. A decoder can reject a value, but cannot trim strings, add defaults,
coerce types, remove properties or otherwise change it. Apply presentation transforms afterward.

For Zod authoring, use the deliberate protocol `/zod` entrypoint with exact `zod@4.4.3`:

```ts
import { z } from 'zod/v4';
import { zodOutput } from '@agen-ai/agent-protocol/zod';

const titleOutput = zodOutput(z.strictObject({ title: z.string() }));
// Passing this definition to generateObject infers result.value as { title: string }.
```

`zodOutput` emits the portable schema and runs the same Zod schema as the local decoder. It
accepts strict objects, ordinary arrays, strings, booleans, nulls, string enums/literals,
nullable values, inclusive numeric bounds and safe integers. It rejects optional fields,
transforms, refinements, defaults, coercion, formats, recursion and other unsupported wrappers.
It also rejects **string and array length checks**, including `.min()`, `.max()` and `.length()`
on those types: string lengths differ between Zod's UTF-16 units and JSON Schema's code points,
and Zod array checks can contain conditions whose meaning cannot be preserved. Use the neutral
definition above for `minLength`/`maxLength` or `minItems`/`maxItems`, or supply an explicit local
validation-only decoder. That decoder never adds constraints to the native schema implicitly.

The credentialless [title fixture](examples/fixtures/generate-title.ts) runs the same application
helper against a deterministic adapter. The installed consumer compiles and executes this example
from tarballs using only public exports. Separate real-backend qualification used the installed
Grok composition below; the fixture itself makes no model call.

### Schema profile and provider support

The portable profile is **`agenai.output-schema.v1`**, a finite subset of JSON Schema draft
2020-12. The root and nested objects must be closed with `additionalProperties: false` and must
list every property exactly once in `required`. Nullable fields use `anyOf` with one non-null
schema and one `{ type: 'null' }` branch. Supported keywords are `type`, `properties`, `required`,
`additionalProperties`, homogeneous `items`, `minItems`, `maxItems`, string `enum`, `minLength`,
`maxLength`, numeric `minimum`/`maximum`, and `description`; the exact `$schema` URI is optional
at the root. General unions, references, patterns, formats, defaults and arbitrary JSON Schema
are unsupported.

Schemas are limited to 16,384 serialized UTF-8 bytes, 256 expanded nodes, depth 8 and 100
properties per object. Values are limited to 16,384 serialized bytes, 1,024 nodes, depth 16 and
100 entries per collection. Providers may advertise smaller byte ceilings. Schema admission also
rejects schemas whose minimum required value exceeds those limits. See the
[protocol README](packages/agent-protocol/README.md) for the full limits and neutral validation APIs.

| Composition | Structured-output support in this release |
| --- | --- |
| Historical `@agen-ai/provider-acp` 0.4.4 Grok Build mapping | Native per-turn schemas were qualified on Grok Build 1.0.62, stable ACP schema 1.23, Linux x86_64/Node 24.18.0, `grok-4.3`, low reasoning and xAI API-key authentication. Current generic ACP and the native Grok Build provider report structured output as unsupported. |
| Generic ACP, including the provider's default configuration | Unsupported. ACP metadata acceptance alone does not establish native final-output semantics. |
| [Codex](docs/harnesses/codex.md) | The ordinary driver accepts a schema per turn. The controlled factory accepts text Tasks without an output schema. |
| [Claude Code](docs/harnesses/claude-code.md#request-a-separate-structured-result) | One schema per session. For a controlled session, approve the schema during preparation and supply it at opening. |
| [Cursor Local](docs/harnesses/cursor.md#limits-cancellation-and-structured-tasks) | Only the controlled factory accepts a schema. Choose a model from `menu.runOptions.structuredOutputModels` and approve the schema for the original turn. |
| OpenCode | Unsupported. |

The historical ACP 0.4.4 proof with Grok Build returned a title, a richer nested object, a different schema and
ordinary text after structured turns, with independent session, reader and process closure checks.
Earlier checks of Codex app-server 0.163.0 and Claude SDK 0.3.269 with Code 2.1.269 covered
private diagnostic adapters only. These observations do not qualify production Hostd, fleet
execution or other provider versions and tool policies.

Successful generation guarantees that the returned JSON satisfies the accepted schema and local
decoder. It does not guarantee factual correctness or that every invocation completes. A native
turn can complete while its structured result is unavailable. There is no prose-to-JSON fallback,
substring extraction, automatic repair or automatic replay; provider-owned validation attempts can
still occur and do not imply one backend request or a billing ceiling.

### Handle generation failures and cleanup

Inspect `AgentGenerationError.code` from the same `/generation` entrypoint:

| Code | Application handling |
| --- | --- |
| `unsupported` | Select a separately authorized supported instance or skip generation. No session was opened. |
| `generation_failed` | Inspect bounded `reason`/`issues` when present. Reasons include refusal, incomplete or missing output, invalid JSON, schema mismatch, output limits, exhausted native retries and provider error. |
| `decoding_failed` | The local decoder rejected, threw or changed the JSON value. Correct the definition or handle the rejection. |
| `interaction_required` | A turn request arrived without an `onRequest` handler. Generation stops and initiates cleanup. |
| `observer_failed` / `request_failed` | An observer, handler or answer delivery failed. Preserve any returned receipt and uncertainty. |
| `timeout` | The generation deadline expired. Native cleanup has separate ownership and bounds. |

Input/schema validation, provider contract errors and caller abort errors can retain their existing
error types. `timeoutMs` defaults to five minutes and accepts a positive integer up to one hour;
an earlier `turn.deadlineAt` wins. A caller `signal` covers opening, generation and callback work.
Output observers and answer delivery each have a 30-second bound; turn request handlers have a
five-minute bound within the overall deadline. Use signal-aware callbacks. The helper owns the
only output reader; `onOutput` observes that reader and must not start another one. `onRequest`
handles turn requests while reading continues; opening-time session questions require the
separate `session.interactions` context installed before opening.

An object schema and a title prompt do not disable tools, grant permissions or establish a
sandbox. Configure the instance's actual native policy for the task. Without `onRequest`, an
unexpected approval fails as `interaction_required` rather than receiving an automatic answer.

On failure the helper initiates native interruption when supported and starts close before joining
entered work. Cleanup has a fresh 30-second observation bound. If it remains incomplete,
`AgentGenerationCleanupError` retains `retryCleanup()`, the primary error and, when available, the
validated result. A failed opening can retain its original `AgentProviderSessionCleanupError`
instead. Preserve the exact callable owner and retry **cleanup only** until it succeeds, then
dispose caller-owned instances or registries. A retained result does not mean cleanup succeeded;
an abort or uncertain answer delivery never authorizes replaying generation.

## Browse saved conversation history

[`examples/history/README.md`](examples/history/README.md) documents the reusable
`browseHistory(history, options)` helper and a credentialless synthetic source:

```sh
pnpm build
pnpm examples:history
```

Construct a source explicitly through `@agen-ai/agent-history/claude`, `/codex`, `/opencode`,
`/cursor`, `/grok` or `/acp`, then pass it to the same browser. Each operation declares
`status: 'supported'` with a descriptor and callable method, or `status: 'unsupported'` with a
reason. Narrow catalog, lookup, transcript, named views and both search ports independently.
The helper preserves pages, observation times and coverage and closes the source in `finally`.
Historical tool observations and attachments are inert; browsing starts no execution turn.

The [history package README](packages/agent-history/README.md) gives constructors, native versions,
resource policies and exact management effects. Claude SDK 0.3.306 / Code 2.1.306, Codex app-server
0.163.0, OpenCode V2 2.1.2, Cursor SDK 1.0.40 JSONL/SQLite local stores, Grok Build 1.0.62 and
negotiated ACP `schema-v1.23.0` have distinct qualified source kinds. Generic ACP supports only
negotiated catalog discovery. Cursor IDE/legacy CLI and cloud transcript replay remain unqualified;
no cloud constructor ships after the sampled retained stream returned HTTP 410. Native evidence
is limited to its recorded Linux x86_64 / Node 24.18.0 tuple.

Traversals are live and preserve native retention and omissions. Exhausting a selected checkpoint,
retained chain or stored-update view does not prove lifetime completeness. Metadata title search
is separate from native content search; the SDK creates no index or transcript-scan fallback.
Management defaults disabled and requires exact effect acceptance. An uncertain post-dispatch
mutation fences further mutations without automatic retry, and failed cleanup retains a callable
retry owner. Native storage effects are disclosed even when management is disabled.

## Handle decisions outside a turn

[`examples/lifecycle-interactions.ts`](examples/lifecycle-interactions.ts) is the default walkthrough
for a setup question that remains pending after opening. It uses only protocol and runtime public
entrypoints and a deterministic adapter, with no native process, account, network or model turn:

```sh
pnpm build
pnpm examples:lifecycle-interactions
```

Inspect `adapter.sessionInteractions` before choosing this path. Supported adapters declare the
exact `(openingOperation, requestKind)` mappings, supported human-wait modes and exclusive
producer ownership. Core request kinds are `decision`, `form` and `plan_review`; each provider
must explicitly support the selected combination. Install `interactions: { onRequest }` in the create, resume or branch input before native
admission. The callback receives a bound `AgentSessionInteraction`; opening can return while the
question is still live, and the host can answer that same handle later. Registering a UI after
opening is too late. The handler may return immediately after retaining a handle, or keep
signal-aware UI work pending; the provider must not wait for a human answer merely to return an
otherwise opened session.

Narrow `interaction.request.kind` before reading the request-specific fields. For a workspace
decision, present its title, target, descriptions and every offered consequence. Select an offered
`choiceId` through `interaction.respond({ kind: 'decision', choiceId })`, observe its independent receipt, and observe
`interaction.terminal` and `interaction.signal` to retire the question. A workspace grant authorizes
current and future workspace configuration, is persistently managed by the provider and may affect
sibling or later sessions sharing its profile. Declining keeps configuration gated; it does not
revoke an earlier grant or promise a persisted denial. The SDK does not remember grants itself.

`delivered` records acceptance by the adapter; `answered.response` retains the accepted response
projection. A racing withdrawal may already have settled the terminal without rewriting that receipt. It does not
attest a remote acknowledgment, immediate configuration loading or persistent native effect.
`rejected` with `requestState: 'pending'` permits a fresh valid answer only while the request remains live;
`'unavailable'` ends that eligibility. `delivery_uncertain` fences session mutation and must never
be replayed. Local validation and a response signal aborted before provider entry remain errors
before delegation. A response that fails or times out after provider entry becomes uncertain.

Close the session to stop producers and join entered handlers and responses, then dispose the
registry. Request terminality and signal abortion are eligibility boundaries; neither establishes
callback drain or native-process quiescence. A rejected cleanup retains its exact callable owner
and resources for retry. The [runtime contract](packages/agent-runtime/README.md#session-lifetime-interactions)
details current no-handler behavior, limits, opening cancellation and retained cleanup.

Forms carry typed fields and submit/cancel choices. Plan reviews carry the complete exact plan
snapshot and revision, with offered approve/revise/abandon actions. Their tagged responses cannot
substitute one action or revision for another. The accepted terminal omits submitted form values
and revision feedback.

When a response may start native work, also install `nativeContinuations.onExecution` before
opening. Consume its ordinary execution immediately: an actual pending `next()` establishes
output ownership before dispatch. The runtime shares one slot with caller turns and creates no
synthetic prompt. The continuation's `outcome` is independent of response delivery. Select only
explicitly supported provider timing; core support does not qualify native semantics.

Human waiting defaults to five minutes. A provider supporting
`humanWait: { kind: 'until_withdrawn_or_closed' }` can omit the SDK human deadline; supplying
`limits.requestTimeoutMs` in that mode is invalid. The handle reports an effective deadline and
its provider/host source, or `no_deadline`. Provider expiry, response/cleanup deadlines and
retained-work ceilings still apply. Use the human-wait modes offered by the configured provider.

Existing adapters may omit `sessionInteractions`; that means unsupported. Ordinary openings
without an `interactions` context keep their existing behavior. Supplying a context for an
unsupported opening operation fails before adapter delegation. This separate session-lifetime
surface retains the continuously owned turn output reader and authentication and materialization
APIs. V11 separately changes turn approval options to carry an explicit `consequence`; see the
[migration guide](MIGRATING-TO-0.4.1.md#use-v11-approval-consequences).

## Run typed session continuations

[`examples/session-continuations.ts`](examples/session-continuations.ts) uses only core packages
to demonstrate a typed form response, an already active continuation reader, explicit human
waiting without an SDK deadline, and an offered plan abandonment that starts no work. It also
shows unsupported configuration and cleanup ownership.

The example reports synthetic evidence and requires no credentials.

```sh
pnpm build
pnpm examples:session-continuations
```

## Send input during an owned execution

The `0.4.4` release adds an optional, process-local `execution.input` port to the
existing runtime. It adds no package or Agent Protocol/Host Protocol version change. No public
native provider ships input support: public ACP/Grok ports remain absent or unsupported. Existing strict `turns.steer` semantics are
unchanged. There is no idle input method; use ordinary `startTurn()` when idle.

The [execution-input example](examples/execution-input/README.md) uses a caller-owned teaching
provider through the real public runtime validator. Start the original sole output reader first,
then narrow `execution.input?.kind === 'supported'`. Keep that reader continuously running while
awaiting `sendMessage()` and any accepted receipt's `settled` promise; neither wait replaces it.
The reusable [caller flow](examples/execution-input/application.ts) and
[opening/cleanup owner](examples/execution-input/main.ts) show this lifecycle without credentials,
native processes or network access.

```sh
pnpm examples:execution-input
```

Use matching `0.4.4` packages. The five hermetic scenarios are explicitly
synthetic: accepted/consumed, accepted/unconfirmed, definite native rejection, uncertain delivery,
and unsupported input. They teach the neutral API and establish no native mapping.

| Observation | Meaning |
| --- | --- |
| `accepted` | The exact submission was authoritatively admitted. Its `settled` promise separately reports consumption. Admission alone proves neither consumption nor compliance. |
| `consumed` settlement | The exact message was attributed to the original native command or an owned continuation of the same SDK execution. Compliance and execution completion remain separate observations. |
| `unconfirmed` settlement | Acceptance remains true, but consumption could not be confirmed for the bounded reason. Providers without consumption evidence declare `consumptionReporting: 'unavailable'`. |
| `rejected` | Definite non-admission, with a bounded error and no consumption promise. |
| `delivery_uncertain` | Delivery may have happened. Further mutation is fenced while the original output reader remains able to drain. |

Never replay an uncertain message automatically or simulate delivery with steering, interruption or
a fallback turn. Provider-invoked failures can also carry `AgentProviderDelegatedOperationError`
evidence; preserve that uncertainty. Close with a fresh cleanup signal. If close fails, retain the
same session for another close attempt, or the exact cleanup handle and its `retryCleanup()` when
provided, until cleanup succeeds. A timeout, aborted wait or returned receipt does not establish
producer quiescence.

Input is text only, with unique IDs from `parseAgentExecutionInputMessageId()`. Inspect
`input.support.limits`: declarations can lower the SDK ceilings of **two outstanding messages,
sixteen entered messages per execution and 1 MiB of buffered UTF-8 envelopes**. Canonical turn-input
content limits also apply. A separate session-generation census retains at most 4,096 IDs and 1 MiB
of ID bytes, including settled IDs. Sending before reader entry, after terminality, through a stale
execution, while a human request/response remains unsettled, or on a schema-bound execution fails
before provider entry.

Actual packed ACP constructors exercise generic and vendor-advertised peers over borrowed and
owned connections, with
zero native input dispatch. ACP negotiation and native extension names do not enable the port.
Positive native evidence belongs only to the private controlled Claude SDK `0.3.309` / Code
`2.1.309` diagnostic composition on Linux x86_64 / Node `24.18.0`; it grants no public execution constructor,
subscription, fleet or billing qualification. See the
[upgrade guide](UPGRADING-TO-0.4.4.md#optional-input-on-an-owned-execution) for adapter ownership and
the exact evidence scope. Structured-output and history provider versions remain independent.

## Invoke an offered session operation

[`examples/operations.ts`](examples/operations.ts) is a core-only, offline walkthrough of exact
operation discovery, confirmation, awaited output, no-effect completion and cancellation. The
[invocation flow](examples/operations/invoke.ts) selects an application-configured operation ID,
checks its shape and uses the descriptor revision, fresh invocation ID and independent observation
correlation. The catalog revision is not the descriptor revision. This example deliberately refuses
fields it does not understand. Replace its synthetic fixture and simulated decision with your own
validated session and abort-aware confirmation UI.

```sh
pnpm examples:operations
```

A completed command does not guarantee compaction: observe an accepted completed
`context_compaction` item. Compaction may lose detail or grow context, and the SDK provides no undo.
An entered cancellation or failure can be uncertain; check `AgentProviderDelegatedOperationError`
before treating an abort as pre-execution cancellation, stop mutation, close with fresh cleanup
authority, and never automatically resend. Await successful close before disposing dependencies;
retain the exact owner if cleanup fails.

Current source reserves idle immediate operations against turns and native continuations, and
starts native quiescence before close joins pending operation output. These runtime corrections
and the example are included in `0.4.3`. The packed-consumer gate compiles and runs
eight synthetic scenarios using only public entrypoints. It qualifies developer flow, not a native
provider, account or actual summary. Hostd's private Claude integration and the optional public ACP adapter have
separate support contracts.

## Select native approval behavior

The [approval-policy example](examples/approval-policy/README.md) demonstrates support discovery,
explicit policy selection, confirmation, residual requests and cleanup with a credential-free
fixture. Omission preserves the provider's existing behavior. Generic ACP reports normalized
policy selection unsupported; no remaining public driver advertises a supported policy.

```sh
pnpm examples:approval-policy
pnpm test:examples:approval-policy
```

The runtime retains `host`, `provider_accept_edits`, `provider_auto_review` and `provider_bypass`.
Adapters must map supported policies to native behavior and confirm the effective selection.
Applications can hide unsupported choices or explain the limitation. The fixture establishes the
runtime contract, not native provider support. See the
[runtime contract](packages/agent-runtime/README.md#select-an-approval-policy) for errors and cleanup.

## Handle remembered turn approvals

[`examples/remembered-approvals.ts`](examples/remembered-approvals.ts) is a core-only V13 walkthrough
using a synthetic adapter and ordinary protocol/runtime imports. It displays each offered decision
and consequence, including explicit unknown duration and applicability, then selects the exact
offered remembered option ID. Its answer handler waits for unrelated progress while the original
reader keeps running, receives an independent delivery receipt, observes the original terminal
output and joins session cleanup:

```sh
pnpm build
pnpm examples:remembered-approvals
```

The synthetic adapter performs no action and has no permission database. `delivered` means that the
adapter accepted the selected answer; it does not prove a provider stored a rule, will match a later
action, or revoked anything on close. Hosts must present the offered explanation and obtain their
own decision. The example's simulated choice is limited to the bundled fixture.

[`examples/remembered-approvals-acp.ts`](examples/remembered-approvals-acp.ts) adds an optional controlled
ACP stdio peer. It explicitly selects `declared-complete-consequences-v1` for the peer's inspected
initialized identity and complete edit menu. Separate synthetic turns select remembered allow,
remembered deny and cancellation. The peer records actual request/response frames so the output
shows exact native reply correlation and one original prompt per turn:

```sh
pnpm examples:remembered-approvals:acp
```

The declaration attests that every option in those exact menus has only its represented decision
and once-only or provider-owned remembered consequence. Inspect and qualify a real peer before
making that attestation. Native labels alone establish no duration or scope; omission keeps the
provider's conservative once-only mapping. This controlled peer implements no native persistence,
future matching or tool effect. Its temporary wire audit is evidence, not remembered policy.

The packed-consumer gate compiles and runs the same core example with only validation, protocol and
runtime installed, then runs the ACP example against the matching optional tarballs. It also checks
ordinary public type entrypoints and both provider constructor declarations without source aliases.

### Historical native remembered-edit qualification (SDK03)

The final installed `0.4.1`/V11 proof used the genuine Linux x86_64 Grok Build `1.0.50`
(`c58f321264ba`) executable and the opt-in `grok-build-1.0.50-edit-remembrance-v1` mapping.
An isolated loopback model fixture drove real native edits without real account credentials or
paid/backend inference. In one public/native session, the six turns requested permission
`[1, 1, 1, 0, 0, 1]` times: once-only edit, once-only repeat, remembered edit, exact repeat,
neighboring owned file, and uncovered terminal action. Every expected fixture effect occurred;
each gated action received its exact native answer once through the original SDK execution.

A second attempt reopened verified retained state with a fresh native process and native session.
Its edit asked again and ran after once-only approval. That observation changes process and session
together; it does not define universal expiry or persistence. Each public SDK close had an
independent same-cgroup empty checkpoint with the controller alive, before registry/host disposal
and without earlier external intervention.

The [0.4.1 provider qualification record](https://github.com/trevor-nichols/agenai-agent-sdk/blob/v0.4.1/packages/provider-acp/README.md#qualified-remembered-edit-scope-sdk03)
contains the exact executable, runtime tuple, report and seven native-used archive hashes.
Same-version repacking is not artifact identity. Duration and applicability remain unknown;
arbitrary matching, separate projects/profiles, remembered denial, terminal remembrance,
revocation and other providers remain unqualified. This SDK03 edit proof is separate from the
historical SDK02 session-lifetime folder-trust proof, whose retained `0.4.1` artifacts use V10.
Neither proof publishes this source or establishes consumer application or private execution support.

## Handle operational failures

`AgentError` retains V10's neutral `category`, stable `code`, safe `message` and tagged `recovery`,
with bounded optional context. Categories distinguish rate limiting, account allowance, turn budget,
execution/context limits, authentication, permission, invalid input, overload, transport and other
provider failures. Recovery hints describe possible next steps; a retry hint or quota reset never
authorizes replay or schedules another turn.

`runtime.retrying` observes a retry already owned by the provider. Keep the same turn and output
consumer active; optional attempt/maximum counts exclude the original attempt and remain absent when
unknown. A `runtime.error` diagnostic alone is not a terminal boundary. Present a failed turn from its
authoritative `turn.completed` result, preserving uncertainty when dispatch or native settlement cannot
be confirmed. A failed tool item does not by itself fail the turn.

Contract errors and retained cleanup handles keep their existing meaning. Cancellation acceptance
does not prove producers stopped, and successful cleanup does not make an unresolved operation safe
to repeat. The [consumer-handling example](MIGRATING-TO-0.4.md#consumer-handling) shows a small event
handler and the required cancellation, session-retirement and cleanup rules. The
[protocol README](packages/agent-protocol/README.md#errors-and-trust) defines exact categories,
recovery alternatives, quotas and bounds.

## Read output while a request waits

[`examples/live-request-output.ts`](examples/live-request-output.ts) demonstrates the separate
turn-owned request path. From this public source checkout, run:

```sh
pnpm build
pnpm examples:live-request-output
```

It uses a deterministic provider with no native process, account or network. One execution and one
output reader observe an opened request and unrelated progress before the host supplies the exact
answer. A separately owned handler waits for that progress, receives a delivery receipt, and joins
cleanup after later output and the original turn's terminal event. The packed consumer runs this
same source against the current matching tarballs.

`startTurn` validates and reserves synchronously; native work starts on the first output pull.
Keep one consumer and one outstanding pull, and run human decisions independently of that reader.
`delivered` confirms provider-owned acceptance of the exact canonical answer or step. A rejected
receipt requires `requestState: 'pending' | 'unavailable'`; only pending can preserve that request
for a fresh valid answer. Local validation errors remain errors, and uncertain delivery forbids
replay. A receipt or waiting observation never completes the turn. See the
[before/after migration example](MIGRATING-TO-0.4.md#continuous-turn-output-and-independent-answers)
for cancellation, terminal fencing and abort-before-join cleanup.

## Read token usage

Agent Protocol V14 reports provider-measured token consumption as `usage.observed`
events on the same turn reader, separate from context occupancy. Published `0.4.13` uses V13 and
has neither the event nor the required `tokenUsage` capability.

```ts
import { admitTokenUsageEvent, createTokenUsageLedger, summarizeTokenUsageView } from '@agen-ai/agent-runtime/usage';

let ledger = createTokenUsageLedger({ sessionId });
for await (const output of execution.outputs) {
  if (output.kind !== 'event' || output.event.type !== 'usage.observed') continue;
  const admission = admitTokenUsageEvent(ledger, output.event);
  if (admission.status === 'rejected') throw new Error(admission.code);
  ledger = admission.ledger;
}
const summary = summarizeTokenUsageView(ledger, viewId); // one declared view; undefined is not zero
```

Input and output totals are inclusive; cache and reasoning counters are subsets. Every counter is
`exact`, `at_least` or `unavailable`, independently. Views overlap and are never added together;
snapshots replace earlier revisions, and `newWork` subtracts only exact, comparable values from a
known origin. An `open` snapshot delivered on one turn can advance on the next; only `final`
settles a scope. Silence or a successful close is not zero. Missing native usage keeps the native
turn outcome, while malformed, foreign or contradictory usage fails as a contract error.

| Composition | Token usage |
| --- | --- |
| Generic ACP | Unsupported |
| Native Cursor SDK provider | `cursor-run` is the authoritative usage view. Its token counts cannot establish the primary run's model or parameters. |
| Raw sandbox CLI recipes for Claude, Codex, Cursor, Grok and OpenCode | Deferred: raw native output only, no `usage.observed` |

Check each driver's `tokenUsage` capability for supported views. Run the
credential-free walkthrough with `pnpm examples:usage` after `pnpm build`; the
[usage example](examples/usage/README.md) explains each of its eleven scenarios, and
[UPGRADING-TO-AGENT14.md](UPGRADING-TO-AGENT14.md) covers migration from V13.

## Run an ACP agent

The source checkout includes two credentialless, executable examples. They use a synthetic ACP
peer, require no account or network access, and exercise the ordinary runtime session and
once-only permission APIs. Build the packages before running them:

```sh
pnpm build
pnpm examples:local
pnpm examples:registry
```

The local example works with the supported Node platforms. The registry example's raw synthetic
executable uses a POSIX shebang, so it requires Linux or macOS on x64/arm64 and a Node executable
path without whitespace. Neither example requires npm/Python/uv installation tools. On failure,
they retain their temporary workspace; the registry example also persists its exact installation
reference. Establish native-process quiescence before releasing retained resources.

[`examples/local-command.ts`](examples/local-command.ts) starts a caller-selected absolute
executable with literal arguments, an explicit working directory and an explicit environment.
It constructs `createNodeAcpProviderDriver` from `@agen-ai/provider-acp/node`, registers that driver
with `createAgentProviderRegistry`, and runs a validated session. This path needs no registry or
installation store. For an agent you already manage, replace the fixture command with your approved
launch recipe; the launcher never inherits `process.env`, selects credentials or creates a sandbox.
The root provider entrypoint also accepts exclusively leased streams when the host owns acquisition.

[`examples/registry-install-run.ts`](examples/registry-install-run.ts) demonstrates the explicit
discovery and installation path with local fixture bytes:

1. Parse an approved catalog with `parseAcpRegistrySnapshot`, search it, and select an exact entry
   and target with independently retained snapshot and entry pins.
2. Create an immutable `createAcpInstallPlan` with explicit integrity, network, scripts and
   reproducibility policy. Package distributions also need exact resolution and toolchain evidence.
3. Open an owned installation store through `@agen-ai/acp-registry/node` and deliberately install
   the plan against its retained expected digest. Installation produces a separate verified receipt.
4. Acquire an exact installation reference and call `resolveLaunch`. Compose the returned recipe
   with the host's approved environment and working directory, then create the normal ACP driver.
5. Start one execution, consume `execution.outputs` through terminality, answer through
   `execution.resolveRequest` independently, close sessions and dispose the
   provider, then release the installation reference. Removal is a separate explicit operation.

The fixture computes pins from its own known synthetic bytes to keep the example self-contained;
a production host must obtain its expectations from an independently trusted source. The example
deletes its original artifact and reopens the store before launch, demonstrating that
retained launch uses the verified installation rather than downloading or resolving an agent again.
The shared [`examples/run-session.ts`](examples/run-session.ts) shows a pending once-only approval
continuing the same prompt with independently owned, signal-aware human handling. Its
`ExampleSessionCleanupError` is an example-host error with a `retryCleanup()` closure that retains
the session or exact SDK opening-cleanup receipt and registry. A failed cleanup keeps the workspace
and any installation reference retained; retry the owned cleanup before disposing those resources.
This helper error is not an SDK export or a serializable recovery handle.
These examples demonstrate API behavior; they do not qualify a native
agent, an authenticated account, inference, or production containment.

## Run an agent in a sandbox

[Choose a sign-in route](examples/sandbox/authentication.md) before preparing a workload.
All five task examples take explicit keys. The separate [Codex device test](examples/sandbox/native-auth/README.md)
checks one fresh ChatGPT login across disposable Linux x64 Docker guests. The host's own login
stays with the local harness. Older recipes that imported sessions have been retired.

The optional packages introduced in published `0.4.4` add an explicitly selected execution boundary around one
native process. `@agen-ai/sandbox` owns policy, streams, file transfer and cleanup; its root has no
Docker or ACP dependency. `@agen-ai/sandbox-docker` selects a local Docker Engine, namespace,
exact existing image ID, non-root user and explicit caller-owned spill directory. The explicit `@agen-ai/sandbox/acp` entrypoint composes
that sandbox with `@agen-ai/provider-acp/node`; install that optional peer only when using ACP.
Streaming `importTree` and `exportTree` use optional caller quotas and no default complete-transfer timer; exact-file exports avoid whole-workspace scans. The explicit `@agen-ai/sandbox/node` entrypoint owns directory helpers and selected filesystem spill storage, while the root/backend graphs remain free of filesystem authority. Directory export reserves a new private namespace and returns its published `files` child only after validation; existing destinations are preserved. Source hierarchies remain caller-quiescent rather than becoming snapshots. The core/runtime dependency graph and Agent Protocol V13 remain unchanged.

The optional Docker `profile` defaults to `linux-x64`. Explicit
`desktop-apple-virtualization-native-arm64` and
`desktop-apple-virtualization-rosetta-amd64` profiles separate the macOS controller, Linux
daemon and guest-image architectures. Both passed 30 baseline checks and the installed two-turn
controlled ACP example on the exact M3/macOS 26.5.1, Node 24.18.0, Docker Desktop 4.54.0 /
Engine 29.1.2 tuple. The [qualification record](examples/sandbox/HANDOFF.md#recorded-mac-baseline-2026-10-26)
binds these results to the retained candidate bytes and records separate 183-test internal/external
APFS runs. Current candidate source admits explicit live-file grants with a configured native
arm64 helper on either Desktop profile; the Rosetta workload remains amd64. The separate
[18-case-per-profile campaigns](examples/sandbox/HANDOFF.md#desktop-live-files-native-campaigns-2026-10-26)
passed native N7 and Rosetta R2 with complete cleanup and 43 final-empty scopes each.
It includes healthy read/write
backpressure beyond the full control lease and paused-controller native expiry, separate from
the earlier 29-case Linux live-file qualification and original Mac baseline. Current source also admits
per-transfer `preserve_internal` on both Desktop profiles. The separate
[preserving-transfer campaigns](examples/sandbox/HANDOFF.md#desktop-preserving-transfer-native-campaigns-2026-10-27)
passed all 136 cases per profile across both APFS roots and baseline/private-live layouts, with
complete cleanup and 230 final-empty scopes each. Qualification binds the recorded archives,
controller and helper; historical Linux and Mac baseline tuples remain separate.
The separate [N12/R2 restricted-HTTPS record](examples/sandbox/HANDOFF.md#desktop-restricted-https-native-campaigns-2026-10-27)
passes 26 installed cases and 98 final-empty scopes per profile on its exact IPv4-only
caller-quiescent tuple. Separate [combined campaigns](examples/sandbox/HANDOFF.md#desktop-and-linux-combined-native-campaigns-2026-10-27)
passed thirteen cases and 62 final-empty scopes on each Desktop profile using the archived r3 package set.
Real Linux x64 R1 passed eleven combined cases plus fresh eighteen-case live-file and 68-case
preserving-transfer rows. A separate Linux network run also passed all 46 network/recovery cases
and 378 independent absence observations against the current installed candidate and controller.
Mac datasets, large-workspace scale
and native model/authentication remain unqualified. See the
[platform verification instructions](scripts/development/agent-sandbox-qualification/platform/README.md)
for fresh installed-package proof and independently observed guest cleanup. The SDK never
discovers Docker contexts, changes Desktop settings or falls back between architectures.

Start with the complete [sandbox walkthrough](examples/sandbox/README.md) and runnable
[`examples/sandbox/docker.ts`](examples/sandbox/docker.ts). After preparing its admitted image,
run the example from the built checkout that matches your packages.

```sh
AGENAI_SANDBOX_TEST_ENGINE=unix:///var/run/docker.sock \
AGENAI_SANDBOX_TEST_MANIFEST=/absolute/fixture-manifest.json \
AGENAI_SANDBOX_TEST_OUTPUT=/absolute/fresh-output \
pnpm examples:sandbox
```

The example uses a synthetic guest ACP peer, makes no model request and reads no provider
credentials. Its reusable [`withSandboxAcpSession`](examples/sandbox/session.ts) is example source,
not an npm API. It reserves cleanup before startup, imports files before process reservation,
eagerly initializes one native connection, and runs two turns in one SDK session. SDK close stops
the whole compute boundary and joins streams while retaining files; selected export precedes
final destruction. Failed cleanup retains the original error and exact retry owner.

Choose the network policy explicitly. Isolated mode has no network; outbound mode permits broad
reachable host, LAN and internet access. 0.4.5 added opt-in
`{ kind: 'restricted_https', destinations: [{ hostname, port }] }` through the separately configured Linux x64 Docker composition.
Its explicit `@agen-ai/sandbox-docker/node` API emits a helper build context and creates an opaque pinned Linux route
observer handle; image builds remain explicit caller operations. Broker/relay CPU, memory, PID,
tmpfs and control lease budgets are additional to workload resources. The caller owns same-host
route/interface/VPN quiescence. Workload network `none`, a loopback relay and a separate external
broker enforce exact CONNECT hostname/port and resolved-address exclusion without host-wide
network changes. Clients must explicitly use `HTTPS_PROXY`/`HTTP_PROXY` and authenticate their TLS
endpoint. The broker tunnels bytes; it does not terminate/validate TLS, filter paths, prevent
allowed-service relaying or hide guest-readable credentials. Infrastructure loss fences and stops
the workload without broad outbound fallback. Native client/account qualification remains separate.

0.4.5 also added explicit `policy.files` grants: `disabled` by default,
`read_only`, or `read_write`. A matching prepared native helper supplies no-follow
stat, streamed direct-child listing, callback-scoped binary reads and explicitly
selected atomic writes through `sandbox.files`. New files use mode 0644;
replacement preserves observed rwx permissions. Changed and uncertain effects
remain distinct, and missing write acknowledgement never triggers replay.
The helper owns private staging outside the guest mount and joins whole-owner
shutdown before final export. Common relative paths admit up to 4,079 UTF-8 bytes
and 128 components. See the [live capture and listing examples](examples/sandbox/live/README.md)
for fixed preview bytes and generation-bound disk-backed pages; their Node SQLite
listing example requires Node >=22.13. The [Docker preparation contract](packages/sandbox-docker/README.md)
documents exact images, layout, grants and qualification scope. This feature does
not implicitly enable ACP host callbacks or move controller-side tools into the guest.

Logical transfer quotas do not enforce guest disk use. Explicit required allocated-block quotas reject before reservation until enforcement is qualified; omission means no requested hard quota. Docker can attach exact pre-existing image datasets read-only under `/datasets/<name>` on its admitted containerd image-store profile. Dataset images remain borrowed, while each sandbox owns its writable workspace. Candidate recovery v3 and Docker revision v5 bind dataset, execution and helper configuration separately from request policy; legacy records reject before effects. Drain v2 with its original 0.4.4 controller, and retain the original trusted checkpoint and matching controller for v3 cleanup. See [the 0.4.5 upgrade guide](UPGRADING-TO-0.4.5.md) and [Docker preparation contract](packages/sandbox-docker/README.md#restricted-https-egress).
The bridge disables host facilities, while separately supplied callbacks, MCP servers and host
bindings keep the authority of their caller. Explicit guest credentials remain visible to guest
code and the trusted Docker controller. Recovery records support exact cleanup after controller
failure and never restore a runnable session or replay a command.

Review the [Docker image requirements](packages/sandbox-docker/README.md#prepare-the-guest-image)
before selecting an image: additional image environment metadata is rejected, and HOME, TMPDIR
and PATH must match the fixed backend values when present. Real backend and four-turn Grok
API-key evidence have the [exact qualification scope](packages/sandbox-docker/README.md#qualification-scope)
recorded there. Other providers/account routes, fleet execution and hosted CI execution remain
unqualified.

## Managed delegation

`@agen-ai/agent-orchestration` adds managed child tasks above the validated runtime. Its ordinary
entrypoint is inert: importing it opens no sessions, listeners, databases or processes. Native harness
subagents keep their own behavior and policy. Construct a coordinator explicitly when your host wants
the SDK to manage separate child sessions.

Delegation has three independent choices: the developer excludes targets, the user enables and
selects permitted targets, and the main agent chooses from the resulting catalog. Developer exclusions
default empty and user policy defaults disabled. With delegation enabled and selection omitted, all
currently available, host-certified standard targets are eligible, including future catalog additions.
An explicit empty selection stays empty. Fast execution requires explicit opt-in; certified `max`,
`xhigh`, `ultra` and other provider reasoning identities have no SDK ceiling. Unknown execution
semantics require explicit selection and a visible host limitation. User selection cannot override a
developer exclusion, and descendants cannot expand their ancestor's exact target ceiling.

The host certifies complete target combinations and their exact configuration mappings. It owns
current policy, source/account/loading authority, result and control access, execution leases, and
authorized child resources. The coordinator applies the selected child configuration before its first
prompt and checks current authority at dispatch. Native option names alone do not certify standard or
fast execution. Catalog and source changes invalidate stale references even if their labels stay the
same. No configuration change is applied to the parent or a shared session.

`createDelegationHostBinding({ client })` closes over a trusted scoped client and returns no binding
while delegation is disabled. Enabled policy with no permitted targets still exposes a bounded empty
catalog explanation. The tools are `delegation_targets`, `delegate_task`, `task_status`, `task_send`
and `task_cancel`; mutation calls carry durable UUID operation IDs for honest retries. Cached tools still
check current authority. Disabling delegation prevents new execution while authorized status, result
and cancellation access can remain available. Status supports bounded waits and paginated history;
tool projections fit within 24 KiB and the runtime's 32 KiB result envelope. Parent identity, policy,
executable authority and approval handles never come from model arguments. Approval resolution stays
host-only, and tool failures expose bounded neutral errors rather than native diagnostics.

The SDK generates guidance internally from the effective capabilities. A host does not need to expose
prompt text in its user interface or ask users to write a delegation template. Guidance uses the
adapter's declared instruction placement; tool context is not a trusted system or developer message.
It cannot grant authority or enforce policy. Host-certified native tool names may appear in guidance,
and installing managed tools preserves native tools. Releasing a binding drains its calls without
disposing the coordinator or canceling admitted children. Close the coordinator before its runtime
registry, retaining leases and resources until their producers have quiesced.

Completion defaults to `collect`, where the caller reads the task result without requiring an inbox.
`next_turn` and `automatic` require an explicitly compatible `DelegationParentDeliveryPort`. Any inbox
configured for durable task storage must be durable. The SDK submits deduplicated completion envelopes
to that host inbox and does not
dispatch the parent model. Inbox acceptance, authorized parent dispatch and child outcome are separate
facts. A lost acknowledgment is inspected before another acceptance attempt. Revocation, expiry or
inbox dismissal preserves the child result. Recovery never replays uncertain child execution or an
uncertain parent dispatch. The host consumes `next_turn` completions at an explicit turn boundary and
may dispatch `automatic` completions only at an authorized idle boundary, sharing its normal parent-turn exclusion.
A child can outlive the parent turn that delegated it.

Pending delivery retries use backoff of one to 30 seconds until notification expiry. Shutdown stops new
inbox deliveries and quiesces entered callbacks; a timeout does not release an owner while its callback
can still commit. Draining children does not mean their parent consumed the completion.

Run the credentialless direct and ACP workflows after building the source checkout:

```sh
pnpm build
pnpm examples:delegation
pnpm examples:delegation:acp
```

The direct workflow demonstrates configuration before prompting, selection, progress, steering,
queued turns, cancellation and host approval. The ACP workflow uses a deterministic peer that actually
discovers and invokes managed MCP tools, then ends its parent turn while a child remains waiting.
Neither workflow needs credentials or inference. The ACP process example uses the provider's POSIX
launcher; hosts on other platforms supply their own owned connections.

The [durable walkthrough](examples/delegation/README.md#durable-command-line-walkthrough) adds a local
SQLite store and parent inbox with explicit setup, inspect, restart and cleanup commands. That reference
qualifies Linux, Node `24.18.0`, SQLite `3.53.1` from `node:sqlite`, and a local filesystem of Linux type
`0xEF53`; it rejects other tuples. SDK support for Node 22 or newer does not qualify this reference on
every supported Node version. In the exact qualified environment, use the root printed by setup:

```sh
pnpm examples:delegation:durable setup --scenario normal
pnpm examples:delegation:durable inspect --root /absolute/generated/root
pnpm examples:delegation:durable restart --root /absolute/generated/root
pnpm examples:delegation:durable cleanup --root /absolute/generated/root
```

Run its separate crash/recovery qualification lane in that same environment:

```sh
pnpm build
pnpm typecheck:examples
pnpm test:examples:durable
```

The connected [failure-handling example](examples/delegation/README.md#handle-retries-classified-failures-and-uncertainty)
is available as `pnpm examples:delegation:failures` on that qualified tuple. It demonstrates a
provider-owned retry ending successfully, a classified child failure collected after reopening
SQLite, and uncertain execution that remains `recovery_required` despite a retry hint. The durable
qualification lane and the opted-in packed consumer execute it using only public package entrypoints.

Retained format-1 task stores require the explicit
[offline migration](MIGRATING-TO-0.4.md#optional-managed-delegation) before format-3 open. The optional
inbox migrates atomically in the same database, while owner-lock format remains 1. Stop and resolve
old execution/delivery owners first; the migration retains a synchronized backup and refuses
unresolved or oversized transformations. Rollback requires that backup and the matched old
implementation in a separately owned directory. The public reference's qualification is independent
of private Hostd's Node 22.23.2/SQLite 3.51.3 durable runtime.

See the [orchestration README](packages/agent-orchestration/README.md) for bounded tools, storage,
authority and cleanup contracts. This release supplies SDK building blocks and executable host
compositions. Product settings, preference persistence, account-aware catalogs, production provider
registration and user experience remain application follow-up work.

## ACP support

The transport validates the selected wire schema. The provider separately maps the semantics it
can faithfully express through Agent Protocol V13. Initialization fixes one capability envelope per
instance, and later connections must match it.

`createAcpProviderDriver` and `createNodeAcpProviderDriver` default
`unknownExtensionPolicy` to `'standard'`: an unrecognized `_...` notification is
discarded, and an unrecognized `_...` request receives a correlated `-32601`
response. Neither invokes a host callback. Direct `createAcpClient` construction
defaults to `'reject'`. Select `'reject'` explicitly on a provider to retain strict
extension rejection, then create a fresh provider/session; changing policy never
replays an uncertain operation. Both choices preserve schema, framing, rate,
correlation and cleanup limits. Known or registered methods still use their exact
validators. A vendor feature that needs an extension requires an explicit mapping
and separate behavior evidence.

| Surface | Generic ACP provider support |
| --- | --- |
| Sessions and turns | Create, default text turns, streamed text/reasoning/tool progress, and settlement-backed interruption. Exact resume requires advertised `session/resume` or `session/load`; load replay is bounded and suppressed. |
| Execution input | Unsupported. Stable schema negotiation, vendor input advertisements and unknown-extension policy grant no native input mapping. |
| Structured final responses | Unsupported. |
| Turn permissions | Once-only exact-action choices by default, with opt-in complete remembered-choice declarations. One native prompt survives each canonical request continuation. |
| Session-lifetime decisions and native continuations | Unsupported. |
| Configuration | Managed by default; explicitly selected boolean/select catalogs with offered revision checks. ACP has no remote compare-and-set guarantee. |
| Session-local MCP tools | Explicit `sessionMcpBinding` factory after the requested HTTP/SSE transport is negotiated. Instructions use tool context; setup alone does not certify native tool discovery or invocation. |
| Forms | Boolean, single-select and multi-select forms within current protocol bounds, preserving accept/decline/cancel. Broader forms need an explicit host facility; unsupported constraints fail before presentation. |
| Images | Advertised inline PNG/JPEG/WebP input within fixed image and turn budgets. No implicit file reads, URL fetching or media output. |
| Observations | Plans, partial structured file changes, and session command catalogs. Missing metadata stays unknown. These observations do not establish a final workspace Review. |
| Host facilities | Explicit authentication, URL/form, filesystem and complete terminal callbacks. Paths, commands and method labels do not authorize an effect. |
| Unsupported semantics | Branching, same-turn steering, enforced plan mode, context usage/compaction, account quota, effective skill/rule inventory, collaboration, generated resources and artifact publication. |

The provider has no portable list/delete/logout/import administration API. Hosts can use the
transport directly for separately authorized native administration. See the
[provider capability matrix](packages/provider-acp/README.md#capability-matrix) for exact mapping
requirements, form constraints, operational bounds and failure behavior.

For managed tools, configure `sessionMcpBinding: { transport: 'http', create }` on the provider and
have the factory construct `startDelegationMcpBridge` from `@agen-ai/agent-orchestration/mcp` using its
validated session binding. The factory returns exact MCP server entries and an owned release callback;
each create or resume receives fresh resources. Static native MCP servers remain available. Without
the configured factory and negotiated transport, host binding support is unsupported. The bridge
starts only when explicitly constructed, binds loopback with fresh bearer credentials, and carries
generated instructions through MCP tool/server context. Qualify discovery and invocation for each
actual native harness version separately from ordinary runtime opening.

On successful close, the provider quiesces its native connection before releasing the MCP bridge;
the runtime then drains and releases the original host binding. A rejected opening with incomplete
cleanup can retain an `AgentProviderSessionCleanupError`. Check its ownership with
`isAgentProviderSessionCleanupErrorFor(error, originalOpeningInput)` and keep `retryCleanup()` and
its resources until cleanup succeeds. The binding-specific subclass remains available. Cleanup
handles and native diagnostics belong to the trusted host, not model-visible tool results.

The separately invoked [native qualification example](examples/delegation/native/README.md)
performs discovery, bounded authenticated execution and offline evidence checks.
Earlier repository qualification exercised Grok `1.0.50` on Linux x86_64 through an explicit
API-key route with `grok-4.3`, Low reasoning and the observed default service-tier
request mapping. Both direct launch and verified retained-binary launch completed
actual managed tool calls, once-only approvals, child-result delivery and cancellation,
with owned resources closed. Retained launch reopened the installation in a fresh
process. The retained version-1 reports describe the prior continuation API. Current version-2
execution reports require fresh installed qualification; deterministic packed runs do not qualify
this changed output lifetime. That exact pairing used a volatile completion inbox; the durable
reference has its own qualification. Native smoke is opt-in and is never scheduled by ordinary
tests. Other native versions, account routes, platforms and production hosts require
their own evidence.

## Native Grok Build and historical mappings

The native [Grok Build provider](packages/provider-grok-build/README.md) maps Grok’s turn-scoped
questions, plan approvals and native tool permission menus. Generic ACP keeps standard turn
forms and tool permission menus. The historical [0.4.1 migration](MIGRATING-TO-0.4.1.md) and
[0.4.2 migration](MIGRATING-TO-0.4.2.md) document the prior controlled Grok session mappings.

## Pinned inputs and verification

| Input | Accepted identity |
| --- | --- |
| Legacy transport schema | `v0.11.4`, commit `e931357254ff44573294d5cee214a269e0cd6c54`; stable is the transport default, unstable is explicitly selectable. |
| Modern provider schema | Stable `schema-v1.23.0`, commit `6d08f412a7a1370d3cc9a124e3be3d6acf92641e`; the provider selects it explicitly. |
| Registry metadata | `published-v1`, based on registry commit `7f9be29696108572a2bca70e0563af528073a0c3`; complete `version: '1.0.0'` catalogs with only the documented empty `extensions` exception. |

Both schema profiles use ACP wire version 1. That number selects neither a schema profile nor
optional capabilities. Modern unstable definitions and ACP v2 are unsupported. The transport
ships exact schema bytes, hashes, licenses and provenance in its
[profile directories](packages/acp-transport/schema); the registry documents its
[accepted format and upstream inputs](packages/acp-registry/README.md#identity-and-the-accepted-profile).
Stable and preview catalogs are distinct caller-selected sources, with no automatic overlay or
latest-version resolution.

Verification evidence has several separate meanings:

| Evidence | What it establishes |
| --- | --- |
| Source, snapshot, entry and plan digests | Identity of the selected inputs. The caller must retain expected pins independently; a self-computed digest does not establish publisher trust. |
| Expected artifact checksum | A byte expectation approved before installation. A later measurement cannot supply a missing expectation retroactively. |
| Installation receipt | Verification of the actual artifacts, complete payload, launch recipe and declared obligations. Launch checks current payload and retained toolchain entry bytes again. |
| Exact package version and dependency lock | A fixed top-level resolution and, when supplied, declared dependency closure. Installation also checks actual manifests and closure; a version alone is incomplete. |
| npm package provenance | Evidence about the SDK package build/publication. It does not authenticate agents selected from a catalog or authorize their execution. |

Strict plans require expected integrity, disabled package scripts and complete package inputs.
Permissive plans retain missing-checksum or missing-original-lock gaps after installation. Native
shared libraries, operating systems and complete external Node/Python toolchain trees remain host
dependencies. Installers support checked binary archives/raw executables and offline npm/uv
installation from approved artifacts; package lifecycle scripts, Python source builds, unsupported
dependency metadata and download-on-demand `npx`/`uvx` launch are rejected.

The host owns trusted source selection, execution permission, credentials, process/network/filesystem
containment, user interaction, durable output and recovery. Keep a turn-lifetime signal valid across
pending requests; canceling that signal cancels the retained native prompt. Keep every installation
reference until all processes using it have stopped, including failed startup and cleanup. An
uncertain dispatch or cancellation must remain uncertain; close the unusable session and establish
cleanup before rematerializing, without replaying the original action. Neither installation success
nor the six recognized target identifiers establishes native or production qualification.

## Runtime shape

```text
host policy
    |
    v
driver -> materialized instance -> adapter -> provider session
                                      |
                                      +-> validated streaming output
```

The host selects and authorizes an instance before entering the SDK. The runtime validates the
materialized instance, capability declarations, adapter behavior, stream boundaries, readiness,
environment ports, and disposal. A session covers create, resume, branch, turns, interaction
requests, steering, interruption, environment observation, and close according to the capabilities
reported by its provider.

This is a service-provider interface, not a network protocol and not a lowest-common-denominator
wrapper. An adapter translates its native provider behavior at the boundary while keeping useful
provider mechanics inside the adapter.

## Environment and effective content

Agent Protocol V13 retains the distinction between content a host manages and content a selected native harness actually
reports:

- `managedContent` is the caller-managed inventory used for distribution and product workflows.
- `effectiveContent` is the observed harness inventory, with separate registration, enablement,
  user-invocation, and model-callability facts.
- `commands` describes effective command entries.
- `extensions` describes installed packages and exact references to contributed content, commands,
  or integrations.
- `integrations` is a discriminated catalog for both MCP servers and Apps or connectors.

The environment snapshot composes those domains and distinguishes unsupported, not initialized,
unavailable, partial, and complete observations. Catalog revisions and observation timestamps are
descriptive evidence. They do not grant authorization or invocation authority.

Both runtime environment ports are explicit capability-matched variants: `unsupported`, `read`, or
`read_and_watch`. A materialized instance uses `environment` for workspace discovery. A provider
session uses `environment` for observations of its already bound session. Discovery requires the
host-selected environment ID, a canonical absolute working directory, and validated configuration;
session observation requires the bound environment ID. Supported ports declare their domains, and
the runtime rejects a port whose kind or domains disagree with the capability declaration.

## Selected content references

A turn can carry a selected effective-content reference instead of embedding native skill text or
forwarding a slash-prefixed command. The reference carries the environment revision, content
catalog revision, content identity, and content revision. The host must authorize the current
catalog entry and its immutable execution lease before provider delegation.

```ts
import {
  parseAgentEnvironmentId,
  parseAgentEffectiveContentId,
  type AgentContentReferenceInputPart,
} from "@agen-ai/agent-protocol";

const selectedSkill: AgentContentReferenceInputPart = {
  type: "content_reference",
  environmentId: parseAgentEnvironmentId("environment:workspace"),
  environmentRevision: 7,
  contentCatalogRevision: 12,
  contentId: parseAgentEffectiveContentId("skill:review"),
  contentRevision: 3,
  arguments: "Focus on tests and release notes.",
};
```

Providers advertise whether they accept content references, whether reference arguments are
supported, the maximum number of references, and the allowed prompt and argument text formats.
The protocol bounds a turn to 16 references and bounds each argument to 4 KiB of UTF-8. Runtime
validation applies the declared capability, while the product host remains responsible for current
catalog identity, visibility, and execution authority.

## Work from source

You need Node.js 22 or newer and pnpm 11.7.0.

```sh
git clone https://github.com/trevor-nichols/agenai-agent-sdk.git
cd agenai-agent-sdk
corepack enable
pnpm install
pnpm check
```

`pnpm check` validates repository/release metadata, checks generated protocol surfaces, builds and
typechecks all seventeen source packages and the examples, checks that the generated
[provider capability matrix](docs/provider-capabilities.md) is current and has no gaps, executes the local, registry, direct-delegation and
ACP-delegation workflows, hermetic native-runner tests and package tests, then packs
each package for a separately installed consumer proof. The packed consumer also
executes those hermetic runner tests and verifies default and strict extension
policies through installed providers. Nothing is published by that command.

The dependency-baseline reader retains its historical seven-package `0.4.2` qualification contract.
The current source rejects `--dependency-baseline` explicitly because a matching
current baseline has not been qualified. It never relabels retained `0.4.2` archives or locks.
The ordinary packed-consumer lane installs the current tarballs with installation scripts disabled
and resolves registry dependencies normally. It additionally runs a separate history-only consumer
with execution/runtime, ACP packages and native vendor SDKs absent. Native qualification still
requires the exact artifact and source checks for the selected provider and environment.

Durable reference qualification is a separate `pnpm test:examples:durable` lane with the exact
environment described above. Set `AGENT_SDK_DURABLE_TEST_ROOT` to a qualified absolute directory
to include that lane in the packed external-consumer proof.
Registry installation tests require Python and uv as well as Node/npm; see the
[installation test prerequisites](packages/acp-registry/README.md#real-installation-test-prerequisites).
The synthetic Linux test lane does not establish native macOS/Windows, account, inference or fleet
qualification. Qualify each actual agent version, target, toolchain and host policy separately.

Package-specific API and lifecycle notes live in each package README:

- [`@agen-ai/validation`](packages/validation/README.md)
- [`@agen-ai/agent-protocol`](packages/agent-protocol/README.md)
- [`@agen-ai/agent-runtime`](packages/agent-runtime/README.md)
- [`@agen-ai/agent-orchestration`](packages/agent-orchestration/README.md)
- [`@agen-ai/acp-transport`](packages/acp-transport/README.md)
- [`@agen-ai/provider-acp`](packages/provider-acp/README.md)
- [`@agen-ai/acp-registry`](packages/acp-registry/README.md)
- [`@agen-ai/agent-history`](packages/agent-history/README.md) (optional)
- [`@agen-ai/sandbox`](packages/sandbox/README.md) (optional)
- [`@agen-ai/sandbox-docker`](packages/sandbox-docker/README.md) (optional)
- [`@agen-ai/provider-kit`](packages/provider-kit/README.md)
- [`@agen-ai/agent-host`](packages/agent-host/README.md)
- [`@agen-ai/provider-codex`](packages/provider-codex/README.md)
- [`@agen-ai/provider-grok-build`](packages/provider-grok-build/README.md)
- [`@agen-ai/provider-opencode`](packages/provider-opencode/README.md)
- [`@agen-ai/provider-cursor`](packages/provider-cursor/README.md)
- [`@agen-ai/provider-claude-code`](packages/provider-claude-code/README.md)

## Prepared changes in 0.4.0

This coordinated release advances Agent Protocol to V10 and preserves the explicit core entrypoints.
`AgentError` now requires category and recovery evidence alongside code and message, and removes
`retryable`. The turn-scoped `runtime.retrying` event observes retries owned by the provider without
authorizing host replay. Unknown facts stay unknown; quota references reuse bounded observed quota
facts. See the [migration guide](MIGRATING-TO-0.4.md#failures-and-provider-retry-observations) for the
breaking contract changes and historical V9 decoding requirement.

It also carries forward the runtime correction first prepared in the unpublished `0.3.2` source. When a
provider returns `delivery_uncertain` from steering, the validated session now becomes unusable
for further mutation. The active output stream can settle; the host then closes and rematerializes
the session before continuing. A definitive rejection remains reusable. No automatic resend or
follow-up turn is introduced.

The source also adds optional `@agen-ai/acp-transport` at `0.4.0`. Its pinned ACP v0.11.4 stable and
unstable schemas and legacy defaults remain unchanged. Hosts may explicitly select the separate
modern stable `schema-v1.23.0` profile; modern unstable methods and ACP v2 are not included. Both
profiles use wire protocol version 1, which does not select a schema profile. Schema generation
uses package-owned inputs and works in a standalone checkout. The optional provider maps that
modern stable profile into the existing runtime API through injected
connections or an explicit Node launcher. The optional registry adds bounded catalog validation,
deterministic target selection, immutable plans, verified binary/npm/uv installation and reference-safe
retained launch with explicit resolution and integrity policy.
The optional `@agen-ai/agent-orchestration` package adds certified target policy and explicitly
constructed managed execution over the runtime registry, with a bounded volatile store, host-injected
completion delivery and a shared `/store-adapter` transition contract. The optional
[durable reference](examples/delegation/README.md) demonstrates SQLite ownership and parent-inbox
recovery in its qualified environment. Managed delegation defaults off; developer exclusions default empty,
users control remaining selections, fast starts unselected, and no SDK reasoning ceiling is imposed.
Native harness subagents remain independent. `createDelegationHostBinding` adds scoped agent tools
and generated instructions only when enabled; the explicit `/mcp` entrypoint starts an individually
owned loopback bridge for a supporting host. The ordinary import graph remains free of MCP transport
initialization. The provider's optional negotiated `sessionMcpBinding` factory composes those tools
with ACP sessions. See [managed delegation](#managed-delegation) for completion modes, executable
workflows and host ownership.
The published package versions advance together; every release coordinates all source package
versions under the [release policy](RELEASING.md). Deploying a host
or using real accounts and inference requires its own authorization
and qualification. Package semver does not track a native vendor version. See
[MIGRATING-TO-0.4.md](MIGRATING-TO-0.4.md) for the host lifecycle and coordinated upgrade checklist.

## What changed in 0.3.1

This coordinated patch preserves Agent Protocol V9 and all public type and runtime behavior. It
clarifies the provider-neutral authentication boundary: credential selection and login lifecycle
belong to adapters, and the SDK neither requires API keys nor treats them as the default. No public
Claude adapter, provider account identity, credential path, or product authorization type is added.

See [CHANGELOG.md](CHANGELOG.md) for the complete release notes and
[MIGRATING-TO-0.3.1.md](MIGRATING-TO-0.3.1.md) for the compatibility and upgrade checklist.

## What changed in 0.3.0

This coordinated release advances all three packages from Agent Protocol V8 to V9. It adds the
effective environment catalogs and scoped discovery or observation lifecycle, folds MCP and Apps
or connectors into one integration catalog, and adds capability-bound selected content references.
The former standalone session integrations observation port is removed. Materialized instances and
sessions must expose explicit environment ports, including an explicit unsupported value when the
provider has no environment support.

See [CHANGELOG.md](CHANGELOG.md) for the complete release notes and
[MIGRATING-TO-0.3.md](MIGRATING-TO-0.3.md) for the source changes required by provider adapter
implementations. Earlier migration guides cover [operation observations](MIGRATING-TO-0.2.4.md),
[the V7-to-V8 upgrade](MIGRATING-TO-0.2.3.md), and [the original 0.2.0 cut](MIGRATING-TO-0.2.md).

The SDK remains beta while external provider adapters prove the public surface. Pre-1.0 releases
may contain breaking API changes during this period, and release notes call out each one.

## Contributing

Issues and pull requests are welcome. AgenAI develops the SDK alongside private host code in a
private monorepo, which remains the source authority. Maintainers import accepted public changes
there, run the full integration suite, and export the canonical public result back to this
repository. Contributor authorship is preserved through that process.

See [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow, [RELEASING.md](RELEASING.md)
for the maintainer release process, and [SECURITY.md](SECURITY.md) for private vulnerability
reporting.

## License

MIT. See [LICENSE](LICENSE). The ACP schema assets retain their upstream Apache-2.0 license and
provenance in each profile directory under
[`packages/acp-transport/schema`](packages/acp-transport/schema).
