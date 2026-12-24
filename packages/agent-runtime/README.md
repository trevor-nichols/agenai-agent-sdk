# `@agen-ai/agent-runtime`

`@agen-ai/agent-runtime` is the process-local service-provider interface for coding-agent
implementations. It preserves a small ownership chain: a driver parses host configuration and
materializes an instance; the instance owns one opaque ID, technical capabilities, an adapter,
account-quota and environment discovery ports, readiness, and disposal; the adapter opens provider-native
sessions; each returned session owns its binding and conversation-local operations.

The runtime depends only on `@agen-ai/agent-protocol`. It has no concept of tenants, SaaS
workspaces, assigned users, database rows, persistence sequence, visibility, billing, host boots,
distributed leases, or storage policy. A host must authorize and select an instance before calling this SPI.
The coordinated `0.5.3` candidate implements Agent Protocol V14 token-usage telemetry and runtime approval-policy
support, both introduced in `0.4.14`, and retains them after removing the controlled provider packages. The
native providers (`@agen-ai/provider-codex`, `-grok-build`, `-opencode`, `-cursor` and `-claude-code`) report
token usage; none advertises a normalized approval policy, because each exposes its harness's own permission
modes as configuration fields. The ten-package
`0.4.13` release uses V13. See the [0.5.0 upgrade guide](../../UPGRADING-TO-0.5.0.md) for the native providers
and the [0.4.14 upgrade guide](../../UPGRADING-TO-0.4.14.md) for V14. Published `0.4.3` is the seven-package V12 release,
including tagged decision responses and exact turn request unavailability. Published `0.4.1`
retains V11 and its qualification evidence; the earlier `0.4.0` release retains V10.
The runtime also provides neutral session forms, plan reviews, staged native continuations,
explicit human-wait policies and optional input during an owned execution. Provider mappings
require their own support and qualification. This release ships no public native provider with
execution-input support. The separately controlled private Claude diagnostic mapping retains its own scope.
Keep all installed SDK packages at the same version; the [0.4.2 migration
guide](../../MIGRATING-TO-0.4.2.md) covers tagged responses, continuous request output and store
contract changes. Generic contract proof and exact native qualification are separate boundaries.
The [0.4.4 upgrade guide](../../UPGRADING-TO-0.4.4.md) covers V13 and the optional
`@agen-ai/agent-history` package, whose native conversation browsing remains independent of execution.
The SDK contract version is independent of private transport and product persistence versions. This
is intentionally one coordinated tuple rather than a deployable mixed-version graph.

## Entrypoints

- `@agen-ai/agent-runtime` exports the public driver, instance, adapter, session, output,
  readiness, account-quota port validation, bounded-evidence, artifact-candidate,
  capability-bound interaction validation, session-lifetime interaction and cleanup APIs, and registry APIs.
  It also exports `parseAgentExecutionInputMessageId` and the execution-input support, message,
  port, receipt and outcome types; execution input has no separate package or entrypoint.
- `@agen-ai/agent-runtime/environment` exports the instance discovery and session observation ports.
- `@agen-ai/agent-runtime/generation` exports `generateObject`, `AgentGenerationError`,
  `AgentGenerationCleanupError`, and their input/result/error types. Generation is an explicit
  entrypoint; importing the ordinary runtime does not select a provider or start work.
- `@agen-ai/agent-runtime/testing` exports the deterministic fake provider and reusable
  conformance runner.
- `@agen-ai/agent-runtime/usage` exports the optional pure token-usage reducer:
  `createTokenUsageLedger`, `admitTokenUsageEvent`, `summarizeTokenUsageView`,
  `sumDisjointTokenCounts`, `createTokenUsagePendingBuffer`, their limits and result types. The
  root entrypoint re-exports the same names.

## Select an approval policy

Approval policy is an optional session-opening selection, separate from filesystem/network grants,
session interaction modes and individual approval responses. Read `instance.adapter.approvalPolicy`
before selecting it. An absent declaration preserves older providers; `{ kind: 'unsupported' }`
explicitly declares no normalized policy support. A supported declaration lists each policy and its
allowed opening operations (`create`, `resume`, `branch`). Support for one operation implies nothing
about the others.

| Selection | Meaning |
| --- | --- |
| Omitted | Preserve the provider's existing behavior; no effective policy is asserted. |
| `{ kind: 'host' }` | Explicitly select the provider's supported host approval behavior. |
| `{ kind: 'provider_accept_edits' }` | Automatically permit qualified structured workspace edits while every command and other restricted action retains exact host approval. |
| `{ kind: 'provider_auto_review' }` | Select native review of eligible actions; native preapprovals, denials and residual host requests still apply. |
| `{ kind: 'provider_bypass' }` | Select native bypass of eligible approval checks within the existing outer authority. |

`provider_accept_edits` remains part of the runtime contract introduced in `0.4.14`.
No public native provider advertises a normalized policy; each offers its harness's own permission modes
through its configuration catalog instead. A native adapter must declare only
policies it can map faithfully to its harness and confirm the selected mode; unsupported selections
are rejected before opening. Do not replace native tools to manufacture a policy equivalent.
Consumers with exhaustive `AgentApprovalPolicy.kind` switches must handle all four members.

```ts
import type { AgentApprovalPolicy } from '@agen-ai/agent-runtime';

const approvalPolicy: AgentApprovalPolicy = { kind: 'provider_auto_review' };
const support = instance.adapter.approvalPolicy;
if (support?.kind !== 'supported' || !support.policies.some(
  (entry) => entry.policy === approvalPolicy.kind && entry.operations.includes('create'),
)) throw new Error('This instance does not support auto-review for a fresh session.');

const session = await instance.adapter.createSession({ ...openingInput, approvalPolicy });
console.log(session.approvalPolicy);
// { policy: { kind: 'provider_auto_review' }, verification: 'native_observation' }
// The actual verification value belongs to the selected provider mapping.
```

The validated runtime rejects an unsupported explicit selection before entering the provider's
opening method or acquiring a session host lease. It requires a matching `session.approvalPolicy`
when selection was explicit. `verification: 'native_observation'` means the mapping observed the
native state; `'controlled_configuration'` means its owned composition establishes that state.
Neither value proves that every action received AI review or grants authority to host tools.
Successful generic ACP initialization or a requested CLI flag alone establishes neither claim.

`AgentProviderContractError.code` distinguishes `approval_policy_invalid`,
`approval_policy_unsupported`, `approval_policy_unconfirmed` and `approval_policy_mismatch`.
Mappings may also reject disallowed configuration with `approval_policy_configuration_forbidden`
or retire a session with `approval_policy_unavailable` when native review cannot proceed.
There is no silent fallback to another policy.
The runtime owns cleanup of rejected returned sessions; retain existing cleanup retry ownership
when cleanup itself fails.

Continue draining the original execution's output and resolving genuine requests by their exact
offered IDs and consequences. These policies do not automate your host's answers to approvals,
forms or mandatory questions. `generateObject` accepts the same selection in `session.approvalPolicy`
and can still need `onRequest`; an unhandled request remains `interaction_required`. Each provider
must separately support structured output.

The [credentialless walkthrough](../../examples/approval-policy/README.md) demonstrates these
contracts with independently checked fixture effects and a generic ACP refusal control. Its
simulated policy result is explicitly labeled and establishes no native provider support.

## Generate a typed object

`generateObject` borrows an explicitly selected `ValidatedMaterializedAgentProviderInstance`,
opens a fresh native session, owns one continuous output reader and request delivery, validates
the terminal object, runs a value-preserving decoder, and closes that session before returning.
The caller retains the instance and its registry; generation never disposes them. It does not
accept an existing session or resume/branch a prior conversation. Its result contains the inferred
`value` and the caller's `sessionId` and `turnId`.

```ts
import {
  createAgentOutputDefinition,
  parseAgentConfigurationRevisionId,
  parseAgentSessionId,
  parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import { generateObject } from '@agen-ai/agent-runtime/generation';

const titleOutput = createAgentOutputDefinition({
  type: 'object',
  properties: { title: { type: 'string', minLength: 1, maxLength: 80 } },
  required: ['title'],
  additionalProperties: false,
}, (value) => typeof value.title === 'string'
  ? { success: true, data: { title: value.title } }
  : { success: false, issues: [{ code: 'title_required', path: ['title'], message: 'A title is required.' }] });

async function generateTitle(instance: ValidatedMaterializedAgentProviderInstance, workingDirectory: string) {
  const result = await generateObject({
    instance,
    session: {
      sessionId: parseAgentSessionId('title:conversation:42'),
      workingDirectory,
      configuration: { kind: 'managed', revision: parseAgentConfigurationRevisionId('title:configuration:1') },
    },
    turn: {
      turnId: parseAgentTurnId('title:conversation:42:1'),
      interactionMode: 'default',
      parts: [{ type: 'text', text: 'Create a short title for a conversation about investigating payment failures.' }],
    },
    output: titleOutput,
    timeoutMs: 30_000,
  });
  // The generation session and its reader are closed before this value is returned.
  return result.value.title; // string, inferred from the decoder
}
```

Choose configuration that fits the selected instance; the example uses a managed instance.
Use fresh caller-owned correlation IDs for each generation. The shipped public
[`examples/generate-title.ts`](../../examples/generate-title.ts) additionally saves the title after
successful cleanup. The application selects credentials, working-directory access and native
tool/sandbox policy. A title prompt and an output schema do not disable tools or grant permission.

For Zod authoring, use the explicit protocol adapter:

```ts
import { z } from 'zod/v4';
import { zodOutput } from '@agen-ai/agent-protocol/zod';

const titleOutput = zodOutput(z.strictObject({ title: z.string() }));
// generateObject({ ..., output: titleOutput }) infers result.value as { title: string }.
```

