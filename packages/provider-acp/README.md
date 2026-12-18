# @agen-ai/provider-acp

An optional provider for the AgenAI coding-agent runtime. It translates the stable
Agent Client Protocol wire version 1 into the Agent Protocol V14 session API in the coordinated
seventeen-package `0.5.2` candidate. The [0.5.0 upgrade guide](../../UPGRADING-TO-0.5.0.md) covers the removed
Grok mappings. V14 arrived in `0.4.14`, and the ten-package `0.4.13` release uses V13; see the
[0.4.14 upgrade guide](../../UPGRADING-TO-0.4.14.md) and
[V14 migration](../../UPGRADING-TO-AGENT14.md). For xAI’s native Grok Build integration, use `@agen-ai/provider-grok-build`.
Published `0.4.3` is the seven-package
V12 release; published `0.4.1` qualification remains historical evidence for its exact V11 artifacts.
The package is ESM, MIT licensed, side-effect-free on import and requires Node.js
22 or newer. It depends only on the public transport, runtime and protocol packages;
the core packages remain independent of ACP.

The provider pins the transport's `schema-v1.23.0` stable profile. It translates
ACP into current V14 capabilities and rejects unsupported semantics explicitly.
Connection negotiation, configured host facilities, and mapping policy fix one
capability envelope per instance; every later connection must match it.
The [0.4.4 upgrade guide](../../UPGRADING-TO-0.4.4.md) describes that historical release.
Optional `@agen-ai/agent-history` browsing remains independent of this execution provider; native
transcript JSON and ACP metadata alone establish no structured-generation capability.