A schema-only `createAgentOutputDefinition(schema)` returns `AgentJsonObject`. A typed value needs
a real decoder or `zodOutput`; there is no unchecked `generateObject<MyType>` shortcut that omits
that evidence. Decoders validate synchronously and must preserve the generated JSON exactly. The
runtime rejects transformed/coerced values, freezes the successful JSON value, and leaves later
presentation transforms to the application. See the
[protocol profile and authoring limits](../agent-protocol/README.md#structured-final-output),
including the distinct unsupported Zod string/array length checks and their neutral-schema path.

### Capability and schema lifetime

Generation preflights `instance.capabilities.turns.structuredOutput`. Unsupported support, wrong
scope, unsupported schema, configuration/input mismatch or excessive schema bytes fail before
native opening. A supported declaration has `mechanism: 'native'`,
`schemaProfile: 'agenai.output-schema.v1'`, `scope: 'turn' | 'session'`, bounded
`maxSchemaBytes`/`maxOutputBytes`, and `resume: false`, `branch: false`. `generateObject` supplies
the schema at the declared boundary: opening for session scope, start-turn for turn scope.
It owns `output`, `signal`, binding/start callbacks and native continuation control in those
inputs; supplying even an explicitly `undefined` reserved property is rejected.

With the lower-level API, a turn-scoped request applies only to that turn; omit `output` on the
next turn for ordinary text. A session-scoped request is an immutable opening binding inherited
by every turn. Supplying any turn `output` property, including the same schema or `undefined`,
cannot override or remove it. Steering cannot carry an `output` property. Requests to resume or
branch with structured output fail before native calls; ordinary resume/branch remain available
when separately supported. Schema-bound native continuations are not admitted. Admitted schemas
are detached frozen snapshots, so mutating the original object cannot alter running work.

Every `turn.completed` carries `payload.structuredOutput`: `not_requested`, `json` with a complete
object, or `unavailable` with a reason. Only a native `completed` outcome can contain `json`.
Native completion can still be `unavailable`, for example when output is missing or fails schema
validation. The validated runtime independently checks the terminal candidate against its exact
admitted schema and converts a well-formed mismatch into `unavailable/schema_mismatch` while
preserving the native outcome. Malformed envelopes, unsolicited output, duplicate terminals and
wrong identities remain contract failures. A stream ending without a terminal never manufactures
success. No partial JSON is exposed as a validated object, and there is no prose extraction,
model repair, automatic generation retry or provider/tool replay.

### Deadlines, requests and cleanup

`onOutput` observes the same reader owned by the helper and applies backpressure; it must not
acquire another reader. An optional `onRequest(request, { signal })` returns an exact
`AgentRequestResolution`; the helper validates/delivers it while continuing output. Honor its
signal when a request is retired or generation stops. Without a handler, a turn request fails as
`interaction_required`; the helper never fabricates approval, denial or an answer. Any opening
session-interaction handler remains an explicit `session.interactions` choice. A generation
helper supplies no new effect authority.

| Generation bound | Value |
| --- | --- |
| Overall timeout | Five minutes by default; `timeoutMs` is a positive integer up to one hour |
| Effective execution deadline | Earlier of the overall timeout and `turn.deadlineAt`; caller abort also stops generation |
| Output observer / request handler / response delivery | 30 seconds / five minutes / 30 seconds, each still bounded by the generation deadline |
| Active request handlers | 8 retained request records; a record remains owned while its callback/delivery is pending |
| Cleanup attempt | 30 seconds, retaining actual pending work for retry |

The schema/value profile caps each at 16,384 serialized UTF-8 bytes; the provider can advertise
smaller byte limits. Other shape and raw-candidate limits belong to the
[protocol profile](../agent-protocol/README.md#the-agenaioutput-schemav1-profile).
Successful return means stream settlement, local decoding and session cleanup all succeeded.
On abort or failure, the helper initiates native interruption when applicable and session close
before joining entered reader/observer/request work. An uncooperative callback remains owned;
its timeout is not proof it stopped.

| Error | Application handling |
| --- | --- |
| `AgentGenerationError` | Inspect `code`: `unsupported`, `interaction_required`, `generation_failed`, `decoding_failed`, `observer_failed`, `request_failed`, or `timeout`. A generation failure may carry the unavailable `reason` and bounded `issues`; request failure may carry the exact delivery `receipt`. |
| `AgentProtocolValidationError` / `AgentProviderContractError` | Correct input or adapter contract faults; they retain their existing public semantics. |
| Caller cancellation | Retains the runtime's operation-abort semantics after cleanup. |
| `AgentGenerationCleanupError` | Retain the original object and borrowed instance/registry; its `retryCleanup()` owns remaining work. It may carry `primaryError` and a validated `result`, but the original call has not succeeded. |
| `AgentProviderSessionCleanupError` during opening | Retain the exact original opening receipt and its retry callback. |

```ts
import { AgentGenerationCleanupError, AgentGenerationError } from '@agen-ai/agent-runtime/generation';
import { AgentProviderSessionCleanupError } from '@agen-ai/agent-runtime';

try {
  const title = await generateTitle(instance, workingDirectory);
  await saveTitle(title);
} catch (error) {
  if (error instanceof AgentGenerationCleanupError || error instanceof AgentProviderSessionCleanupError) {
    await error.retryCleanup(); // If it rejects, retain this same callable owner for recovery.
    throw error; // Cleanup recovery does not replay generation or change the original verdict.
  }
  if (error instanceof AgentGenerationError && error.code === 'unsupported') {
    showStructuredOutputUnavailable();
  } else {
    throw error;
  }
}
```

Do not serialize the error in place of retaining its callable cleanup owner or dispose dependent
resources while cleanup remains incomplete. A later application retry is a separate explicitly
chosen generation with its own effect and cost assessment. Generic ACP declares unsupported;
the public provider's exact opt-in Grok mapping and installed native qualification are described
in [`@agen-ai/provider-acp`](../provider-acp/README.md#structured-final-output).

## Lifecycle and ownership

1. Define an `AgentProviderDriver` with `defineAgentProviderDriver`.
2. Give caller-owned instance definitions to `createAgentProviderRegistry`.
3. Select a materialized instance by opaque `instanceId`.
4. Create, resume, or branch a provider session through its adapter. If supported and needed,
   supply the session-interaction handler on that opening input before calling the adapter.
5. Call `startTurn` and consume its single `outputs` stream incrementally. Submit human answers with
   the same execution's `resolveRequest`, which returns an independent delivery receipt. Neutral `AgentEvent`
   output carries bounded provider source evidence atomically. A `request.opened` output may also
   carry separately bounded, non-truncated provider request context for continuation; lifecycle,
   authentication, artifact, and standalone diagnostic evidence remain separate output variants.
   Artifact candidates may carry `providerRefs` to identify the provider item
   or conversation that produced them.
   Evidence reports an exact truncation reason. `originalDataBytes` is `null` when a structural
   collection, depth, object-key, cycle, accessor, unsupported-value, or inspectability constraint
   prevents honest measurement of the original provider payload.
6. Close sessions idempotently, then dispose the instance or registry.

Instance IDs never repeat in session calls. `workingDirectory` is resolved by the host and is not
an authorization credential. Create and branch implementations must invoke `onBindingCreated`
exactly once before returning the matching session. Capability-dependent operations use explicit
`supported`/`unsupported` discriminants, and the runtime rejects handlers that disagree with the
instance capability declaration.

Authentication is adapter-owned. The public runtime does not require an API key or prefer one
credential mechanism over another: an adapter may use an existing subscription login, an
interactive account flow, an API credential, or another provider-supported mechanism. The host
owns authorization to select that adapter and must keep provider-native credentials, account
paths, and login controls outside the public SDK contracts.

Sessions expose cohesive capability-matched ports:
configuration inventory and selection, typed operation inventory and invocation, managed-content
inventory, environment observation, collaboration spawn/control, and generated-resource access.
An unsupported declaration exposes exactly `{ kind: "unsupported" }`; a supported declaration must
expose exactly its typed handlers. Catalogs and results are parsed again at the runtime boundary,
bounded by the declaration, and correlated to the offered revision and caller-owned identity.

Collaboration controls such as `inspect` and `stop` can return a node snapshot
ahead of the application's output reader. The runtime validates the snapshot's
identity and lifecycle and can use it for later control calls. It validates
`collaboration.updated` against prior stream observations without advancing
that baseline from a control result, so unread updates still arrive in order.
A spawn result admits the node to the graph and establishes its identity.
The first stream event establishes the node's stream timestamp and lifecycle.
For active-node capacity, a terminal control result frees the slot for events
strictly after its terminal timestamp. Within the same timestamp, stream
order decides whether the node has already ended. A spawn consumes a slot
from its creation time, so unread events before the spawn retain their
original capacity order.

`onBindingCreated` and `onProviderExecutionStarted` are synchronous
acknowledgements. By default, a synchronous throw follows the binding cleanup or
execution admission rules for that call site. The runtime observes a
returned promise without waiting for it. On Node.js, a rejection publishes
`async_acknowledgement_rejected` on the diagnostics channel
`agen-ai:agent-runtime:acknowledgement-observer`. The diagnostic contains
only the code, callback name and provider key. Binding and execution continue
under the ownership established by the synchronous acknowledgement, including
in environments without Node.js diagnostics.
An execution start that a provider reports for a configuration selection, an
operation or a collaboration mutation has already begun natively, so the runtime
records it before calling the application's observer. Without a reporter, that
observer's synchronous throw is the application's failure like its rejection:
it publishes `sync_acknowledgement_threw` on the same channel, never reaches
the provider, and the operation still settles with the provider's result.

A materialized provider can supply `reportApplicationCallbackFailure` to
preserve native results when application binding, execution start or operation
output observers fail through the registry. The reporter receives the callback
name for each synchronous throw or rejected promise. The runtime continues
validating provider events and delivering every output after a callback fails.
An operation caller can leave a pending application output callback by
aborting its signal. The runtime continues observing the callback after
departure. If session close refuses a pending or later output, the operation
rejects with the session lifetime's `AbortError` reason, “The provider session
was closed.” It does the same when the provider rejects with that reason, which
its operation `signal` aborted with, or with an error carrying it. Output the
provider sends after the operation settled, or after its caller left, still
reaches the application's `onOutput` until the session stops, as described under
operation invocation below.

`isAgentRuntimeDeliveryRefusal(value)` tells a provider whether what a validated
`onBindingCreated`, `onProviderExecutionStarted` or `onOutput` threw or rejected
with is the runtime's own refusal of that delivery, which the application never
received, rather than the application's callback failing. It is true for exactly
the object the runtime raised, whatever its code: the session's stop
(`session_closed`), an execution report after its operation settled, a second
execution report or output before the first (`invalid_operation_result`), an
execution report or binding in a closed or unusable session (`session_closed`,
`session_unusable`), output that fails validation, and a binding that repeats,
is invalid or reuses its branch source. It is false for anything an application callback threw or rejected
with, even an `AgentProviderContractError` with the same code and cause, and for
copies, wrappers and errors carrying a refusal as their cause. A refusal is
never an application failure, so it gets no callback-failure diagnostic. With no
validated session between a provider and the application, every callback
failure is the application's and the predicate is false. A binding that arrives
after its opening failed is declined with the opening's own failure, which may
be the application's, so the predicate is false for it too.

`isAgentRuntimeSessionCloseReason(reason)` tells a provider why a signal the
validated session gave it aborted. It is true for exactly the reason the runtime
aborts with when it stops the session to close it, explicitly or automatically:
the session lifetime behind every operation's `signal` and every environment read
and watch, and the stop of a running turn's `signal` and its request answers. That reason is still a `DOMException`
named `AbortError`, with the messages “The provider session was closed.” or “The
session interaction owner was stopped.”, so existing checks keep working. It is
false for a caller's own abort reason, even an identical `AbortError`, and for
copies, wrappers and errors carrying it as their cause. A provider can so tell a
session close from a caller leaving followed by a close in the same job: the
runtime aborts the operation signals and then calls the provider's `close`, in
that order, within one synchronous step. The reason belongs to the session whose
stop issued it. An application can receive it, as the rejection of a call that
close stopped, and reuse it as its own abort reason on another session's
operation, environment read or watch, turn or request answer. That session's
provider then receives an unmarked `AbortError` with the same message instead,
so the predicate is false there and the provider takes it for the application's
abort; anything the call rejects with because of that abort carries the same
unmarked `AbortError`. Every other caller's reason reaches the provider as it is.

A binding callback may return a thenable for diagnostics or an incidental
value. With the reporter enabled, the runtime observes the return directly.
Otherwise the provider receives the original value, except that a returned
promise reaches it as one that fulfils as the observer's does: its rejection is
the application's failure, published once as `async_acknowledgement_rejected`
and never handed to the provider, which so cannot report it a second time. A validated request
resolution passes the exact caller signal or `null` if it received none.
When `callerSignal` is absent on a direct provider call, `signal` also conveys
the caller's wait.

Closing a validated session starts one cleanup. Joined callers can cancel their
own waits independently, while the same cleanup continues. Returning a turn or
sign-in iterator releases its reader while the session or provider retains
ownership of native cleanup. `throw(cause)` on either reader does the same and
then rejects with `cause`: it releases the reader at once, without waiting for a
pending `next()`, which resolves `done`, and starts the provider's native
cleanup. A turn's execution stops and the session's cleanup owner joins it; a
sign-in returns the provider's own iterator in the background. Neither waits for
that cleanup, and its failure stays observed.

A sign-in read that the release overtook still settles with the provider, which
counts a read it resolved as delivered. When that read hands over the attempt's
terminal progress (`completed`, `failed`, `canceled` or `expired`), the
application never received it, so the runtime reports it once: on Node.js it
publishes `authentication_terminal_unread` on the diagnostics channel
`agen-ai:agent-runtime:authentication-reader`, with only the code, the provider
key, the application's attempt ID and the terminal status. A terminal the reader
received, progress that is not terminal and output that fails validation are
never reported. A provider reports a terminal it could not hand to any read, so
each attempt's outcome reaches its reader or one report, never both.

Validated session close and registry disposal can resolve to an
`AgentCleanupOutcome`. Completion resolves to `undefined`. An outcome with
`kind: "cleanup_owed"` lists the outstanding work and leaves cleanup
retryable. The interim provider receipts `{ cleanup: "completed" }` and
`{ cleanup: "owed" }` map to those same outcomes. The interim owed receipt
identifies only provider cleanup, since it carries no resource details.

The cleanup helpers accept every receipt shape a close or disposal returns,
typed `AgentCleanupReceipt`: `undefined` (nothing returned) and
`{ cleanup: "completed" }` for completed cleanup, `{ kind: "cleanup_owed", owed }`
and `{ cleanup: "owed" }` for owed work. `requireAgentCleanupComplete(receipt)`
returns for completed cleanup and throws `AgentCleanupOwedError` with the
canonical outcome otherwise; `combineAgentCleanupOutcomes(receipts)` returns
`undefined` when none owes work, or one canonical outcome with every owed entry
in order. `parseAgentCleanupOutcome(providerKey, value)` validates an unknown
provider result into a canonical outcome: `undefined`, an object whose only own
key is `cleanup` with one of those two values, or a canonical owed outcome with 1
to 64 non-empty entries of at most 256 characters; anything else throws
`invalid_cleanup_outcome`. `agentCleanupOwed(owed)` builds a canonical owed
outcome. An interim owed receipt becomes the single entry `provider cleanup`.

Account-quota observation is an instance port beside the session adapter. Its four exact variants
are `unsupported`, `query`, `observe`, and `query_and_observe`; supported variants must expose all
methods named by their kind. Every operation receives an `AbortSignal`. The registry combines that
caller signal with the materialized-instance lifetime, parses every returned snapshot, closes an
observation iterator on cancellation or disposal, and preserves provider errors. Quota reads are
replaceable account state and never become model prompts, conversation events, turn output, or
execution authorization. A malformed or unavailable quota result cannot invalidate an otherwise
usable session.

Explicit iterator return and normal end join native cleanup for at most 1,000 ms; cleanup failure or timeout is observable. Cancellation or an existing provider failure keeps its original error while cleanup is still attempted. Iterator closure aborts its producer and removes listeners, and late native rejections remain observed.

Approval continuations are refusal-first. Before delegating to the candidate adapter, the
validated session proves that the request is still pending and unexpired and that a selected
`optionId` was offered by that exact request. Provider-emitted approval requests must correlate to
a live item or exact proposed-plan artifact. A scoped consequence must fit an exact advertised
persistence/scope mode; a provider-managed remembrance consequence requires
`providerManagedRemembrance: true` and retains explicit unknown duration and applicability.
A delivered answer does not prove that a provider wrote a remembered rule. Exact offered IDs,
once-only response entry, and uncertain-delivery fencing remain unchanged.
Present every offered option's decision and consequence, then return the exact option chosen by
the caller; options with the same immediate decision can have different consequences. A human
handler should run independently while the original `execution.outputs` reader keeps consuming
progress. Resolve on that same execution, inspect its receipt, and retain its output and cleanup
owners through terminal settlement. A remembered answer creates no SDK rule or future automatic
answer; later requests still need their own offered choice. An uncertain answer must not be replayed.

Item identities are monotonic throughout a turn, including every request
continuation: an adapter cannot restart an observed identity, change its kind, erase prior progress
through an unknown-status update, regress it from in-progress to pending, or revive it after a
terminal event or status. An `item.completed` event must carry `completed`, `failed`, or `canceled`
status. Completion-only snapshots remain valid when no earlier lifecycle event was observed.

A session reserves one turn execution synchronously at `startTurn`. Native execution stays lazy until
its first output pull; an unused handle has no provider effects. Separate sessions run concurrently.
The execution's `outputs` has exactly one consumer and one outstanding pull. Its ownership continues
across human requests until native terminal output, entered response/control settlement, and cleanup.

Materialization-scoped context usage remains monotonic only within one native provider process. A
provider that replaces that process emits a `process.started` lifecycle output as the explicit
boundary before reporting usage from the replacement. Validation then clears only the
`materialization` occupancy and compaction allowance; logical `session` measurements remain
continuous.
`startTurn(input)` returns `{ turnId, outputs, resolveRequest, input? }`. `outputs` preserves per-output
backpressure and stays open during `waiting_for_request`; the consumer can call
`execution.resolveRequest({ resolution })` as soon as it receives `request.opened`, before its next
pull. A later queued waiting observation cannot revive an already answered request. No response
creates or acquires another output stream.

`resolveRequest` returns one of these delivery receipts:

- `{ status: "delivered" }`: the provider-owned handler accepted the exact canonical answer or step.
  This includes a mapped form-intent step whose later field answer is still pending. It does not
  establish a universal transport write, model consumption, effect completion, or turn success.
- `{ status: "rejected", requestState: "pending" | "unavailable", error }`: the provider definitively
  refused this answer. Only `pending` preserves that exact callback's answerability; `unavailable`
  retires it. Neither value terminalizes the original output owner.
- `{ status: "delivery_uncertain", error }`: native delivery started without definitive acceptance
  or refusal. Further mutation and replay are forbidden; the original output/cleanup owner remains.

Local parsing, request correlation, expiry, and pre-abort failures reject with their precise original
errors before candidate entry. Validation atomically claims an answer before invoking the optional
synchronous `onProviderExecutionStarted` observer and then the candidate. The runtime strips this
observer from candidate input. A throwing observer prevents native entry and preserves the request
only while it remains answerable. An unexpected candidate response exception carries
`AgentProviderDelegatedOperationError` with `operation: "resolve_request"` and started-execution evidence;
it also forbids further mutation. Concurrent duplicate answers cannot enter the provider twice.

The turn input has the same synchronous start observer at its lazy candidate-entry boundary, after
prechecks pass. Abort or iterator return before the first pull releases the reservation without
poisoning the session. An aborted old handle rejects on a later pull. Abandoning an entered output
consumer stops admission and closes its native owner; an incomplete stream makes the session unusable.
Interruption remains a session control: dispatch acceptance leaves the original stream open to
observe actual native cancellation completion. Its `AgentProviderTurnInterruptionResult` carries only
status and optional error; interruption cannot return turn output. A reserved turn rejects interruption
with `active_turn_mismatch`, including after iterator acquisition; the first pull must enter the provider.
Abort or return cancels a reservation locally. Request admission is suspended while interruption is
being dispatched. When all overlapping dispatches return, the original request can be answered if
the execution still owns it. A native withdrawal or terminal event retires the request.

Close first stops admission, signals cancellation, and initiates native quiescence; it then joins
entered output/response work and drains host callbacks before releasing resources. Native close is
initiated before joining acknowledgments that depend on it. A failed close keeps the stopped owner
and host binding retained while close remains retryable. Successful close and disposal are idempotent.

A provider's `close` and its driver's `dispose` return by their own deadline. One that returns with work still owed
says so with `agentCleanupOwed(owed)`, `{ kind: 'cleanup_owed', owed }`, naming that work in at most 64 entries of at
most 256 characters; returning nothing means the cleanup completed, and any other value is a contract error
(`invalid_cleanup_outcome`). The session stays closed to new work either way. `session.close` returns the owed
outcome, and while work is owed each later `session.close` calls the provider's `close` through again rather than
caching a success; only a provider close that returns nothing completes it. One provider call runs at a time: every
cleanup owner (the validated close, with or without interaction handlers, an instance's disposal, the registry's, and
a provider's own, such as Codex's `close` and `dispose`) enters each call through one shared step, exported as
`enterCleanupAttempt` with its default `AGENT_CLEANUP_DEADLINE_MS`, in one order: a call while an attempt is under way
joins it before checking its own input; otherwise the call checks its input, arms its deadline, publishes its attempt,
and only then runs the stop's abort listeners and starts the attempt. So a close or disposal reentered from a listener
joins the attempt under way, whatever its own reason or signal, an already canceled one included, only the first
caller's reason reaches the provider, and the time the listeners take, a synchronous one advancing the clock included,
counts against the deadline. Each joined registry close caller waits with its own signal. A caller whose signal aborts
leaves at once: on the registry its `close` rejects with its own abort reason (an `AbortError` when that reason is not an
`Error`), while a raw driver's close may instead return `cleanup_owed`. Either way the callers that remain keep waiting
and receive the attempt's actual outcome, and a departing caller is never told the cleanup completed. A registry caller
whose signal had already aborted has no wait to keep: it joins a close under way without changing it and rejects at once
with its own reason, as it does when no close is under way or one has completed, and it leaves an interaction failure
the close reports for a caller that waits. The provider
receives a shared observation signal that aborts when the last live caller leaves, on every run of its close. That
includes the close the runtime starts itself, when a turn's reader leaves mid-turn or the session fails: the runtime's
own close waits through its first run, so a close nobody joins is observed to its end, while an explicit caller that
joins it and leaves before it returns ends the observation, and the provider owes that caller its late reports. A
caller that joins and stays receives the outcome, and nothing is reported. The provider retains native cleanup
and reports receipts that settle after callers leave through its late-outcome path. At the deadline the step aborts the attempt's deadline signal, lets what hears it run
for one turn, then returns what is still owed; an attempt that settles in that same instant returns its own outcome.
No cleanup owner arms a timer or races a deadline outside the step. Only a caller's own wait listens for that caller's
abort, and it ends only that wait: the cleanup work itself never listens for a caller's abort. Each public `session.close` and instance `dispose` also returns by the session interaction cleanup
bound (`DEFAULT_AGENT_SESSION_INTERACTION_LIMITS.cleanupTimeoutMs`, 30 seconds) whatever it waits on: a provider that
does not return, the session's own work, or the host binding release the application holds. At that bound a session
without interaction handlers returns `session close: provider close`, `session close: session work` or
`session close: host binding release`, an instance `instance disposal`, and the attempt goes on for the next call to
join; a session with interaction handlers keeps its cleanup error with `retryCleanup` at its own `cleanupTimeoutMs`.
`retryCleanup` repeats only a close whose input was validated: a close refused for its input, or canceled before its
attempt began, exposes no retry and never reaches the provider.
Registry disposal starts every instance's disposal at once and settles each, within a deadline of its own through the
same step: at it, every instance's disposal counts as it stands then, so instances whose own deadlines fall in that
instant give the same result as they would a moment later, and an instance whose disposal is owed is
`dispose_owed`, and the registry's `dispose()` returns the combined outcome with each entry prefixed by that instance's
ID, each instance keeping its own 64-entry bound. When an instance's disposal fails it throws
`AgentProviderRegistryCleanupError` (`instance_cleanup_failed`) with the failed `cleanupFailureInstanceIds`, the other
instances' owed work as `cleanupOutcome` and `retryCleanup`, which disposes again; a later `dispose()` does the same.
A registry creation that fails after materializing instances disposes them all at once; when any of them failed or still
owes work, its error is an `AgentProviderRegistryCleanupError` that names them in `cleanupFailureInstanceIds`, reports
the owed work as `cleanupOutcome`, and carries `retryCleanup` for them. A retry that fails again rejects with a new
`AgentProviderRegistryCleanupError` (`instance_cleanup_failed`) with its own `retryCleanup`.
Generation cleanup, opening cleanup and host binding release count an owed outcome as a failure
(`AgentCleanupOwedError`, carrying the `outcome`) and keep their retry owners.
If the starting call’s `begin` throws, callers awaiting its published attempt receive the error, and a later call can retry.

Hosts can call `getAgentProviderNativeTurnOutputEnd(execution)` from `@agen-ai/agent-runtime`.
It returns a promise only for the exact execution object from the same runtime instance. Copies,
wrappers and provider-created executions return `undefined`. An execution aborted before entry
leaves the promise pending. The promise resolves after `next()` returns `done` without a prior
rejection, `return()` returns `done` on a still-suspended iterator, or session closure is confirmed.
A rejected `next()` or a `return()` after that rejection leaves settlement to confirmed closure.

Ordinary answers past a request's `expiresAt` fail locally. A canonical `canceled` resolution still
checks the live handler's availability; expiry alone cannot establish delivery. Terminal observation
fences new answers even while an entered response is settling, and waiting observations cannot
reopen an older request. A host must cancel human decisions when their execution ends and join
those tasks during cleanup. Keep the session or exact opening-cleanup receipt if cleanup fails;
disposing its registry or host resources before quiescence would lose the retained owner.

`runtime.retrying` reports a retry already owned by the provider on the active turn or operation. It preserves
turn ownership, pending requests, and per-output backpressure; it neither starts another execution
nor completes the turn. It is rejected before `turn.started`, after `turn.completed`, after a
`final_diff` terminal materialization on a turn. Current source also admits it through an owned
session operation's awaited `onOutput`, with the exact `observationTurnId` and no `turn.started`. The event's neutral
failure category and recovery hint describe the observed condition. A recovery hint never authorizes
replaying work or changes an uncertain execution outcome. Contract failures, delegated-operation
started evidence, and retained cleanup responsibilities remain separate from those failure values.

When context usage is advertised, the validated session enforces the declared measurement scopes
across turns. Identical consecutive samples are rejected. Occupancy may decrease only after a
completed advertised compaction item; the next accepted sample consumes that allowance. Context
output remains subject to the same per-output backpressure and terminal ordering as every other
provider event.

Token usage arrives as `usage.observed` on the existing turn `outputs` reader or an owned session
operation's `onOutput`; there is no separate usage reader and `close()` returns no usage. The
envelope `turnId` is the delivery turn, not the accounting scope. The validated session admits each
observation into one ledger per session: it must match a declared view, scope kind, reported
counters and attribution kinds, keep its identity stable on replay, and respect snapshot epochs,
revisions and finality. It is admitted after a `final_diff` and before the terminal event, never
after it. Configuration results carry no observation turn and reject usage. Unsupported, foreign,
conflicting, malformed and regressing usage fails the turn with its `usage_*` contract code;
over-bound usage reports `usage_capacity_exceeded` and abandons the session through its close
owner. Valid `unavailable` counters never change a native success. Collaboration usage may
reference only a scope this session has already admitted. Providers that learn usage before any
output path exists retain it with `createTokenUsagePendingBuffer` (64 observations, 256 KiB, in
arrival order) and drain it onto the next delivery turn; an open and close without output
publishes nothing.

Turn and model-call scope references must identify an SDK turn that entered execution in this
session generation. Later delivery may refer to an earlier entered turn. Known new-work turn
counts cannot exceed the entered-turn census; historical totals remain independent of that
bound. Usage-enabled sessions retain at most 4,096 distinct entered turn IDs without eviction;
reuse rejects as `usage_scope_mismatch`, and exhaustion rejects as `usage_capacity_exceeded`.
Operation settlement waits for the callbacks entered before it, including consumer delivery; output
after it is admitted as described under operation invocation, and close stops admitting output.

The session's internal ledger is not exposed. A consumer that wants totals keeps its own with the
`/usage` reducer: admit each `usage.observed` event, then call `summarizeTokenUsageView` for one
declared view ID. `total` folds that view's scopes and keeps each counter's precision. Deltas and
fresh-zero snapshots measure `newWork` directly; historical snapshots require an exact,
comparable baseline before subtraction. An unknown origin leaves new work unavailable. An absent summary means
no observation, never zero. The [usage example](../../examples/usage/README.md) runs eleven
deterministic scenarios, and [UPGRADING-TO-AGENT14.md](../../UPGRADING-TO-AGENT14.md) covers
migration from V13.

When `capabilities.turns.steer.kind` is `supported`, the session exposes `steering.steerTurn`. Steering accepts
the existing turn ID plus the same canonical `parts` and optional `summary` used to start a turn.
It requires provider entry on the first output pull; a reserved or merely acquired execution rejects
steering with `active_turn_mismatch` without calling the provider.
It does not create or own an output stream: model output continues on the original execution's
`outputs` iterator. A receipt of `accepted` confirms the dispatch while native evidence is pending.
`delivered` confirms consumption. `rejected` and `delivery_uncertain` carry a bounded neutral error.
A provider must use uncertainty when delivery
may have started but its authoritative acknowledgement was lost; callers cannot safely replay that
result. A returned `delivery_uncertain` makes the validated session unusable for further mutation.
`isAgentProviderSessionUsable(session)` reports that fence for a session the runtime validated: it is
false once an operation the runtime could not settle (an uncertain steering or request resolution, a
failure after an interruption's dispatch, a stopped turn) or a close made the session unusable, and a
host closes such a session before it uses it again.
Steering and interruption inputs take the same optional synchronous `onProviderExecutionStarted`
observer: the validated session calls it after its own checks, in the tick it hands the call to the
provider, and strips it from the provider's input. A call that rejects without it was refused before
any native effect (for example steering while a request is open, or interrupting a turn already
terminal); one that rejects after it may have reached the harness.
Keep its original output reader owned while it drains toward terminality; a pending request does not
end that stream or restore mutation authority. Close the unusable session to quiesce work that cannot
finish without another response, then rematerialize before further work. The validated runtime preserves pre-delegation
validation and abort errors unchanged, while
provider-delegated steering failures throw `AgentProviderDelegatedOperationError` with the original
cause and explicit started-execution evidence so a host can retire the unusable session. Platform
scheduling and provider-native queue modes are intentionally outside this SPI.

Current source reserves the shared execution slot for `idle_session`/`immediate` operations after
descriptor validation, through native settlement and awaited output acceptance. Caller turns and
native continuations cannot overlap that reservation. Exact cached idempotent results are returned
before reserving another execution. Close stops admission and initiates native quiescence before
joining entered operation work; failed cleanup retains its stopped owner for retry. The join covers the
provider's operation, never the application's own output callbacks: once the close begins, an operation
stops waiting on an `onOutput` the application has paused, so that pause holds no close, and a
callback that fails later is still recorded. The provider's promise for that output then rejects with
`AgentProviderContractError` code `session_closed`, an outcome no provider can take as the application's
acceptance; a provider that does not await an `onOutput` must still observe its rejection. Output, or an execution
report, that reaches an entered operation's callbacks after the session's stop began is refused the same way, before
any translation. A provider that passes such a refusal on, that rejects with the reason the close aborted its operation
`signal` with (the one `isAgentRuntimeSessionCloseReason` recognises), itself or carried as an error's `cause` or in an
`AggregateError`, or that completes or throws once one of its outputs was refused so, ends the operation as the session's
close did: `invokeOperation()` rejects with the `AbortError`
`The provider session was closed.`, never as a completion, a failure of the application's own callback,
`AgentProviderDelegatedOperationError` or the provider's exception. A failure of the provider's own before any of its
outputs was refused stays its failure, an `AgentProviderDelegatedOperationError` once execution started, even when the
close caused it: the provider's own error, or a copy of the close's reason, is not the close. This lifecycle
correction and operation retry observations were included in published `0.4.3`, using its
Agent Protocol V12 and operation SPI; current V14 source retains that behavior.

Discover the operation through `session.operations` and its offered descriptor, using an exact
application-configured ID. Pass the descriptor revision as `expectedRevision`, its exact fields,
a fresh invocation ID and an independent observation correlation; the catalog revision is a
different value. Confirmation is host-owned. A completed result proves command completion, while
an accepted completed `context_compaction` item proves an observed compaction effect. Do not infer
effects from English output text, manufacture token savings, or replay an uncertain operation.
The exported repository's `examples/operations.ts` demonstrates these cases against public APIs
and is compiled and executed in the isolated packed-consumer gate.

Configuration selection, operation invocation, and collaboration mutation use the same execution
receipt rule: stale or malformed input fails before provider delegation, while any failure after
the candidate reports execution start is wrapped as `AgentProviderDelegatedOperationError` and
makes the session unusable, unless the session's close ended it as described for operations above.
The candidate's report commits the start boundary before the host observer runs, since native execution
has begun; the observer's failure is the application's, never
the provider's or the operation's. A request answer's and a turn's observers run before the runtime
enters the provider, so there a throwing observer still prevents native entry. Every
execution-start observer the runtime calls (a turn's, a request answer's, an operation's, a selection's, a
collaboration mutation's and an environment read's) is synchronous: a promise it returns is observed and discarded, so
its rejection is never unhandled.
Operation invocation also carries a caller-owned `observationTurnId` and an optional `onOutput`
sink. An adapter must await that sink for every operation observation. The validated runtime
admits only operation-scoped progress, context, compaction, operation, resource, warning, error,
and diagnostic events; it enforces the exact session/observation-turn correlation, immutable
identity, declared bounds, forward-only lifecycle transitions, and per-output backpressure before
the operation result may settle. Collaboration and generated-resource observations retain the
same correlation and lifecycle validation at their respective ports.

An operation's output reaches the application after the operation settles too. A caller's abort
still ends its own wait at once, and the result still settles once, but the provider's later output
for that operation, such as a started item's closing `item.completed` or a `usage.observed` sent
during native teardown, is validated against the same observation, in the order the provider sends
it, and passed to the same `onOutput`. Its acceptance waits for that callback unless the caller has
left; a failed callback is reported as before and changes no result. Output also keeps reaching the
application in a session another operation made unusable, which only refuses new execution. What
the runtime still refuses is output before the execution report, output that fails validation
(including output for another operation, session or observation turn), and everything once the
session's stop began, which follows the close rule above.

Once the session stops, no provider output reaches an operation's application any more. So, after
its close's stop, the runtime itself completes every item an operation's `onOutput` received as
started or updated and never saw end: it delivers `item.completed` with status `canceled`, built from
the last snapshot that callback received (the same item ID, kind, details, provider references and
observation turn), so no item stays open. This holds whether the operation was still running or had
already settled. These completions are delivered synchronously within the stop, before the
provider's `close` is called, and a failure of the callback is reported through
`reportApplicationCallbackFailure`, or without a reporter published as
`runtime_completion_rejected` on the acknowledgement diagnostics channel.

## Input during an owned execution

The runtime offers optional provider-neutral input on a caller-started
execution. **No public native provider ships with support for this domain.** Public ACP,
including Grok compositions, remains unsupported. Positive native qualification belongs only to
a separately controlled private Claude SDK `0.3.309` / Code `2.1.309` diagnostic composition on
Linux x86_64 / Node `24.18.0`. That evidence does
not qualify production/fleet execution, subscription authentication or billing. Other features'
provider selections and qualification remain independent.

An adapter optionally declares `executionInput?: AgentExecutionInputSupport`. An execution
optionally exposes `input?: AgentExecutionInput`; absence and `{ kind: 'unsupported' }` both mean
unsupported. Check `execution.input?.kind === 'supported'` before calling `sendMessage`. A supported
port must match the adapter's delivery, consumption reporting, input and limit declaration.
Legacy adapters can continue omitting the domain. Executions adopted from session human-response
native continuations expose input as unsupported even when caller-started executions support it.

The runtime root exports `parseAgentExecutionInputMessageId` and all six execution-input types:
`AgentExecutionInputMessageId`, `AgentExecutionInputMessage`, `AgentExecutionInputSupport`,
`AgentExecutionInput`, `AgentExecutionInputReceipt` and `AgentExecutionInputOutcome`.

```ts
import {
  parseAgentExecutionInputMessageId,
  type AgentExecutionInputMessage,
} from '@agen-ai/agent-runtime';

const message: AgentExecutionInputMessage = {
  messageId: parseAgentExecutionInputMessageId('conversation:42:requirement:2'),
  parts: [{ type: 'text', text: 'Include the corrected requirement in the owned task.' }],
};
```

Message IDs are branded separately from turn and human-request IDs. The parser accepts canonical
nonempty text up to 256 characters, without outer whitespace or control characters. Use a fresh ID
for every submission; parsing does not make the provider idempotent.

The delivery contract is `current_or_owned_continuation`: the message can be consumed in the
original native command or an additional native command owned by the same SDK execution. It keeps
one turn ID, output reader and cleanup owner. Existing `capabilities.turns.steer` /
`session.steering.steerTurn` retains strict running-native-command semantics. Do not substitute
input for steering or manufacture a fallback turn when input is unsupported.

`sendMessage({ messageId, parts, summary?, signal? })` accepts text only and returns one of:

| Receipt | Meaning |
| --- | --- |
| `accepted` | The native handler authoritatively acknowledged the exact submission. Includes `settled: Promise<AgentExecutionInputOutcome>`; does not establish consumption, compliance or completion. |
| `rejected` | Definite refusal to admit the message, with a bounded `AgentError` and no settlement promise. The original execution remains owned. |
| `delivery_uncertain` | Delivery may have started without an authoritative acknowledgement, with a bounded `AgentError`. The runtime fences further mutation while the original output reader can still drain. Never replay the message. |

An accepted receipt settles to `consumed` with its `messageId`, original SDK `turnId` and
`placement: 'original_native_command' | 'owned_native_continuation'`, or to `unconfirmed` with its
`messageId` and reason. The unconfirmed reasons are `provider_does_not_report_consumption`,
`closed`, `interrupted`, `native_failed` and `correlation_lost`; that variant has no turn ID or
placement. Only support declaring `consumptionReporting: 'message_ids'` can report `consumed`.
Support declaring `'unavailable'` may report `provider_does_not_report_consumption` instead.
An unconfirmed outcome preserves acceptance and does not prove non-consumption. Attributed
consumption still does not prove the model obeyed the instruction. These in-process receipts and
promise handles are not wire or persistence formats and grant no permission or tool authority.

Start the sole `outputs` reader before sending, then keep it running during both the receipt and
settlement waits. `startTurn` reserves the existing execution slot synchronously, but provider
entry is lazy until the first output pull. A retained handle or acquired iterator is insufficient.
Input on a reserved, idle, stale, completed or closed execution rejects before provider entry.
There is no idle-session input method; use ordinary `startTurn` when idle. A structured-output
turn or schema-bound session, a pending turn human request or its unsettled response, and a live
session interaction also reject input before native entry. Admitted continuations remain in the
same execution slot through settlement; native result frames cannot end ownership prematurely.

| Bound | SDK ceiling; a provider may declare a smaller positive limit |
| --- | --- |
| Outstanding entered/accepted messages awaiting actual settlement | 2 per execution |
| Entered messages, including definite provider rejections | 16 per execution |
| Buffered messages | 1,048,576 serialized UTF-8 bytes across message IDs, parts and summaries, excluding signals |
| Message identity retention | 4,096 IDs and 1,048,576 UTF-8 ID bytes per session generation |
| Receipt observation / input drain | 30 seconds / 30 seconds; actual entered work remains owned |

Existing turn-content validation also applies, including its 1 MiB plus 16 KiB serialized content
envelope. Execution input additionally rejects images/content references and must fit its stricter
buffered-envelope limit. After candidate entry, rejected and settled IDs stay reserved for the
session generation. Local duplicate, capacity and census failures use
`execution_input_identity_reused`, `execution_input_capacity_exhausted` and
`execution_input_identity_limit_exceeded`; census exhaustion initiates owned cleanup. Malformed
input and pre-abort failures preserve their pre-entry errors. Provider-invoked failures can throw
`AgentProviderDelegatedOperationError` with `operation: 'send_execution_input'` and started-execution
evidence. Post-entry abort or a lost receipt can mean uncertain delivery.

For a complete runnable caller flow, use
[`examples/execution-input`](../../examples/execution-input/README.md) in the public SDK checkout:

```sh
pnpm exec tsx examples/execution-input/main.ts
```

Its caller-owned teaching provider uses the actual runtime validator and no native process,
model, credentials, network, tools or storage. Five synthetic scenarios cover consumed,
unconfirmed, rejected, uncertain and unsupported input. `application.ts` waits for `turn.started`,
checks support and keeps the original reader progressing through both waits. Its result and
reader-join handles preserve ownership on failure. `main.ts` starts session close before joining
the reader, then disposes the instance; cleanup failure retains its callable retry owner. The same
source is compiled and run from the installed tarballs. Synthetic success qualifies no native
provider mapping.

On uncertainty, stop mutation, retain the reader and close the unusable session when needed.
Do not resend, steer, interrupt or start another turn to simulate delivery. Close starts native
quiescence before joining entered input, output and callbacks; elapsed observation time does not
prove they stopped. Keep the session or exact opening cleanup error and dependent instance,
registry and host resources until cleanup succeeds. Retry joins that same cleanup owner without
replaying input; rematerializing does not authorize an uncertain message's replay. This optional
runtime domain adds no Agent Protocol change, private wire change or persistence migration.

## Session-lifetime interactions

An adapter can offer a decision, form or plan review outside a model turn through
`sessionInteractions`. Support is separate from portable turn capabilities: absence means
`{ kind: 'unsupported' }`. Supported adapters declare exact
`{ openingOperation, requestKind }` mappings, `producerOwnership: 'exclusive'` and supported
`humanWait` modes. Create support does not imply resume or branch support. Supplying a handler
or policy for an unsupported mapping rejects before candidate opening.

Driver authors implement `AgentProviderAdapter` with candidate opening inputs
`AgentProviderCreateSessionInput`, `AgentProviderResumeSessionInput` and
`AgentProviderBranchSessionInput`. The runtime installs their producer facade before entering
that opening. Registry consumers receive `AgentValidatedProviderAdapter` in a
`ValidatedMaterializedAgentProviderInstance`; they use `AgentCreateSessionInput`,
`AgentResumeSessionInput` and `AgentBranchSessionInput`. These types separate provider offers
from application handlers. Revalidating an adapter retains its original candidate ownership.

Install `interactions.onRequest` before opening. The application callback receives a bound
`AgentSessionInteraction` containing its immutable portable request, observed deadline,
eligibility signal, terminal promise and `respond` capability. Narrow `request.kind` before
reading workspace targets, form fields or the exact plan snapshot. Responses are tagged by
kind and validate the offered choice and action; forms validate field answers, and plan
responses validate plan ID and revision. Only revision accepts required nonblank feedback.

For an already selected validated `adapter`, host-owned `openingInput` and UI-owned map:

```ts
import type { AgentCreateSessionInput, AgentSessionInteraction } from '@agen-ai/agent-runtime';

const pending = new Map<string, AgentSessionInteraction>();
const input: AgentCreateSessionInput = {
  ...openingInput,
  interactions: {
    onRequest(interaction) {
      pending.set(interaction.request.requestId, interaction);
    },
  },
};
const session = await adapter.createSession(input);
// Narrow request.kind and present the actual offered choices before answering.
// A workspace decision uses respond({ kind: 'decision', choiceId }).
// Retire the UI entry when interaction.signal aborts; keep entered receipt ownership.
```

A handler can return after handing the capability to an owned UI, or return a promise whose
actual work remains tracked. Opening may return while a request remains pending. Session
requests do not become `AgentEvent` request outputs or execution `resolveRequest` calls.
The complete public [lifecycle example](../../examples/lifecycle-interactions.ts) opens with a
pending decision, selects a synthetic decline and joins cleanup without a model turn. It needs
only the core protocol/runtime dependency closure. An ordinary noninteractive opening omits
`interactions`; no automatic answer policy is installed. A provider requiring a handler must
reject that opening. Authentication retains its separate bounded owner.

`respond` allows one unsettled response attempt per request:

| Receipt | Meaning |
| --- | --- |
| `delivered` | The provider-owned handler accepted the exact response. This does not prove model consumption, continuation start, successful effects or persistence. |
| `rejected` with `requestState: 'pending'` | Definitive refusal permits a later attempt only if the request remains live. A concurrent response also receives pending refusal without entering overlapping delivery. |
| `rejected` with `requestState: 'unavailable'` | The request cannot be answered again. |
| `delivery_uncertain` | Entered delivery did not establish acceptance or refusal. Mutation is fenced; retain cleanup and do not replay the response. |

Terminals are `answered`, `rejected`, `delivery_uncertain`, `withdrawn`, `expired`,
`session_closed` and `failed`. `answered.response` retains accepted kind, choice and action,
plus plan ID/revision where applicable; it does not duplicate form values or revision feedback.
`expired.source` distinguishes provider expiry from host policy. A terminal ends answer
eligibility, independently of an entered attempt's receipt. A delivered or rejected/pending
receipt racing withdrawal remains unchanged and cannot restore the retired request.

Local parse and pre-abort errors remain precise before provider entry. Entered response
exceptions or observation timeout return uncertainty. Successful cleanup cannot establish
whether an uncertain answer was accepted or authorize replay. Eligibility abortion, terminal
settlement and promise observation are not proof that producers or callbacks have joined.

### Human waiting and retention

Omitting `humanWait`, or selecting `{ kind: 'bounded' }`, retains the finite default.
The only numeric human timeout is `limits.requestTimeoutMs`. An explicitly supported
`humanWait: { kind: 'until_withdrawn_or_closed' }` installs no SDK human timer. Supplying a
`requestTimeoutMs` property in that mode rejects before opening, even when it equals the
default. The producer facade omits that property in unbounded mode.

The descriptor's optional `expiresAt` means actual provider expiry. At validated offer time,
the runtime fixes `interaction.deadline` to the earlier provider expiry or bounded host policy;
provider expiry wins a tie. No provider expiry and no host timer yields `{ kind: 'no_deadline' }`.
Presentation delay and queue residence do not restart this deadline. Expiry never fabricates an
answer. Without independently qualified provider-local survival semantics, expiry initiates
owned shutdown. Exact withdrawal remains distinct from expiry or general transport failure.

| Limit | Default | Allowed override |
| --- | --- | --- |
| `maxRetainedRequests` | 8 | 1 to 32 |
| `maxRetainedBytes` | 524,288 bytes | 65,536 to 2,097,152 bytes |
| `requestTimeoutMs` in bounded mode | 300,000 ms | 1,000 to 1,800,000 ms |
| `responseTimeoutMs` | 30,000 ms | 1,000 to 120,000 ms |
| `cleanupTimeoutMs` | 30,000 ms | 1,000 to 120,000 ms |

Retained descriptor bytes include each immutable plan snapshot once. Separately bounded
response material remains charged to its single unsettled attempt. Terminal requests stay
retained until actual native terminal, response and presentation callback work drain.
Unknown fields, fractional values and out-of-range overrides reject. Human-wait policy does
not remove response, preparation, cleanup, authentication, transport or capacity bounds.
All turn and session request IDs share the fixed session-generation census of 4,096 IDs and
1 MiB of UTF-8 identity bytes; tombstones are not evicted to grant reuse.

### Native continuations

A response that can start native work uses a provider `prepared` interaction. Effect-free
`prepareResponse` receives the exact parsed response and runtime-owned attempt identity.
It returns either `no_continuation` or `native_continuation`, with once-only `dispatch` and
idempotent predispatch `cancel` operations. Direct interactions may only deliver responses
that cannot start execution. A known no-work action does not reserve an execution.

The application installs `nativeContinuations.onExecution` before opening. Exact support
includes the opening operation, request kind and timing; it does not imply other combinations.
When preparation selects a continuation, the runtime synchronously reserves the same slot
used by caller `startTurn`, allocates a turn identity and adopts the candidate through ordinary
output validation. It never creates a synthetic caller prompt or calls candidate `startTurn`.

The host must actually call `next()` on the supplied execution's sole output iterator. Merely
retaining the handle or acquiring an iterator is insufficient. The parked wrapper pull proves
reader readiness without touching the candidate iterator before dispatch. A handler may await
that first output: dispatch does not wait for callback fulfillment. After readiness, runtime
rechecks exact request, attempt, opening, deadline and slot ownership before entering dispatch.
Output produced during dispatch stays on that original reader.

One fixed 30-second window covers preparation and reader readiness from response claim.
Predispatch failure cancels and joins allocated source/callback ownership before releasing the
slot. Failed cleanup retains the stopped owner and its retry handle. A started execution uses
normal session quiescence and output cleanup. The independent continuation `outcome` reports
`started` or `not_started`; a delivery receipt proves neither. Missing outcome cannot free a
slot or rewrite a delivered receipt. One dispatch-anchored response deadline observes both
receipt and outcome; uncertainty fences mutation without dropping either owner.

Opening timing is explicit: `after_open_return`, `before_open_return`, or `before_binding`.
The opening owner exists before candidate entry and transfers atomically after exact binding
validation. Exceptional data awaiting binding is limited to 16 envelopes, 1 MiB and 30 seconds.
It cannot invent a binding or route output by working directory. Core timing support does not
qualify a native provider mapping; select only that provider's explicitly supported tuple.

### Close and retained cleanup

Close fences opening/session admission and starts native quiescence before joining preparation,
responses, output and callbacks. A callback ignoring abort remains owned. Host binding and
installation resources are released only after actual native cleanup and joins succeed.
The opening signal applies until adoption; later cancellation belongs to the returned session
or response owner.

If opening fails with incomplete cleanup, call
`isAgentProviderSessionCleanupErrorFor(error, openingInput)` with the exact original object.
Retain the matching `AgentProviderSessionCleanupError` and its bound `retryCleanup()`; keep
registry, instance, host resources and installation references until it succeeds. A returned
session with failed close likewise retains cleanup through that session and its cleanup error.
An observation timeout cannot detach actual work. Retry joins the same owner without opening
another session or resending a response. Serialized errors and request IDs cannot restore
callable cleanup or response authority. Adapter authors preserve failed opening ownership with
`createAgentProviderSessionCleanupError({ openingInput, providerKey, errors, retryCleanup })`.

## Session-local host tools and instructions

A host can pass an optional `AgentSessionHostBinding` when creating, resuming or branching a
session. The binding contains tool definitions, an invocation callback, optional instructions and
an idempotent `release` callback. Its callbacks close over host authorization; model arguments do
not supply that authority. This is an additive runtime SPI. It does not enable managed delegation
or change native collaboration by itself.

The optional `@agen-ai/agent-orchestration` package sits above this SPI. It owns managed target policy,
scoped tools and generated delegation guidance; the runtime has no dependency on that package or
its explicit MCP transport. A parent's end-turn boundary leaves its session binding alive and does
not cancel independently owned children. AgenAI Workspaces preferences and Hostd production
integration remain separate product work.

An adapter declares `hostBinding` support, its `callback` or `mcp` transport, and the instruction
placements it can materialize. Missing support means unsupported. `system` and `developer`
placements require the corresponding trusted native channels; `tool_context` means tool/server
guidance. The runtime rejects unsupported requests before native session creation. Adapter authors
must reject collisions with their native tools and actually install the requested binding.

Tools use a bounded, closed JSON Schema 2020-12 subset: objects with declared properties and no
additional properties, bounded arrays and strings, finite numbers, safe integers, booleans and
null. Root schemas declare the dialect. References, remote loading, regular expressions, coercion
and executable validation are unsupported. A binding allows up to 32 tools, 64 KiB of definition
data, 32 KiB argument/result envelopes and 16 concurrent callbacks. Runtime validation precedes
callback entry and validates returned results; callback exceptions become sanitized tool errors.

Every opening needs a fresh binding object, including resume and branch. The validated opening
claims a minimally valid binding before other opening checks. After that claim, opening failures
own cleanup; malformed minimal bindings remain caller-owned and a duplicate claim cannot release
the original session's binding. `validateAgentSessionHostBinding` validates metadata without claiming it. Explicit transport
adapters can reuse `validateAgentHostToolInvocation({ binding, invocation })` against that validated
metadata and `validateAgentHostToolResult(value)` without duplicating the bounded schema interpreter.
These pure validators do not invoke callbacks, claim leases or provide lifecycle ownership.

If a provider opening fails before returning a session and native resources are still pending,
throw `createAgentProviderSessionCleanupError({ providerKey, openingInput, errors, retryCleanup })`.
`openingInput` must be the exact context object received by the create/resume/branch port. The
validated adapter adopts only that exact identity and provider key, stops new host callbacks, and
retains the original binding. Explicit cleanup retry first quiesces provider resources and then
releases the binding; propagation does not add another native cleanup attempt. Successful native
cleanup is retained when only host release needs retry. A plain or foreign cleanup error cannot
claim the current opening. Callers can use `isAgentProviderSessionCleanupErrorFor(error, input)`
against their original opening object to identify the retained responsibility.

Closing stops new invocations and aborts active callback signals, then joins provider cleanup and
callback settlement before releasing the host binding. Ending a turn does not release it. Providers
must quiesce their output/control producers before their close succeeds and clean up partial native
resources before throwing an opening error without a session. Preserve callback method receivers.
Hosts must close their sessions before disposing the instance or registry. Registry disposal retains
its existing instance ownership and does not inventory or close caller-owned session bindings.

Cleanup failure leaves authority closed and cleanup retryable. An opened session retries through
`session.close`. If opening fails and cleanup also fails, catch
`AgentProviderSessionCleanupError` and check
`isAgentProviderSessionCleanupErrorFor(error, originalOpeningInput)` before assigning its retained
handle to an opening. Use a distinct input object for each opening and preserve the exact object
passed to create, resume or branch; copied inputs
and constructed errors do not match the runtime's private ownership evidence. This also covers
invalid candidates without host tools. `AgentProviderHostBindingCleanupError` remains the compatible
subclass for failures involving a claimed host binding. A provider can propagate another opening's
error, so `instanceof` alone does not establish ownership. Call the matching error's single-flight
`retryCleanup()` to finish retained cleanup. It closes the exact rejected session before releasing
the binding; a completed close is not repeated when only host release failed. Keep this error and
its diagnostic causes on the trusted host boundary. Never serialize its handle or raw diagnostics
into a model tool result.

## Instance configuration and authentication

Two optional instance ports describe a harness before any session exists. Drivers that omit them
compile and behave as before.

- `configuration: AgentInstanceConfigurationPort` (selectable providers only). `listConfiguration`
  returns the harness's configuration catalog with harness-default `currentValue`s, and the optional
  `readInputCapability({ declared })` narrows `capabilities.input` to what the installed harness
  reports, such as image prompts. The registry refuses the port when `capabilities.configuration` is
  `managed`, validates each catalog against the configuration capability, refuses an input capability
  wider than the declared one (`input_capability_mismatch`), and aborts both reads on disposal.
- `authenticationState: AgentInstanceAuthenticationStatePort`. `read` reports whether the harness is
  signed in (`authenticated`, `unauthenticated` or `unknown`), the method (`api_key`,
  `harness_login`, `cloud_provider` or `external_command`) and the harness's own account and plan
  labels. Only an authenticated state names a method or labels; the registry rebuilds the state from
  these fields, so nothing else a provider returns reaches the application.

Each read rejects as soon as its `signal` aborts or the instance is disposed, even when the provider
ignores its signal, and disposal does not wait for it. A caller that owns the provider's read until
it settles passes `onProviderSettled`: the registry calls it once when the provider's own read has
settled, or at once when the read never reached the provider, and never passes it to the provider.
The observer's own failures are ignored: one that throws or returns a rejected promise changes
nothing about the read and is never reported as an unhandled rejection or uncaught exception.

The harness performs and stores every login. The optional `listMethods({ signal })` port returns
native choices with a `methodId`, label and declared flow. IDs must be unique within the instance.
When a harness has a documented default, it may mark exactly one method per flow with
`defaultForFlow: true`. Without a default, callers must disambiguate multiple matching methods.
Pass the selected ID to `start` and recheck availability in the provider before native dispatch.
An absent port preserves flow-only selection. An empty list means no methods are available.

A supported `AgentProviderAuthentication` still starts
and cancels the harness's own login flow, and may add `respond` (the user's typed input for a
terminal login, at most 4,096 characters) and `signOut` (the harness's own sign-out). Each
`awaiting_user` progress may carry an `interaction` to show the user:

| Kind | Shows | Flow |
| --- | --- | --- |
| `browser` | an HTTPS URL the harness serves | `browser` |
| `device_code` | an HTTPS verification URL and a user code, repeated in the progress fields | `device_code` |
| `terminal` | a window of the login program's output (at most 16,384 characters), its offset and whether it accepts input | `terminal` |
| `command` | the harness's login command (an absolute path) and arguments, for the user's own terminal | `terminal` |

The runtime refuses an interaction that does not fit its attempt's flow, and refuses `respond` unless
the attempt is still running and its latest interaction is a `terminal` that accepts input. The
latest interaction comes from the attempt's validated progress, whether the login iterator yielded it
or an input or cancel receipt carried it, so a receipt's newer prompt that accepts input admits the
next `respond`. A terminal prompt older than the highest output offset the attempt has seen changes
nothing; that offset survives progress with a login command or no interaction. Once a terminal outcome
arrives no later prompt reopens input, and receipts keep their outputs.
`respond` takes the optional synchronous `onProviderExecutionStarted` observer that steering and
interruption take: the validated port calls it after its own checks, in the tick it hands the input to
the provider, and strips it from the provider's input, so input that rejects without it never reached
the harness.
`resolveAgentAuthenticationInteraction(flow, progress)` returns the progress interaction, or the
`device_code` or `browser` interaction a provider's `verificationUrl` and `userCode` imply.
`createAgentAuthenticationState` builds a validated state.

Conformance lists an instance catalog, checks its current values, opens the primary session at those
values under the scenario's configuration revision and compares the instance and session catalogs
(`instance_configuration`, plus `instance_input_capability` when the reader exists). It parses a
declared authentication state (`authentication_state`) and checks that input for an unknown attempt
is refused (`authentication_respond`). Starting a login runs the harness's own login, so a scenario
opts in with `authenticationFlows`: each named flow must first await the user with an interaction of
its kind, its cancel must return `canceled` or `completed`, and the attempt may report one terminal
progress after the cancel: `canceled`, or `completed` when its sign-in won the race and the cancel's
receipt agrees (`completed`). Output after that terminal progress is drained and ignored, as a host
reads a login past its terminal output (`authentication_flow`). The check dispatches the cancel and aborts the attempt's
signal in the same tick, drains the attempt beside the cancel and joins both, so a harness whose
cancel or cleanup settles only once that signal aborts passes, as it would under a host.
While the login iterator is held at its prompt, and at that terminal progress when it reports one,
an instance with an authentication-state port must answer a sign-in read within
`authenticationReadTimeoutMs` (10,000 ms by default; `authentication_read_beside_login`, reported
only when such a read ran), because a host reads the account while it is still draining the login.
The fake's terminal `respond` returns `completed`, since it settles the attempt before returning.
A scenario that sets `instanceReadAbortTimeoutMs` also starts each instance read (`checkReadiness`,
`listConfiguration`, `authenticationState.read`), aborts its signal once the read has entered, and
requires the provider's own read to settle within that time of the abort, before any disposal
(`instance_read_abort`): a host disposes an instance only once every read on it has settled. The
deadline counts from just before the abort is dispatched, so synchronous abort listeners count
against it. A scenario that sets `closeBesideTurn` (`sessionId`, optional `timeoutMs`,
`cleanupTimeoutMs` and `turn`) opens a session and starts a turn; after `turn.started` it enters a
steer when the session offers one, reads on until the provider holds a pull, which stays entered
(with an interruption when the session offers one and no request is open), and dispatches the
scenario's `resolutionFor` answer to a request the turn opened in the tick it closes the session
(`close_beside_turn`). A turn that holds no native work at the close fails the check. Each operation
it enters is observed in the tick it is dispatched, so a provider that refuses one at once raises no
unhandled rejection. Watching the provider beneath the runtime, it requires the provider's own
close to settle within `timeoutMs` of its dispatch and every native pull or turn operation in flight
at that close to settle within `cleanupTimeoutMs`, because the runtime awaits a native close and
joins those operations before it calls the raw iterator's `return()`; the iterator's own cleanup is
joined separately and never counted against the close. Both checks judge each deadline on the
scenario's `clock` (`performance.now()` by default): they record the monotonic time each provider
operation settles and compare it with that phase's deadline, so a settlement the check observed late
still fails, and timers only bound how long the check waits. The close check watches the provider
through views that read each declared property and call each method on the provider's own object, so
a class-based driver, instance or adapter keeps its prototype members and receiver. Its report's
`closeBesideTurn.pendingAtClose` lists the native operations in flight when the close was dispatched
(`pull`, `steering`, `interruption`, `request_resolution`), never empty when the check passes.

The `/testing` fake provider publishes its catalog through the instance port unless
`instanceConfiguration: false`. Its `authentication: { flows, requireCredentials }` option gives it a
real fake-harness sign-in: an `apiKey` in the driver configuration signs it in with method
`api_key`; the `device_code` flow completes when `fake.authentication.approve(userCode)` stands in
for the user's browser; the `terminal` flow completes when `respond` receives the code it printed.
Both report method `harness_login` with account label `fake-user@example.com`, and `signOut`
returns to `unauthenticated`. With `requireCredentials`, a signed-out instance reports
`missing_credentials` readiness and refuses to open sessions. `tokenUsage: true` declares one
authoritative per-turn usage view and reports 12 input and 4 output tokens each turn.

## Minimal driver

```ts
import {
  defineAgentProviderDriver,
  type MaterializedAgentProviderInstance,
} from "@agen-ai/agent-runtime";
import {
  parseAgentInstanceId,
  parseAgentProviderKey,
} from "@agen-ai/agent-protocol";

const providerKey = parseAgentProviderKey("third-party-provider");

export const driver = defineAgentProviderDriver({
  providerKey,
  supportsMultipleInstances: true,
  parseConfiguration(input) {
    if (input === null || typeof input !== "object")
      throw new TypeError("Invalid config.");
    return input;
  },
  createInstance({ instanceId }): MaterializedAgentProviderInstance {
    // Construct capabilities, adapter, accountQuota, readiness, and disposal here.
    throw new Error(`Implement ${parseAgentInstanceId(instanceId)}.`);
  },
});
```

Use the `/testing` conformance runner for lifecycle, binding, turn-ordering, live steering and
interruption, interaction results, capability ports, cancellation, close, and disposal checks.
Registry publication and provider package discovery are intentionally outside this package.

## Errors and cancellation

An item can start with kind `unknown` and take a known kind on a later update
or completion using the same item ID. Once the kind is known, it stays fixed.
When a provider learns a credential during execution, a later collaboration
observation can replace substrings of the original title or objective with
`[REDACTED]`. The observation must advance its timestamp and retain the node's
identity and other lifecycle invariants.

The runtime distinguishes programmer/contract failures from provider failures:

- `AgentProviderContractError` reports a stable `code` when an adapter contradicts its declared
  capabilities, emits invalid output, violates turn/request ordering, or returns a mismatched
  binding.
- `AgentProviderRegistryError` reports stable registry/materialization/disposal codes and retains
  provider/instance correlation when available.
- `AgentProviderRegistryCleanupError` is the `AgentProviderRegistryError` that leaves instance
  cleanup unfinished: construction throws it when it fails after other instances materialized and
  one of their disposals failed or still owes work, and disposal throws it
  (`instance_cleanup_failed`) when an instance's disposal fails. Retain it:
  `cleanupFailureInstanceIds` names those instances, `cleanupOutcome` carries the owed work, and
  `retryCleanup()` drives their disposals again, resolving to the work still owed or rejecting with
  a new `AgentProviderRegistryCleanupError` carrying its own `retryCleanup()` while one fails. A
  construction whose rollback completed throws a plain `AgentProviderRegistryError`. A
  materialization rejection whose inspection throws (a getter or a Proxy trap) is classified as
  `instance_materialization_failed` and keeps this cleanup owner. The turn reader and
  the opening cleanup predicate, including a synchronous `startTurn()` throw, classify a provider's
  rejection through the same guarded reads, so a trap never replaces the rejection it guards.
- `AgentProviderConfigurationError` wraps driver configuration rejection without exposing product
  configuration policy.
- malformed primitive input may raise `TypeError` or `RangeError`; an aborted operation preserves
  an `AbortError`-named reason.

Provider-native exceptions should be normalized or safely wrapped at the provider boundary. Do
not attach credentials, raw prompts, product identities, or unbounded output to public errors.

Use `AgentError.category`, `code` and `recovery` to describe an expected operational condition.
They do not replace `AgentProviderContractError`, delegated-operation start evidence, or cleanup
exceptions. A `runtime.error` observation is not a terminal event; `runtime.retrying` keeps the same
turn active. Render a definitive failed turn from its `turn.completed` result instead of counting
each error observation as another failure. A transient classification or a quota reset never proves
that prior tool effects can be repeated.

Cancellation must retain the current stream and resource owners until native settlement and callback
quiescence are established. An accepted interruption acknowledges dispatch; it does not establish
cancellation completion. If the outcome remains unknown, preserve that uncertainty, close the unusable
session and retain any failed cleanup handle for explicit retry. Successful cleanup does not settle
the uncertain operation or authorize resending it.

## Scoped environment observation

`MaterializedAgentProviderInstance.environment` discovers a caller-selected workspace and
configuration. `AgentProviderSession.environment` observes the already bound session. Both ports
use exact `unsupported`, `read`, or `read_and_watch` variants and declare their observed domains.
Unsupported domains cannot expose methods or be returned as available observations.

Every read and watch receives an `AbortSignal` and a caller-supplied `environmentId`; snapshots and
invalidations must echo that identity. Discovery also requires a canonical absolute working directory
and validated session configuration. The runtime preserves method receivers and provider exceptions,
combines caller cancellation with instance/session lifetime, rejects operations after disposal, and
closes watch iterators with bounded cleanup. It does not accept late yields or concurrent pulls.
The optional read execution observer runs after prechecks immediately before native delegation; like every
execution-start observer (a turn's, an answer's, an operation's), a promise it returns is observed and discarded.
An environment metadata error alone does not invalidate an otherwise healthy turn session.

Inventory observation never authorizes invocation. The host owns account/workspace scope, freshness,
visibility, immutable content admission, and durable mutation authority. Providers should obtain
registered facts from their native harness and report gaps explicitly; a successful empty inventory
must not stand in for a failed read. No provider is required to start a model turn for discovery.

## Conformance and release

Every external driver should run `runAgentProviderConformance` from
`@agen-ai/agent-runtime/testing`. The deterministic suite exercises duplicate-instance rejection,
instance identity, capabilities, readiness, create/resume/branch, binding callbacks, abort,
turn/request ordering, request resolution, steering, interruption, configuration, the declared
collaboration controls, idempotent close, and idempotent disposal. Unsupported operations must
remain explicit discriminants and must not expose handlers.

The `instance_configuration` and `configuration` checks require each dependent field to offer
every option listed in its controlling field's current option's `dependentOptions` entry. The
field may offer extra options and retain a current value outside that entry.

When an instance catalog defaults to the harness-selected model, the runner opens its primary
session at that default. To test an explicit model, open a session with that model selected and
verify its current model option carries the expected entry. Pass the listed session catalog to
`findConfigurationDependentOptionsIssue(catalog)` from `@agen-ai/agent-runtime/testing` and assert
that it returns `undefined`. A mismatch returns a message naming the first missing option and both
fields.

`createFakeAgentProvider({ dependentOptions: true })` provides a fixture for this contract. The
instance starts at `fake-default`, and a session opened on `fake-model-2` can select `high` for
`reasoning_effort`. A session catalog shows the model and effort selected at opening.

`resolutionFor(request, { signal })` accepts the existing synchronous resolution callback,
an asynchronous callback, or `undefined` to deliberately leave a request unanswered. Its
request-scoped signal aborts when the original output stream reports that exact request
unavailable, when the turn completes, or when conformance cleanup begins. Honor the signal
to dismiss pending human input; do not fabricate a denial or retry an answer after retirement.
The runner continuously reads the same execution while callbacks and delivery receipts are
pending. A returned answer is checked against the exact offered request before delivery.
`request_resolution` appears in the report only after a delivered receipt;
`request_unavailability` records consumption of a native retirement event. Opening a request
alone proves neither. The runner checks session controls before its main turn and inspects
turn-produced resources after terminal output while the session remains open. Collaboration
exercises only the declared control actions: a declared `spawn` requires `collaborationSpawn` and
is followed by each declared `inspect`, `steer`, `stop` and `close`. A provider whose harness spawns
its own subagents must report at least one `collaboration.updated` node in the main turn, which the
runner inspects when `inspect` is declared. It then starts session
close before joining its reader and actual callback tasks; failure also starts close before joins. Original
failures and cleanup failures remain observable. A callback that ignores cancellation
remains owned until its actual promise settles. Each later session (structured output, interruption,
resume, and branch) opens only after the previous session has closed, so a driver that admits one live
session per instance can run the suite unchanged.

The coordinated `0.5.3` candidate implements Agent Protocol V14, introduced in `0.4.14`; the earlier `0.4.13` and `0.4.7`
implement V13. Published `0.4.3` is the seven-package V12 release.
The earlier `0.4.1` release retains V11.
The earlier `0.4.0` release retains V10.
The earlier public `0.3.0` and `0.3.1` releases implemented V9 and remain historical.
Keep installed packages in a release family on its coordinated version; orchestration, ACP and
history packages remain optional. History browsing owns no execution turn and does not establish
structured-output support. Every materialized instance requires `environment` and
`accountQuota`; every session requires `environment`. The former standalone `integrations`
observation port is removed. The public runtime implements Agent Protocol V14 with one current
adapter/session surface. Package versions remain independent of private transport and product
persistence versions.

Run the clean packed-consumer proof before any release:

From the public repository root, run `pnpm check`.

It installs tarballs into a temporary project outside the workspace, typechecks every documented
entrypoint, runs the fake provider and parser flow, and removes the temporary directory. It never
publishes or accesses release credentials.

The public repository also contains `examples/delegation`: a shared host composition with direct
and credentialless ACP workflows plus a separately qualified SQLite/inbox CLI. From that root,
`pnpm examples:delegation` exercises real steering, queued resume, cancellation and live approval;
`pnpm examples:delegation:acp` invokes scoped MCP tools and demonstrates a child surviving its
parent's end-turn boundary. The installed-tarball consumer runs the same source. Synthetic evidence
does not certify native agents or authorize replay of an uncertain turn.

For the smallest runnable lifecycle example, use
[`examples/live-request-output.ts`](../../examples/live-request-output.ts) in the public repository
with `pnpm examples:live-request-output`. It observes unrelated output before answering an exact
request, with one reader and joined cleanup. The public
[migration guide](../../MIGRATING-TO-0.4.md#continuous-turn-output-and-independent-answers) shows the
published-`0.3.1` before-example and an independent human-handler pattern for `0.4.0`.