Tool approvals default to once-only scoped consequences. Both constructors accept an explicit
`permissionMapping` selection for completely described provider-managed remembered choices.
Native option labels or kinds alone never establish their consequences. See
[Remembered tool approvals](#remembered-tool-approvals) for mapping admission and qualification limits.

## Unknown extensions

Both `createAcpProviderDriver` and `createNodeAcpProviderDriver` default to
`unknownExtensionPolicy: 'standard'`. This deliberately changes the public
provider default in `0.4.0`. Direct transport clients
continue to default to `'reject'`. AgenAI's controlled private Hostd composition
explicitly selects `'reject'`; public interoperability does not change that policy.

Standard handling discards otherwise unregistered underscore notifications after
the transport's envelope, size and notification-rate checks. An unsupported
underscore request receives a correlated `-32601` response without invoking a
host callback. Core methods, exact registered extensions and protocol controls
keep their existing validation; malformed registered payloads and unknown `$/`
controls still fail the connection. Ignoring an optional message such as
`_x.ai/mcp/servers_updated` establishes no MCP tool exposure or feature support.
Discarded notifications produce no neutral event or effect authority. Request
errors remain within the existing outbound byte/backpressure budget and retain
their IDs until writing finishes; all other transport/provider bounds remain
unchanged. Required vendor features still need an explicit supported mapping.

Set `unknownExtensionPolicy: 'reject'` on either provider constructor to retain
strict handling on every connection, including authentication reconnects and
native resume. Only `undefined` selects the default; other values outside
`'standard'` and `'reject'` throw `TypeError` before connection acquisition or
process launch. The constructor captures the resolved policy, so later mutation
of its options cannot change it. The policy is host composition and is absent
from the closed, empty serialized `driverConfiguration`. Changing policy needs
a fresh driver and materialization; uncertain native work must not be retried
under a different policy.

## Capability matrix

| Surface | Supported behavior and requirements |
| --- | --- |
| Turns and requests | Default text turns, streamed assistant/reasoning text, tool progress, cancellation and once-only exact-action permissions by default, with opt-in complete remembered-choice mappings. One execution retains the original native prompt across request waits and answers. |
| Approval policy | Normalized policy selection is unsupported. Individual native approval requests retain their selected permission-menu mapping. |
| Execution input | Unsupported. Peer labels, metadata and extension advertisements grant no native input mapping. |
| Structured final output | Unsupported. |
| Resume | Exact persisted binding using advertised `session/resume`, otherwise advertised `session/load`. Load history is bounded and suppressed from new-turn output. No automatic recreation after failure. |
| Configuration | Managed by default. Explicit `configuration: 'selectable'` maps observed boolean/select catalogs, with a session-mode fallback when config options are absent. Unknown metadata differs from observed empty metadata. |
| Forms | Canonical boolean/single-select/multi-select forms that fit V14 constraints. An intent stage preserves decline separately from cancel, followed by answers on the same native waiter. Explicit host form facilities can handle broader native forms. |
| Images | Inline base64 PNG/JPEG/WebP only when the peer advertises image input, within image and total turn budgets. No implicit local-file read or URL fetch. |
| Plans | Complete replacements of observed turn plans. A mode called “plan” does not establish enforced planning behavior or approval authority. |
| File changes | Partial structured observations from native tool diffs. Canonical paths contained by the working directory become sorted relative display paths without filesystem reads. Unfinished tools remain unknown at ordinary turn completion. No final workspace diff or Review artifact is inferred. |
| Commands | Session catalogs and invalidations from `available_commands_update`. Missing metadata remains uninitialized; an observed empty list is available and empty. |
| Authentication | Explicit method-to-flow selection and host interaction facilities. Agent methods retain the authenticated connection; terminal methods require a host facility and fresh verified initialization afterward. |
| Files and terminals | Explicit host callbacks, correlated to the bound native session. Terminal support requires the complete output/wait/kill/release lifecycle; embedded terminal transcript references remain unsupported. |
| MCP setup | Static host-approved `mcpServers` and optional owned `sessionMcpBinding` factory for creation/resume. HTTP/SSE require advertised peer support. Configuration is not observed tool exposure. |
| Session interactions and native continuations | Unsupported. |
| Token usage | Unsupported: no response, notification or `_meta` field is read as normalized consumption. |

Through-turn branching, same-turn steering, enforced plan mode, persistent
SDK-owned tool-approval grants, context usage/compaction, account quota, effective skill/rule
inventory, collaboration, generated resources and artifact publication remain
unsupported. ACP usage counters can decrease without confirmed compaction and
cannot satisfy V14's context continuity contract. Context occupancy (`usage_update`) is never
converted into token consumption. Unsupported media output fails
explicitly rather than disappearing from an otherwise successful transcript.
Embedded terminal references also fail explicitly: a mutable, possibly truncated
terminal snapshot does not provide an ordered append-only transcript. Agents can
use terminal RPCs and emit their observed output as ordinary text/tool content.

ACP administration (list/delete/logout/import) has no portable provider API in
this release. Host-owned integrations may use the transport directly with their
own authorization and native lifecycle policy. No capability grants authority
over other conversations or account state.

## Input during an execution

The optional runtime `execution.input` contract is available in the runtime,
but this provider exposes no supported execution-input port. Consumers must narrow
`execution.input?.kind === 'supported'` before sending. Absence and `{ kind: 'unsupported' }`
both mean unsupported; use ordinary `startTurn()` for new work when idle. Strict `turns.steer`
semantics are unchanged and remain unsupported here. The
[runtime README](../agent-runtime/README.md) explains receipt, consumption and output ownership.

Stable ACP negotiation and vendor extension advertisements grant no native input mapping.
Packed tests exercise this with generic and vendor-advertised peers over borrowed and owned
streams. Each case retains one original turn and reader, dispatches zero input requests, and
joins cleanup. An unsolicited vendor input request receives `-32601`.

## Structured final output

The generic provider reports structured final output, outside-turn session interactions and
native continuations as unsupported. The transport provides standard ACP turn forms and tool
permissions through the original prompt. For Grok Build, use the native provider’s turn-scoped
question and plan approval support.

Removing the old controlled Grok mappings also removes the constructor options
`sessionInteractions` and `structuredOutputMapping`, and the
`grok-build-1.0.50-edit-remembrance-v1` permission mapping. Both constructors give migration
guidance when called with either removed option. The historical
`grok-build-1.0.62-structured-output-v1` mapping was qualified with Grok Build 1.0.62 over stable
ACP schema 1.23. Its installed native scope is recorded in the
[0.4.4 release guide](../../UPGRADING-TO-0.4.4.md). The 0.4.1 and 0.4.2 release guides retain the
session interaction and remembered-edit qualifications.

## Operational failures and uncertainty

The provider maps supported standard `schema-v1.23.0` prompt errors into V14 `AgentError` values.
Standard `-32000` reports `authentication` with an `authenticate` user-action hint; `-32602` reports
`invalid_request`; `-32603` reports `provider`; standard parse/request/method errors report `protocol`.
Other remote codes remain `unknown` with unknown recovery. Mapping uses the standard error code,
without copying remote messages, arbitrary data or xAI-specific meanings into a canonical failure.
Generic ACP does not infer rate limits or exhausted allowance from vendor code `-32003`, and its
account-quota capability remains unsupported.

A validated prompt error response establishes a failed terminal result. A lost response, process loss,
or unconfirmed cancellation after dispatch does not establish that result; preserve uncertainty and
close the unusable session without replaying its prompt. Operational classification cannot override
native settlement or cleanup ownership. The provider does not infer `runtime.retrying` from an RPC
failure, add a retry loop or enable a vendor retry extension. A future faithful mapping still needs
explicit native evidence and turn correlation.

## Explicit Node process launch

Import process construction through the exact `/node` entrypoint. Supply an
absolute executable and working directory. Arguments are literal strings and
spawning always uses `shell: false`. Only the supplied environment is passed to
the child; the current process environment is never inherited.

```ts
import {
  parseAgentConfigurationRevisionId,
  parseAgentInstanceId,
  parseAgentProviderKey,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import {
  createAgentProviderRegistry,
  isAgentProviderSessionCleanupErrorFor,
  type AgentProviderCreateSessionInput,
  type AgentProviderSession,
} from '@agen-ai/agent-runtime';
import { createNodeAcpProviderDriver } from '@agen-ai/provider-acp/node';

const providerKey = parseAgentProviderKey('my-acp-agent');
const instanceId = parseAgentInstanceId('my-agent:primary');
const driver = createNodeAcpProviderDriver({
  providerKey,
  launch: {
    executable: '/opt/my-agent/bin/agent',
    args: ['--acp'],
    cwd: '/work/project',
    env: { HOME: '/work/agent-home', PATH: '/usr/bin:/bin' },
  },
});
const registry = await createAgentProviderRegistry({
  drivers: [driver],
  definitions: [{ providerKey, instanceId, driverConfiguration: {} }],
});
const instance = registry.requireInstance(instanceId);
const openingInput: AgentProviderCreateSessionInput = {
  sessionId: parseAgentSessionId('session:example'),
  workingDirectory: '/work/project',
  configuration: {
    kind: 'managed',
    revision: parseAgentConfigurationRevisionId('configuration:1'),
  },
  onBindingCreated(binding) {
    // Persist this exact opaque binding before proceeding with application work.
    console.log(binding);
  },
};
let session: AgentProviderSession | undefined;
let retainedOpeningCleanup = false;
try {
  try {
    session = await instance.adapter.createSession(openingInput);
  } catch (error) {
    retainedOpeningCleanup = isAgentProviderSessionCleanupErrorFor(error, openingInput);
    throw error;
  }
  const execution = session.startTurn({
    turnId: parseAgentTurnId('turn:example'),
    interactionMode: 'default',
    parts: [{ type: 'text', text: 'Explain this project.' }],
  });
  for await (const output of execution.outputs) {
    console.log(output);
  }
} finally {
  if (!retainedOpeningCleanup) {
    await session?.close({ reason: 'shutdown' });
    await registry.dispose();
  }
}
```

An exact failed-opening cleanup receipt keeps the registry owned. Retain the receipt and call its
`retryCleanup()` before disposing the registry. A failed session close likewise skips registry
disposal; retain that session and retry its cleanup before releasing dependent owners.

The registry validates instance, adapter, capability, and canonical output
contracts. `startTurn` reserves one execution; its native prompt starts lazily
when `execution.outputs` is first consumed. Keep one output consumer through
actual terminal settlement. Requests are installed before `request.opened`, so
an answer can be sent immediately from that event with
`await execution.resolveRequest({ resolution })`, independently of the next
output pull. One canonical request is offered at a time; additional bounded
native callbacks retain FIFO order while unrelated output continues.
The immediate `await` above is appropriate once the answer is already available. If a person must
choose it, enqueue the exact request to a separately owned, signal-aware handler and keep pulling
outputs; join that handler after initiating cancellation and close. The public
[live-output example](../../examples/live-request-output.ts) demonstrates the ownership without
native launch or credentials, and the [migration guide](../../MIGRATING-TO-0.4.md) shows before/after code.

The response Promise reports `delivered`, `rejected` with `requestState` of
`pending` or `unavailable`, or `delivery_uncertain`. For ACP, `delivered` means the
exact still-live local callback accepted the answer, or the canonical form flow
accepted its intent step. An intent receipt does not await the fields answer.
The later JSON-RPC write has no peer acknowledgment; delivery does not establish
wire receipt or model consumption. A later transport failure belongs to the
original execution's output and cannot revoke an accepted response or authorize
its replay. Local input/correlation and pre-abort failures reject with their
precise errors. Do not retry an uncertain response or prompt.
Only `rejected/pending` preserves the exact response's eligibility for a fresh valid answer.
`rejected/unavailable` removes it without completing the original execution. Request expiry,
accepted interruption and observed terminality fence later answers; an older waiting observation
never restores that eligibility. Close starts native cancellation before joining response work.
If cleanup fails, retain the session or exact opening-cleanup receipt and its dependent registry/MCP
resources until the owned retry succeeds.

The `startTurn` signal and deadline govern the entire native prompt, including
time spent waiting for permission or a form answer. Keep them valid through
terminal settlement. `execution.resolveRequest` has its own operation signal,
which does not replace the original prompt lifetime. Await each output
destination's acknowledgement before advancing the iterator. Persist the exact
opaque binding before application work; a display log is not durable session
storage.

To launch a registry installation, first acquire an exact installation reference
and resolve its verified recipe through `@agen-ai/acp-registry/node`. Pass the
absolute executable, literal arguments and approved environment to this same
constructor. Retain that reference until every session and owned process has
successfully closed. Startup or disposal failure does not authorize releasing it;
the host must retain ownership and establish native-process quiescence.

## Injected connections and ownership

The root entrypoint exports `createAcpProviderDriver`. Its constructor accepts
`providerKey`, `createConnection`, and optional `limits`, `configuration`,
`authentication`, `host`, `mcpServers`, `sessionMcpBinding`, and `permissionMapping`. The connection factory receives the public
`instanceId` and an initialization `signal`. Return fresh, exclusive Node
`stdout`, `stdin`, and optional `stderr` streams for every invocation, with one of:

- `{ ownership: 'owned', stdout, stdin, stderr?, release }`: the provider invokes
  the lease's idempotent release callback when it closes the connection.
  Concurrent cleanup is coalesced, successful release is retained, and failed
  cleanup can be explicitly retried through session or registry disposal.
- `{ ownership: 'borrowed', stdout, stdin, stderr? }`: the provider removes its
  stream listeners on close and leaves stream destruction to the caller.

The factory owns acquisition work until it returns a lease and must honor its
abort signal. Initialization has one deadline covering acquisition and the
initialize request. If an uncooperative factory delivers an owned lease after
that deadline, the provider invokes its release callback asynchronously; callers
remain responsible for factory work that never returns a lease. A release
callback owns only the resources of its own lease.

Materialization eagerly initializes one connection and reserves it for the
first session. Later sessions acquire fresh connections, verify the same frozen
initialization envelope, then create their own native session. Driver
configuration is strictly `{}`; launch and connection authority belong to the
driver constructor. The built-in `/node` launcher supports POSIX systems and creates
a separate process group for each connection. Closing a session or instance sends
`SIGTERM` to that group, then escalates to `SIGKILL` if necessary. Each phase waits
up to `shutdownTimeoutMs`; successful cleanup requires both group disappearance and
closed child streams, including when the leader exited first or descendants closed
their streams. Failed cleanup remains available for explicit retry.

This process-group ownership is not a sandbox: descendants that deliberately leave
the group require host-provided OS containment. The host must reap exited children.
The built-in launcher rejects Windows before spawning with
`acp_provider_process_platform_unsupported`. Windows hosts can use
`createAcpProviderDriver` with an owned connection factory backed by their own process
supervisor, such as a Windows Job Object; the SDK does not supply a native Windows
process-tree launcher in `0.4.0`.

## Remembered tool approvals

`permissionMapping` is constructor configuration on both `createAcpProviderDriver` and
`createNodeAcpProviderDriver`. It is captured when the driver is created and is absent from the
empty serialized `driverConfiguration`. Omission or `{ mapping: 'once-only-v1' }` retains the
conservative once-only subset of each menu and advertises `providerManagedRemembrance: false`.
A remembered-only native menu is unsupported under that default.

For a peer whose complete permission behavior you have inspected and qualified, declare its exact
initialized identity and complete ordered menus:

```ts
import type { AcpPermissionMappingSelection } from '@agen-ai/provider-acp';

const permissionMapping = {
  mapping: 'declared-complete-consequences-v1',
  agentInfo: { name: 'example-agent', version: '1.2.3' },
  menus: [{
    toolKind: 'edit',
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'remember-allow', kind: 'allow_always' },
      { optionId: 'deny-once', kind: 'reject_once' },
      { optionId: 'remember-deny', kind: 'reject_always' },
    ],
  }],
} as const satisfies AcpPermissionMappingSelection;
```

Pass that value with your ordinary connection or Node launch options. The example identities are
illustrative. Selecting this mapping is your attestation that every listed option has only its
current allow/deny decision and once-only or provider-managed remembered consequence. A choice
that also changes mode, clears context or grants another authority needs a different complete
mapping; this API cannot discover hidden effects or authenticate the implementation from its name.

Declarations contain 1–16 menus, each with 1–16 options. Native IDs must be canonical strings of
1–256 characters and unique within each menu. Menu signatures must be unique. Peer names are
bounded to 256 characters and versions to 160; edge whitespace and control/format characters are
rejected. Tool kinds use the pinned ACP standard vocabulary. Selection uses exact identity, tool
kind and the complete ordered ID/kind list; native labels are display data. There are no predicates,
regular expressions, native payload bags or custom mapping callbacks.

The capability reflects the selected declarations. Remembered-only menus advertise no precise
modes and `providerManagedRemembrance: true`; combined menus advertise once/exact-action as well.
A remembered option has the neutral label “Allow and remember” or “Deny and remember” and an
explanation that duration and future matching are unspecified. Native wording is omitted from its
optional description. An offered choice never promises that a provider actually saved a rule.

The SDK keeps distinct offered IDs, including several options with the same immediate decision.
Resolve one exact public option ID on the original execution. The live callback returns its exact
original native ID once. Deny-once, deny-and-remember and cancellation remain distinct. Continue
reading the original execution outputs through terminal settlement; a delivery receipt establishes
local callback acceptance, not native persistence, later matching or successful tool execution.

Malformed constructor selection throws `TypeError` before acquisition. A selected peer identity
mismatch fails initialization with `acp_permission_profile_mismatch`; retain any failed cleanup
owner as usual. Declared menu mismatches or unqualified option/request metadata fail with
`acp_permission_consequence_unsupported`. Duplicate IDs are rejected across the entire native menu
before any filtering. Invalid menu size fails with `acp_permission_options_invalid`. The default's
remembered-only refusal remains `acp_permission_persistence_unsupported`.

## Reserved execution ownership

This surface is included in the `0.4.1` release.

The Node constructor also accepts an explicit `executionBoundary`. This host-owned
port is useful when native descendants can create their own sessions or process
groups. The injected-connection constructor leaves execution ownership with the
connection factory. The Node driver uses the process-group launcher by default.

Import the types from `@agen-ai/provider-acp/node`. A boundary synchronously
reserves one fresh, inert owner for each immutable launch recipe:

```ts
interface NodeAcpExecutionBoundary {
  reserve(input: NodeAcpExecutionInput): NodeAcpExecutionReservation;
}
```

The recipe contains the exact absolute executable, literal arguments, working
directory, explicit environment and `shutdownTimeoutMs`. `reserve` must acquire
no resources and start no asynchronous work. The SDK retains its bound `start`
and `release` methods before entering startup. `start(context)` establishes the
operating-system boundary before executing native code and returns ACP streams;
it receives the current initialization signal. `release()` must synchronously
fence further startup, initiate termination, and join entered startup, streams
and the complete descendant workload. It must work before, during and after
startup. Late startup results remain owned by that same reservation.

A supplied object is an ownership contract, not containment proof. The host must
prevent the workload from leaving its boundary or controlling its supervisor.
A changing PID list or killing one process group cannot establish that guarantee.
The standalone [Linux reference](../../examples/execution/linux/README.md) uses
explicit cgroup delegation and isolated supervisor controls. Its platform and
host prerequisites are separate from the portable SDK API; there is no automatic
privilege escalation or fallback to weaker ownership.

For the qualified Linux composition, retain the external host before starting
it, then give its boundary to the Node driver. The host supplies the physical
installation, workspace and each writable profile/runtime/temp mount plus an
explicit native environment:

```ts
import { createNodeAcpProviderDriver } from '@agen-ai/provider-acp/node';
import { createLinuxExecutionHost } from '../../examples/execution/linux/boundary.mjs';

const host = createLinuxExecutionHost({
  network: 'host',
  networkInputs: {
    resolver: '/etc/resolv.conf',
    hosts: '/etc/hosts',
    certificates: '/etc/ssl/certs',
  },
  mounts: [
    { path: installationRoot, writable: false },
    { path: workspaceRoot, writable: true },
    ...ownedProfileMounts,
  ],
});
await host.start();
const driver = createNodeAcpProviderDriver({
  providerKey,
  executionBoundary: host.executionBoundary,
  launch: { executable: approvedExecutable, args: agentStdioArguments,
    cwd: workspaceRoot, env: explicitNativeEnvironment, shutdownTimeoutMs: 2_000 },
});
```

Construct a registry with that driver and open a session. On success, close the session, dispose the registry, then
dispose the host. Retain the host if `start()` rejects. When qualifying cleanup,
keep the exact empty boundary for an independent checkpoint after SDK close
and before registry/host disposal. Networking and confinement remain explicit
host authority; the SDK does not create this Linux host automatically.

If initial materialization fails and cleanup remains incomplete, the `/node`
entrypoint exposes `NodeAcpExecutionCleanupError` and
`isNodeAcpExecutionCleanupError`. Through `createAgentProviderRegistry`, this
error remains the registry error's `cause`. Keep that original object and its
bound `retryCleanup()` callback until cleanup succeeds. Its `cause` preserves the
original startup failure and `cleanupError` records the failed cleanup attempt.
The callback retains the full acquired resource lifetime, including native work,
streams and entered provider callbacks. Serializing the error cannot preserve
this cleanup authority.

For example, a failed registry construction can be inspected without replacing
the callable owner:

```ts
import { AgentProviderRegistryError } from '@agen-ai/agent-runtime';
import { isNodeAcpExecutionCleanupError } from '@agen-ai/provider-acp/node';

if (error instanceof AgentProviderRegistryError && isNodeAcpExecutionCleanupError(error.cause)) {
  const retained = error.cause;
  await retained.retryCleanup();
  // Only now may the host release resources that depended on this native owner.
}
```

If this retry rejects, keep `retained` and the external host owned for explicit
recovery. A late cleanup success cannot change the original opening failure or
authorize another native action. Host intervention during qualification keeps
the original verdict failed even if recovery eventually succeeds.

Each cleanup attempt has one observation window of `2 * shutdownTimeoutMs`
(default four seconds, maximum sixty seconds). A timeout preserves actual pending
work. A retry gets a fresh observation window and joins the same work; it never
starts a second process or overlaps an unfinished release. Only a release that
actually settled with failure may be called again. A shorter runtime deadline
can return first while the same cleanup remains owned.

Once an instance exists, an unsuccessful session opening uses the existing exact
`AgentProviderSessionCleanupError` receipt. A returned session keeps its normal
`close` retry path. Retain the corresponding instance, registry and host supervisor
until all dependent cleanup succeeds. A successful session close establishes
native quiescence under the supplied owner's contract; independent qualification
must verify that the concrete owner fulfills it.

## Session-scoped MCP bindings

`sessionMcpBinding: { transport, create }` pairs a host-certified `http` or `sse` transport
with an owned factory. The provider declares runtime host-binding support only when that transport
was negotiated with the peer. The factory runs only when an opening carries a `hostBinding`, after
connection initialization and before native session creation or resume. Its trusted context carries
the instance/session IDs, working directory, opening operation, validated binding facade and an
acquisition signal. Parent identity never comes from a model tool argument.

An application using the optional orchestration package can compose its explicit bridge:

```ts
import { startDelegationMcpBridge } from "@agen-ai/agent-orchestration/mcp";

const sessionMcpBinding = {
  transport: "http" as const,
  async create({ hostBinding, signal }: import("@agen-ai/provider-acp").AcpSessionMcpBindingContext) {
    const bridge = await startDelegationMcpBridge({ binding: hostBinding, signal });
    return {
      mcpServers: [{ type: "http" as const, name: bridge.server.name, url: bridge.server.url,
        headers: Object.entries(bridge.server.headers).map(([name, value]) => ({ name, value })) }],
      release: bridge.release,
    };
  },
};
// Supply sessionMcpBinding to either ACP driver constructor.
```

Each opening needs a fresh binding and lease, including native resume. Dynamic entries must use the
declared transport and merge with static entries under the existing combined 32-server/512-KiB
limits. Duplicate names are rejected. The factory installs the binding's actual tools and
`tool_context` instructions; ACP does not claim a trusted system/developer instruction channel.
Neither the factory nor its transport may call the facade's `release`: the validated runtime owns
the original binding.

Factory rejection must leave no factory-owned producers. A partially acquired resource must remain
represented by an owned lease, including a lease delivered after cancellation. Closing quiesces
the native connection before releasing the MCP lease, then runtime closes the original binding.
`hostOperationTimeoutMs` bounds acquisition and cleanup waits without discarding the actual pending
factory or release promise. Pending or failed opening cleanup blocks new openings and authentication
changes until its retained responsibility is settled.
Failed opening cleanup retains an explicit retry receipt; failed or pending cleanup cannot be
treated as successful disposal. Ending a parent turn does not close its session binding or cancel
independently admitted children.

Advertising a transport and accepting a server list are configuration evidence. Qualify each real
agent/version separately with MCP initialization, tool discovery and an actual invocation. A peer
that accepts but never exposes tools is not qualified by this adapter. Configuration labels likewise
do not certify model, reasoning or fast-mode semantics: hosts must map exact selectable session
configuration, verify it before the first child prompt, and reject shared/global-only changes.

From the public SDK repository root, `pnpm examples:delegation:acp` runs a credentialless peer that
actually discovers and invokes the managed tools. It applies synthetic Standard/Max configuration
before the child prompt, lets the parent turn finish while the child waits for approval, and later
delivers the completion through another authorized parent turn. See `examples/delegation/README.md`
for the shared direct and qualified durable workflows. These fixtures do not qualify a real native
agent/version. Required vendor features still need an exact supported mapping, and explicit reject
policy can prevent session opening after successful initialization when the peer emits an
unregistered vendor extension. AgenAI Workspaces preferences and Hostd production rollout remain
separate product work.

In the standalone repository, the separate opt-in
[native qualification example](../../examples/delegation/native/README.md) documents the exact
Grok Build `1.0.50` (`c58f321264ba`) Linux x86_64 pairing qualified on 2026-10-11 with explicit API-key
authentication, `grok-4.3`, `Low` reasoning and verified request-default standard mapping. The final
r6 direct and retained-installation reports record actual managed callbacks and once-only approvals,
real child-result consumption in a later parent turn, cancellation after provider start and closed
cleanup. Retained mode observes installer exit before a fresh worker reopens the verified store.
Those immutable version-1 reports use the prior continuation API; the current version-2 execution
reports require fresh installed qualification. Current hermetic checks establish synthetic behavior.
The review-applicability record preserves those reports and separately qualifies later preflight,
deadline and diagnostic-cleanup repairs. The locally authored catalog and transformed binary prove
exact artifact/launch identity, without authenticating a publisher or certifying backend billing.
This scope does not qualify browser login, durable native recovery, private Hostd/fleet execution,
other native pairings, releases or platforms. The qualified SQLite reference remains separate.

The 2026-10-10 Grok Build `1.0.34` session-opening failure on `_x.ai/mcp/servers_updated` remains
historical evidence under the then-strict policy; it involved no model prompt or paid inference.
The public standard default does not retroactively qualify that binary.

## Configuration and resume

Choose `configuration: 'selectable'` at driver construction to expose the existing
runtime configuration port. Preserve native defaults with this bootstrap input:

```ts
const configuration = {
  kind: 'selected' as const,
  revision: parseAgentConfigurationRevisionId('configuration:1'),
  catalogRevision: 1,
  selections: [],
};
```

This reserved input is not evidence of an empty catalog. Read `listConfiguration`, present its offered
fields/options, and submit its exact catalog and field revisions through
`applyConfigurationSelection`.

Native field/option IDs remain behind opaque public IDs. Group labels preserve
their context. Empty optional descriptions normalize to an omitted description;
identifiers, labels and metadata bounds remain validated. Changed mapped catalogs advance revisions;
duplicate observations do not. The provider checks the offered revision immediately before local
dispatch and requires an acknowledged result. ACP supplies no peer-side
compare-and-set, so this is not an atomic remote-state guarantee. A dispatched
selection with a failed, lost or unconfirmed result makes the session unusable;
close and rematerialize without automatically replaying the selection.

Persist the exact binding supplied by `onBindingCreated` and pass it to the
runtime's normal `resumeSession`. Resume restores that conversation, not a
requested history anchor or fabricated branch. Load replay has total byte/message
bounds and an opening deadline. Historical permission requests are rejected.

## Host facilities and authentication

The typed `host` object supplies optional `form`, `url`, `readTextFile`,
`writeTextFile`, `createTerminal`, and `authenticateInTerminal` callbacks. There
are no ambient filesystem, terminal, browser, credential or environment fallbacks.
Callbacks receive the instance, authorized interaction/session scope and abort
signal. The application must enforce workspace, network, executable and user
policy before performing the requested operation. Paths and commands are requests,
not authorization; these callbacks do not create a sandbox.

A URL facility presents consent before opening a URL and never prefetches it. Its
lease supplies the user's accept/decline/cancel decision, optional completion,
and idempotent release. Publishing a URL does not count as acceptance. Out-of-turn
form/URL interactions must match an exact active session-control or authentication
RPC ID. Unknown/completed IDs are rejected; prompts do not acquire this authority.

Enable authentication with an exact selection such as
`authentication: { browser: { methodId: 'advertised-method-id' } }` and the host
interactions required by that agent. Browser/device-code flows require an
agent-managed method. Terminal flows require an advertised terminal method and
`host.authenticateInTerminal`, which reproduces the host-configured invocation
with the method's arguments/environment under host policy. Terminal login does
not send `authenticate` RPC. Native method labels are not used to guess flows.

The provider does not copy credentials between connections. A confirmed
agent-managed login retains that exact idle connection for the next session.
Authentication changes are rejected while sessions are active. An interrupted
attempt after dispatch may leave external account state uncertain; the provider
retires the connection and does not retry login automatically.

File callbacks are independently advertised. Terminal support requires a complete
facility. Handles are scoped to their connection/session; unknown or cross-session
handles never reach host callbacks. Leases own their resources even when ACP
streams are borrowed. Idempotent `release` must terminate a running owned process.
Hosts must honor abort signals; late-acquired leases are released after cancellation.
Pending terminal, URL and authentication lease acquisitions remain owned and count
against facility capacity. Disposal waits within the host-operation deadline and
fails if acquisition or release is still unresolved. Failed releases remain owned
for an explicit disposal retry; a successful disposal never hides pending cleanup.
File reads receive an explicit `maxBytes` bound so the host can reject oversized
content before allocating it; the provider never silently truncates a file response.
Terminal handles belong to the session and may span turns. Interrupting a prompt
does not prove that every terminal exited; native release or session/connection
close ends that handle's ownership. The host retains control over its process policy.

## Form and media limits

Canonical forms preflight the whole schema before presenting a request. They
support at most 16 ordinary fields and 100 choices per selection. Free-text fields,
nested objects, numeric fields, defaults, patterns/formats, and constraints without
a V14 representation are rejected. Native free text permits blank/whitespace values
and measures length in Unicode code points; V14 text answers use nonblank/UTF-16
bounds. The provider does not narrow those native semantics silently. Enumerated
string values can map through opaque canonical selection IDs.
A required multi-select must require exactly one minimum selection; an optional
multi-select must allow zero. Unsupported shapes never produce a partial form.

The first stage offers “Provide answers” (or “Accept” for an empty form) and
“Decline”. Canceling either stage returns native cancel; decline returns native
decline. Submitting the answer stage returns native accept with validated content.
Both stages hold one native request, adding a user step without prompt replay.
Active session forms use canonical requests when they fit the supported subset.
An explicit `host.form` callback handles valid broader forms directly, including
blank text, Unicode code-point bounds, numeric bounds and defaults without
canonical conversion. Exactly correlated control/auth forms also use that host
facility. The provider validates the entire native schema and the host's returned
content; patterns/formats remain unsupported before any callback. Session forms
and URL interactions require an active prompt; historical replay or an idle
binding grants no interaction authority. Their host callbacks receive a turn
lifetime signal that ends on cancellation, settlement or close.

Image input allows at most 16 images, 375,000 decoded bytes per image and 750,000
decoded bytes total, subject to the stricter 1 MiB V14 turn-content bound. Declared
media type, dimensions, base64 encoding and byte counts are validated. The provider
does not decode pixels or publish generated bytes; hosts needing image-content
inspection must perform it before submitting input.

## Bounds and evidence

`limits` can override `maxQueuedMessages`, `maxQueuedBytes`,
`maxPendingRequests`, `maxHostTerminals`, `hostOperationTimeoutMs`,
`authenticationTimeoutMs`, `initializationTimeoutMs`, `terminalWaitTimeoutMs`, and
`cancellationTimeoutMs`. Defaults share a 128-entry, 8 MiB budget across queued
sources and retained current-turn item state, with output/control headroom
reserved inside that budget. Large bursts and turns with many retained items
can exhaust the same budget. Defaults allow 16 pending requests, 16 host terminals,
30 seconds for initialization or a host operation, 15 minutes for authentication,
30 minutes for an individual host-terminal exit wait, and 5 seconds for cancellation. Admission
reserves finite source capacity synchronously. Response and cancellation
processing remain independent of slow output consumers. Overflow, malformed
messages, process loss, or unconfirmed cancellation fail closed and require
closing the unusable session before rematerialization.

Ordinary prompts have no implicit execution deadline. Omit turn `deadlineAt` to
retain the original prompt, sole output reader and connection until native
completion, explicit cancellation or close. Startup, authentication, host APIs,
human-decision policies, output capacity and cleanup keep their independent bounds.

Set `deadlineAt` on each `startTurn` for a caller-selected finite execution budget,
for example `new Date(Date.now() + 86_400_000).toISOString()` for one day. Distant
dates use timer slices without an SDK business-duration ceiling or premature Node
timer overflow. Expiry sends native `session/cancel` while retaining the original
prompt RPC until its native terminal. A confirmed canceled response produces
`expired`; an unconfirmed cancellation fails the session and starts owned cleanup.
Neither expiry nor a cancellation request invents a completed native receipt.

The former provider `limits.promptTimeoutMs` is rejected. Migrate its numeric
budget to each turn's `deadlineAt`; use `terminalWaitTimeoutMs` only for host-terminal
exit observation. That setting preserves the prior finite 30-minute default and
maximum. A host-terminal wait timeout leaves its terminal lease owned for explicit
kill/release or connection cleanup. Applications retain live owners and close them;
unbounded prompt waiting does not provide controller-crash survival.

Readiness reports completed initialization and the reported agent version when
available. It does not prove authentication or inference. The Node launcher
does not install agents, load credentials, apply a sandbox, or grant production
execution authority. Those responsibilities belong to the application. Tests
use synthetic processes and streams; they do not qualify a native agent,
authenticated account, paid inference, or a production host.

The selected schema is stable `schema-v1.23.0` at upstream commit
`6d08f412a7a1370d3cc9a124e3be3d6acf92641e`, using ACP wire version 1.
The package version, schema release and native agent version are separate identities.
Qualify the exact native release, target, credentials, toolchain and confinement
policy before relying on native behavior; initialization alone is a narrower claim.

```sh
pnpm --filter @agen-ai/provider-acp build
pnpm --filter @agen-ai/provider-acp typecheck
pnpm --filter @agen-ai/provider-acp test
```
