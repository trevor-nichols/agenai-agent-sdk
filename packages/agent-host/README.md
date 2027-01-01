# @agen-ai/agent-host

A small standalone host that runs AgenAI coding-agent providers for an application. It wraps the
runtime's provider registry and gives the application sessions, turns, request routing, idle and
capacity limits, a session store and the harness's own authentication. It depends only on
`@agen-ai/agent-protocol` and `@agen-ai/agent-runtime`. Its root entry imports no Node built-in,
directly or through the runtime.

The host runs each harness as its vendor ships it. Its own authentication handling never stores,
logs or returns a credential: the harness performs and keeps every login itself, and every state
and host error the host writes is sanitized. Provider events are passed through as the provider
published them (see [Errors and cleanup](#errors-and-cleanup)), so text the harness itself puts in
an event reaches the application unchanged.

## Quick start

The runtime's fake provider (`@agen-ai/agent-runtime/testing`) is a real deterministic provider,
so the same code runs against any `@agen-ai/provider-*` driver.

```ts
import { createFakeAgentProvider } from '@agen-ai/agent-runtime/testing';
import { createAgentHost } from '@agen-ai/agent-host';

const fake = createFakeAgentProvider();
const host = await createAgentHost({ drivers: [fake.driver], instances: [fake.definition] });
try {
  const session = await host.openSession({ instanceId: fake.definition.instanceId, cwd: process.cwd() });
  const result = await session.run('Explain this repository.', {
    onEvent: (event) => console.log(event.type),
    onRequest: async (request) => null, // null sends the harness's own cancel
  });
  console.log(result.outcome, session.usage());
  await session.close();
} finally {
  await host.dispose();
}
```

Each session is one lifecycle machine (`open`, `running`, `parking`, `parked`, `resuming`,
`closing`, `closed`, or `failed` while cleanup remains). A turn, an idle close, a resume and a close
run one at a time on the session's queue. During a running turn, `interrupt`, `steer` and the native
close that shutdown sends act on that turn, which does not settle before they do. `resumeSession`
hands an existing handle out again only when one decision allows it: the host owns no native
operation and no fence for that session id, and the handle is parked or open on a native session
that has not closed. Otherwise, a running turn included, it refuses (`agent_host_session_unsettled`).

Ownership and the public call are separate. Every native operation the host starts on an instance
(an opening and its configuration read, a close, a turn and its controls, a request resolution, a
login and its commands, a read) is owned, under a signal the host controls, from the moment it is
called until the harness settles it definitively: a turn or a login when its output iterator has
ended, its own cleanup included (a login keeps being read after its terminal output, and later
outputs are ignored); a request resolution when its receipt arrives; a read when the provider's own
read settles. A failure, or a recovery, that may leave native work live (an opening whose cleanup
remains, a login iterator that throws, a cancel without a `canceled` or `completed` receipt, a
sign-out without a `completed` one, typed input without a `completed` one, a close that fails) keeps
its owner as a fence on the instance in the same moment; the fence clears only when a later recovery
settles definitively. Every effect the host dispatches, to the harness or to the session store, ends
one of three ways: settled, refused (a typed refusal before any effect: a `failed` receipt, a
compare-and-set conflict) or uncertain (a throw or abort after dispatch, `accepted`,
`waiting_for_request`, a lost acknowledgement). Only the host's native module calls the provider,
and it hands the rest of the host nothing but those outcomes: no provider receipt leaves it, and
every value a provider throws leaves it as a fresh host error. Every value a provider or store
supplies (a thrown value, a rejection, error metadata, a record) is read through one guarded
inspection: its `instanceof` checks, property reads (the conventional `message`, `name`, `code`,
`cause` and `stack` included, inherited getters too) and nested metadata, copied and validated, fall
back to a host-written failure when a getter or a Proxy trap throws, and the call's owner still
moves to its fence. The host recognizes its own errors and cleanup owners by an identity it records
when it creates them, never by `instanceof` on a foreign value. A throw never means that nothing
happened: an uncertain native effect keeps a fence, and an uncertain store write keeps its owner
until a read-back reconciles it. Every teardown (a close, a cancel, a sign-out confirmation, ending a
turn natively, a fence's retry, disposal) is dispatched in the moment it is called and only then
joins the work it ends, so work that only the teardown releases, such as a login reader, typed input
or a request resolution, never holds it up. A teardown that fails returns its cleanup owner at once,
and that owner keeps the authority to dispatch the next attempt before it joins the work again. The public call that started the work settles after its native
work has, or rejects earlier with an `AgentHostCleanupError` (or a sanitized refusal) while the
instance keeps the owner, which sessions, logins and disposal still respect. One call returns before
its native work by design: `startAuthentication()` resolves with the `starting` state while the
host still owns the login's reader, which keeps sessions and other logins out until it ends.

`run` reads every provider output in order and waits for `onEvent` and `onOutput` before reading
the next one, so a slow consumer holds the provider instead of buffering its output. `stream`
returns the same events as an async iterable; a consumer that stops reading early still receives a
cleanup owner the turn left, since the iterator's `return()` then rejects with it. One turn runs per session at a time
(`agent_host_turn_active`). `interrupt` uses the provider's native interruption and resolves once the
harness confirms it (`completed` or `canceled`) or the turn's iterator then completes; after
`accepted`, `waiting_for_request` or a throw it waits for that. `limits.interruptTimeoutMs`
(default `limits.requestTimeoutMs`, otherwise 30 seconds) counts from the moment the interruption
is dispatched, so it also bounds an interruption call that never returns and one awaited inside the
turn's own `onEvent` or `onRequest`, which holds the turn's next output: once it passes, or once
`close` or `dispose` joins the interruption, the host dispatches the session's close at once and
joins the interruption only after that close settles. The callback that awaited it stays owned by
the turn until it returns. A refused interruption, by a `failed` receipt or by the runtime before
it handed the interruption to the provider, rejects at once and the turn runs on. On a provider
without native interruption, `interrupt` rejects with a `TypeError` unless the turn already has an
ending (a requested close or disposal, a close in flight or failed, a turn ending in flight, or its
`turn.completed` already read), which it joins like any interruption. The cancel the
host then sends for a request the interruption took from the application is owned by the turn,
which `run`, `close` and `dispose` join. An interruption of a turn whose `turn.completed` the host
has already read resolves at once without reaching the harness. A close that fails rejects with an
`AgentHostCleanupError`. The host knows whether a control reached the harness from the runtime's
dispatch observer (`onProviderExecutionStarted`), never from the error's shape. `steer` resolves
with an `AgentHostSteeringResult`. `accepted` confirms a dispatch whose native record is pending: the
turn still owns the input, so keep reading the turn. The other statuses are `delivered`, `rejected` (by
the harness, or by the runtime before the input reached the harness, as while a request is open), or
`delivery_uncertain` when the harness could not tell or its call failed after dispatch. A session has one fence: an uncertain effect from
steering, a request resolution, or an interruption that fails after its dispatch, and the runtime's
own fence on the session (`isAgentProviderSessionUsable`), all set it before the call that saw it
returns. A fenced session is never handed out again as it is: when the turn completes, the host
closes the native session and parks the handle, the fence clears only when a close settles, and the
next `run` resumes natively. `steer` and `branch` exist only when the instance's capabilities
support them. `run` resolves with the
terminal `turnId`, `outcome`, `reason` and the `turn.completed` payload's `structuredOutput`
exactly as the provider reported it. `close` and `dispose` stop waiting on `onEvent`, `onOutput` and
a paused `stream` consumer, so shutdown settles once the native work settles; the stream then ends
with `agent_host_session_closed`. A close the host itself sends while ending a turn natively does
not release a callback that is still running: the turn, and the handle's reuse, wait for that
callback or for the application's own `close` or `dispose`. A shutdown close that fails while a turn
is running rejects at once with an `AgentHostCleanupError`; the turn stays owned, and
`retryCleanup()` dispatches the next close before it joins the turn. A session also has one ending,
shared by shutdown, interruption and request teardown: a close in flight is joined by every later
close, and an interruption that comes while it is in flight joins it and observes its success, or
rejects with its failure's cleanup owner. A failed native close, the one the runtime sends when a
turn's iterator returns included, becomes the session's cleanup outcome, and from then on only an
owner's `retryCleanup()` closes the session again. The runtime returns a turn's iterator before the
close it starts there settles, so the host joins that close in the same tick to learn its outcome.
The host closes a broken turn's session once itself after the runtime's own close failed, unless a
close the host dispatched (the application's, an interruption deadline's or a request teardown's)
already failed; then `run` rejects at once with an owner of that failure, whose `retryCleanup()`
dispatches the close before it joins the turn's remaining work. The runtime closes a session natively
when a turn's iterator returns, so the host returns a turn's iterator only after a close in flight
settles, and after a failed close only once an owner's retry closed the session. The runtime's close
and disposal return by their own deadline, and one that returns with work still owed
(`cleanup_owed`) proves nothing: the host treats it as failed, so the session or instance stays
fenced and the call rejects with an `AgentHostCleanupError` whose `retryCleanup()` calls the
runtime's close or dispose again. A close or disposal requested before a failure appeared rejects
with that failure's owner rather than retrying it; one requested afterwards retries it. An
interruption that comes while the turn is ending joins that ending, and one on a session holding a
failed cleanup rejects with its owner.

## Structured output

When the instance declares native session-scoped structured output, pass
`output: { kind: "json_schema", schema }` to `openSession`. The host snapshots the schema before
reading the catalog or store. An unsupported scope, malformed request or schema outside the
provider's limits fails with `agent_host_configuration_invalid`. Omit `output` entirely on
`run` and `stream` for that session. Even an explicit `undefined` is an override. For providers
with turn-scoped output, pass the request on the individual turn instead.

A session-bound schema lasts only for that live provider session. The handle omits `steer`
and `branch`. An explicit resume or a turn after idle parking fails with
`agent_host_session_expired`. Stores must preserve the record's `resumable: false` marker.
The host never writes the schema or result to the record and deletes that record on close
or disposal. Ordinary sessions keep their existing store and resume behavior.

## Configuration

`listConfiguration(instanceId, signal?)` returns the instance's configuration catalog before any
session. Aborting `signal`, here or in `getAuthentication`, aborts the provider's read and rejects
the call with the signal's reason, including a signal that aborts while the provider is still
entering the read; the host still owns the read until the provider's own read settles. The
provider's read is aborted with a reason of the host's own, never the caller's object, so the
caller's reason comes back exactly as the caller made it. `dispose`
aborts every read and waits for it, including a read that starts while disposal
runs (the sign-in check after a sign-out) and an opening's configuration read, whose opening then
rejects with `agent_host_disposed` once the provider's read has settled.
`openSession` starts every field at its `currentValue`, which is the harness's own default, and
applies the application's choices: a string chooses a single-select option, or pass an
`AgentConfigurationValue`. Only the choices' own keys count; an inherited property is ignored. An
unknown key, an `undefined` or malformed value, an unoffered option or an immutable field is refused
before any session opens (`agent_host_configuration_invalid`). A selectable provider that
publishes no instance catalog is refused (`agent_host_configuration_unavailable`); a managed
provider takes no choices.

The choices are checked together with `safeParseAgentSessionConfigurationFor`. When a model
option carries `dependentOptions`, a dependent field such as the reasoning effort is checked
against the chosen model's own menu, so `{ model: 'gpt-6.1-sol', reasoning_effort: 'ultra' }`
opens when Sol lists `ultra`, even if the instance catalog's effort field, which describes the
default model, does not. A field left at its current value that the chosen model does not offer is
refused with the field named, so choose a value for it, or, when the field is immutable, choose
options that offer its fixed value. The choices are read once, before the
catalog is listed, and an opening refused as a whole, such as one over the protocol's serialized
size limit, is refused with the protocol's reason rather than a choice's name.

## Requests

Requests are routed one at a time, as the runtime admits one pending request per session. A request
is routed, and its deadline starts, as soon as the host reads it, whatever `onEvent` is still doing.
`onRequest(request, signal)` receives the provider's own options. Its resolution is checked
against the request and delivered with the provider's resolver. When there is no handler, the
handler returns `null`, or `limits.requestTimeoutMs` passes, the host delivers
`{ disposition: 'canceled' }`, which every provider turns into the harness's own cancel. When the
handler throws, the host cancels the same way and `run` rejects with that error after the turn
ends. The signal aborts when the request is no longer answerable: the provider retired it, the
turn ended, it timed out, or the application interrupted the turn. The deadline keeps running while
a resolution is with the harness. If it passes while the application's answer is in flight, the host
aborts the answer's signal and gives its receipt, and the fallback cancel after a refused answer, one
more `limits.requestTimeoutMs`. If it passes while the host's own cancel is in flight, or the answer
outlives that second deadline, the host aborts it and starts ending the turn natively in the same
moment, joining the resolution only afterwards: a harness that releases a resolution only when its
session closes never holds up the close. A cancel the host sends after the deadline passed gets its
own `limits.requestTimeoutMs`.

Every request is settled natively, or its turn is ended natively, before `run` settles. An answer
the harness refuses while the request stays open, or that arrives after the request's `expiresAt`,
falls back to the host's cancel. An answer the harness reports unavailable or cannot confirm, and a
cancel it refuses, cannot confirm or throws on, end the turn natively (an interruption, or closing
the session when that fails), and `run` rejects with `agent_host_request_unsettled`. That error is
chosen after the turn's native work settles and outranks an application callback's error. When the
harness reports that the host's own cancel found nothing pending, the request waits for the turn to
retire it (`request.unavailable`, a new request or the turn's end) for `limits.requestTimeoutMs`,
then the turn ends natively; without a deadline it waits as long as the turn does. The host settles
a turn it ends natively only on proof: a `completed` or `canceled` interruption (with a deadline, the
turn's iterator must then complete before it), an iterator that completes before the deadline after
an `accepted` or `waiting_for_request` interruption, or a settled close. The deadline is one
`limits.requestTimeoutMs` from the interruption's dispatch, whether or not the interruption call has
returned. An iterator the runtime abandoned, as when a close began, proves nothing. Otherwise it
closes the session, as teardown (at once without a deadline, or after a refused or thrown
interruption), and a deadline that passes while it waits dispatches the close at once, joining the
interruption only after the close settles. While the host ends a turn, while a turn's reader that
failed or stopped early is unsettled, and while a failed close keeps the session fenced, the reuse
rule keeps `resumeSession` from handing that session out (`agent_host_session_unsettled`). When the
harness refuses an `interrupt`, the host cancels the open request itself.

## Authentication

Both routes of a harness look the same to the application:

- API key: put the key in the instance's driver configuration (each provider's `credentials`
  option) or in the vendor's own environment variable. `getAuthentication` reports
  `authenticated` with method `api_key`.
- The user's logged-in harness: the harness's existing login is used as it is, and
  `getAuthentication` reports `authenticated` with method `harness_login` and the harness's own
  account label.

For a signed-out instance, use the methods its provider offers. The object returned by
`createAgentHost` implements `AgentHostWithAuthenticationMethods`. Existing structural
implementations of `AgentHost` can still use the original flow-only calls.

```ts
const methods = await host.listAuthenticationMethods(instanceId, signal);
if (methods === undefined) {
  // On a flow-only provider, show one of the flows returned by getAuthentication.
  const { flows } = await host.getAuthentication(instanceId, signal);
  const flow = await chooseFlow(flows);
  if (flow) await host.startAuthentication(instanceId, { flow });
} else if (methods.length > 0) {
  const choice = await chooseMethod(methods);
  if (choice) await host.startAuthentication(instanceId, { flow: choice.flow, methodId: choice.methodId });
}
```

An empty list means discovery succeeded and there is no available method. An omitted ID
selects the only matching method or a provider-declared native default. An ambiguous choice,
withdrawn ID or method from another flow fails with `agent_host_authentication_flow_unsupported`.
Start rechecks the list before opening a login. Repeating the same active choice returns the
existing attempt. A conflicting choice needs a separate attempt after completion or cancellation.
The host bounds discovery during start and the subsequent login separately by `authenticationTimeoutMs`.

A provider that supports device login can be used directly when its choice is unambiguous.

```ts
const started = await host.startAuthentication(instanceId, { flow: 'device_code' });
for await (const state of host.watchAuthentication(instanceId, signal)) {
  if (state.flowId !== started.flowId) break;
  if (state.phase === 'waiting' && state.interaction?.kind === 'device_code') {
    show(state.interaction.verificationUrl, state.interaction.userCode);
  }
  if (['succeeded', 'failed', 'canceled', 'expired'].includes(state.phase)) break;
}
```

Treat a challenge as private to that user and flow. Display the device code on the user's
screen and have them enter it on the provider's website. Never log or save a challenge,
execute a command from a state or relay input from an older flow. A slow watcher receives
the phase history with superseded challenges removed. Native prompts can expire earlier
than the host timeout. A replacement prompt remains bounded by the original login deadline.
Aborting the watcher drops its queue.
Use `cancelAuthentication(instanceId, flowId)` to cancel the underlying login. Check the
resulting account before launching work. A completed login alone cannot prove a billing route.

A state carries the account (`status`, `method`, `accountLabel`, `planLabel`), the declared
`flows`, the flow's `phase` (`idle`, `starting`, `waiting`, `verifying`, `succeeded`, `failed`,
`canceled` or `expired`), its `flowId`, `interaction`, `expiresAt`, a short host-written
`message` and, after a failure, an `AgentError`. An interaction is a `browser` URL, a
`device_code`, a `terminal` window of the login program's output, or a `command` the user runs in
their own terminal. Send typed input to a terminal login with `respondToAuthentication(instanceId,
{ flowId, input: { kind: 'terminal', data } })` while its interaction accepts input.

One flow runs per instance. Starting the same flow again returns the active state; another flow is
refused (`agent_host_authentication_in_progress`), and so are new or resumed sessions on that
instance, including a session the host already holds, until the attempt's output iterator has
finished, `finally` included; a published `succeeded` phase does not open them. A login waits for
native session openings in flight on the instance, from the native open until the host installs the
session or its rollback close settles, and is refused (`agent_host_session_unsettled`) while a
failed opening still owns its native session, until that opening's `retryCleanup()` succeeds.
Sessions already running continue. Each instance has one authentication actor: starting, typed
input and signing out are queued, so a new login never overlaps an old one and an attempt's typed
inputs go to the harness in order, one at a time. Every command answers for the attempt it targets:
`cancelAuthentication(flowId)` returns that attempt's state, whatever started after it, and a new
login starts only once the previous attempt's ending has published its result. An attempt has one ending: canceling, expiry, a
fence's retry, a refused input and disposal all join the same native cancel, so no second cancel is
dispatched beside one in flight. The first starts it in the moment it is called, past a command
still in flight (typed input the harness releases only when the attempt is canceled), and starting
it closes the attempt's input admission and clears its challenge from current and queued states.
Clear any displayed challenge when `interaction` becomes `null`, even if the phase is still
`waiting`. No terminal phase is published while the ending is
unsettled: only the harness's own outcome or a definitive cancel receipt decides the attempt. The ending is resolved from the native work the attempt
still owns (its reader, typed input in flight, a fence), never from the phase it published, so a
terminal reader phase does not hide it; an attempt whose reader already decided it, with no input in
flight and no fence, has nothing to cancel natively, and its ending aborts and joins its reader. A cancel aborts the attempt's login reader in the same tick
as it dispatches the native cancel, and only then joins both, so a harness that settles its cancel
only once the reader's signal aborts settles it. Starting a login or signing out aborts the previous
attempt's reader before joining it, then waits for that attempt's ending in flight, a cancel
included, and is refused if the ending left the attempt fenced; a new login also waits for every
authentication command still in flight. Each instance's sign-in is one state machine: every native
outcome (the login reader's progress and end, input, cancel and sign-out receipts, account reads)
is an event, and both the published state and the native work an attempt still owns derive from
it; every state goes out through its one publication path. A state update from a flow that is no
longer current is dropped. Every transition the harness confirms (a completed sign-in the reader
reports, a confirmed sign-out) moves the account generation on: from then on `getAuthentication()`
and every published state report the account `unknown` until a read begun in the current generation
lands, and it stays `unknown` if that read fails. A refusal's `AgentHostError.failure` carries the provider's code, category and
recovery.

`cancelAuthentication` sends the harness's own cancel, and so do expiry and `dispose`. The login
deadline (`limits.authenticationTimeoutMs`, 300,000 ms by default) runs while the host relays the
attempt or any of its typed input is in flight: at it, the attempt's ending starts, or the deadline
joins the one in flight, and decides `expired` unless the harness reports otherwise. Typed input
the harness left uncertain keeps the deadline running too, since only the attempt's ending settles it,
and so does a reader that threw before any outcome. Only a
`canceled` or `completed` cancel receipt settles the attempt; the call then resolves once the
attempt's reader has ended. The result is decided once, from that receipt and the reader's first
terminal outcome, relayed or not: a `canceled` receipt decides the ending's own phase at once, while
after `completed`, which a sign-in that won beside the cancel also returns, the harness's first
terminal outcome decides, from the reader or from a receipt of typed input still in flight, so the
ending decides only once those receipts arrived; a sign-in that won publishes `succeeded` once a read begun in its
generation lands. Every pending command resolves against that decision: typed input whose receipt
comes after the ending started rejects with `agent_host_authentication_failed` (failure code
`agent_host_authentication_ended`), whatever its receipt said. Any other outcome keeps the attempt's login owned, whatever its reader
does after the host's abort, publishes no terminal phase (only the cancel's message, and its sanitized
error after a refusal), since the login still runs natively and its sign-in may still win, and the call rejects at once without waiting for that reader: a
`failed` receipt with `agent_host_authentication_failed`, while `accepted`, `waiting_for_request`
or a throw rejects with an `AgentHostCleanupError` whose `retryCleanup()` sends the cancel again
before joining the reader (an `accepted` retry rejects with `agent_host_authentication_unsettled`).
A login iterator that throws, before or after its terminal output, other than with the host's own
abort is owned the same way, unless a `canceled` or `completed` cancel receipt already ended the
attempt: a throw after that is only its reader's cleanup ending and leaves nothing owned. A throw
before any outcome publishes its error, not a terminal phase, since the harness's sign-in may still
have won: the attempt's ending, or progress a later receipt carries, decides it. Until a later cancel settles it, new logins and sessions on the
instance are refused and `dispose` keeps the instance. Disposal joins or starts the ending of every
attempt that owns native work, and a sign-out confirmation the harness may still run, aborts every
login reader the host still holds (one past its terminal output included) in the same tick, and joins
those endings rather than the command queue: a failed ending rejects disposal at once with its
cleanup owner, and only once every ending settled does disposal join the commands they released.
`watchAuthentication` ends only once the host's whole disposal succeeds, its sessions and registry
included: a disposal that fails for any owner keeps every watcher open, and the states its retry
decides are still published.

Only a `completed` receipt settles typed input. `accepted`, or a throw after dispatch, leaves it
uncertain whatever the attempt's reader does, ending included: the input becomes the attempt's fence
at once, and `respondToAuthentication` rejects with that fence's `AgentHostCleanupError`, whose
`retryCleanup()` cancels the sign-in natively and ends the flow. Only a `canceled` or `completed`
cancel of the attempt settles it, and the input is never sent again. An attempt has one unsettled
input at a time: input queued behind one the harness left unsettled is never sent, and rejects with
that input's `AgentHostCleanupError`. The host knows whether input reached the harness from the
runtime's dispatch observer (`onProviderExecutionStarted`): input the runtime refused before it
handed it to the harness, as when the attempt's latest output stopped accepting input, rejects with
`agent_host_authentication_failed` and leaves nothing owned. The host ends a flow before it
cancels it, so no input follows its attempt's cancel; an input whose receipt arrives after such a
cancel settled, as disposal's, is settled by it, and the call rejects with
`agent_host_authentication_failed`. A `failed`
receipt ends the flow natively and rejects with `agent_host_authentication_failed`. Progress the
runtime validated on a receipt, whatever the receipt's status, decides the attempt like the reader's:
a `completed` receipt that carries the sign-in's own `completed` progress publishes `succeeded`, and so
does a refused cancel that carries it, which still rejects with its refusal and leaves the attempt
fenced. A newer prompt on a receipt is the attempt's latest interaction, as the reader's is, so the
next input it accepts reaches the harness; a terminal prompt older than the latest one, by its output
offset, from either source, changes nothing, and once the attempt has an outcome no prompt reopens it. A reader that ends cleanly with no outcome decides the
attempt `failed` only once no typed input in flight, or left uncertain, can still bring its outcome;
until then its attempt's ending decides it. After `completed`, the host reads the sign-in state beside the
reader, which keeps draining the attempt's later outputs and cleanup, and publishes `succeeded` with
the account once that read lands, or `unknown` if it fails; the call returns without waiting for that read.

`signOut` uses the harness's own sign-out. Unlike cancellation, only a `completed` receipt settles
it and reports signed out; `failed` or `canceled` refuses it with `agent_host_authentication_failed`.
While a sign-out is queued no session opens. It is dispatched past native openings admitted before
it, without waiting for them: one that finishes while the sign-out runs, or while it stays
unsettled, rolls back (its native session closed, its record removed) and rejects with
`agent_host_authentication_in_progress` instead of installing, and the sign-out settles only once each
of them has installed or rolled back, the record's delete included, or handed its rollback to a cleanup
owner; a stored resume admitted before it counts the same way, through the save that restores the
record's previous owner. A stored resume that finishes natively while a sign-out runs is refused at
install like an opening: its native session is closed and the record goes back to its previous owner. A parked handle whose next turn resumes its native session during an unsettled sign-out rolls
that resumption back the same way: the native session is closed, the handle stays parked on its
record, and the turn rejects before it starts. A sign-out
while the harness may still be running an earlier one confirms it, and every confirmation source (the
`signOut()` command, a fence's `retryCleanup()`, disposal) joins the one in flight, so no second native sign-out
is dispatched beside it.
Every confirmed sign-out, by `signOut()`, by a later `signOut()` or `retryCleanup()` confirming one
the harness accepted, or by disposal, is published the same way: the account generation moves on
first, so no sign-in read begun before the confirmation can publish its account, and the state then
reads `Signed out.` with the account `signOut()` reads afterwards, `unknown` if that read fails. A
confirmation by a cleanup retry or by disposal never waits on a read and reports `unknown`.
An `accepted` receipt rejects with an `AgentHostCleanupError` and keeps the sign-out owned: sessions
and logins on the instance are refused and `dispose` keeps the instance until `signOut()` again, or
`retryCleanup()`, gets a `completed` receipt. A sign-out that throws after it was dispatched, as on
the caller's abort, is uncertain too: it rejects with a sanitized refusal and stays owned. A
confirmation that fails or throws keeps it owned, and disposal joins a confirmation in flight
without aborting it. An unsettled sign-out while an earlier sign-out's fence is still live leaves
that fence as the owner; once no fence is live, it keeps its own. A provider without an authentication-state port reports `authenticated` or
`unauthenticated` from its readiness, and `unknown` when readiness cannot tell.

## Limits and the session store

`createAgentHost({ limits })` accepts `maxLiveSessions`, `maxLiveSessionsPerInstance`,
`idleTtlMs`, `requestTimeoutMs`, `interruptTimeoutMs` and `authenticationTimeoutMs`. Capacity counts open provider
sessions (`agent_host_capacity_exceeded`). After `idleTtlMs` without a turn the host closes the
provider session with reason `idle` and keeps the record; the next `run` resumes it through the
provider's own resumption, or fails with `agent_host_session_expired` when the provider cannot
resume.

## The session store

The host saves an `AgentHostSessionRecord` when the provider reports the session's binding. Every
acquisition of a record (opening it, resuming it, or a parked handle reopening its native session)
holds it under a fresh `owner`, and every host write and delete is conditional on that owner:
`save(record, expectedOwner)` writes only while the stored record's `owner` is `expectedOwner`
(`null`: none is stored), and `delete(sessionId, owner)` deletes only while `owner` holds it. A store
that finds another owner changes nothing and rejects with `AgentSessionStoreConflictError`, which
it constructs; the host recognizes that refusal by the class's own brand, not by `instanceof` or its
fields. A durable store applies each condition atomically:

- `save(record, null)`: `INSERT ... ON CONFLICT (id) DO NOTHING`; no row inserted rejects.
- `save(record, owner)`: `UPDATE ... WHERE id = ? AND owner = ?`; no row updated rejects, whether
  the row is gone or another owner holds it.
- `delete(sessionId, owner)`: `DELETE ... WHERE id = ? AND owner = ?`. When no row was deleted, an
  absent row is already deleted and resolves; a row another owner holds rejects.

`createInMemoryAgentSessionStore()` does this for the host's lifetime. After each acquisition's
write the host keeps the owner it wrote and reads the record back, refusing to resume natively when
another acquisition holds it, so a takeover that lands while the write is being acknowledged wins.
Only a conflicting write or delete, or a read-back naming another owner or none, means the record was
taken over (`agent_host_session_superseded`); a missing row on read-back is ownership-loss evidence
too. A save that throws without a conflict may have committed: the host reads the record back, and a
record holding the owner it wrote is its own. When even that read fails, the handle keeps the
candidate owner and reconciles it before its next write, and a failed opening's rollback deletes
conditionally on its candidate owner whatever the save reported. A store error rejects the call
and leaves the handle owning what it wrote, so the next call retries. No lease holds the record
between that read and the native resume, so one live host per store is the supported deployment: a
second host may resume a record only after the first has been disposed or has stopped.

`resumeSession(sessionId)` takes the stored record over under a new owner, including one another
host left after disposal. From then on, a handle that held the record before cannot change it: its
`close` still closes its own native session, then its owner-conditioned delete conflicts, so it
rejects with `agent_host_session_superseded` and changes nothing in the store, and its next turn
after idle parking rejects the same way. Each later `close` tries that delete again, so a record
handed back to the handle's owner is deleted. An
acquisition whose native resume fails hands the record back to its previous owner. Two hosts that
race over one record can leave it stored with no handle; resuming it acquires it again.

Opening an explicit `sessionId` that already has a record is refused (`agent_host_session_exists`);
resume it instead. A failed opening removes the record it saved, and an `AgentHostCleanupError` retries that
removal when it fails; an opening whose native cleanup remains keeps its record until that cleanup
succeeds and only then removes it. Its `AgentHostCleanupError` exists from the moment its native
cleanup is owned, even while the record's save is still being acknowledged, so the next disposal
retries the native cleanup, joins that save and then removes the record. While any opening (including its configuration read), rollback or
cleanup owner for an id is unsettled, opening or resuming that id is refused
(`agent_host_session_unsettled`); every opening that ends, whatever it threw, leaves its id free,
installed or held by a cleanup owner that opening itself issued, never one that reached it from
anywhere else. The
record is JSON and holds the instance, provider key, working directory, configuration and the
provider's opaque binding. `resumeSession(sessionId)` reads it and resumes through the provider.
`close` and `dispose` queue behind every entry in flight: a running turn is ended natively, a
resume in flight is joined and the session it returns is closed, and the turn after it rejects with
`agent_host_session_closed`. A successful `close` deletes the record while its handle still owns
it, including a close requested while `dispose` is closing the session; `dispose` alone keeps the
records of the sessions it closes, for a later host to resume. An opening that finishes after
disposal began is closed, leaves no record and rejects with `agent_host_disposed`.

`dispose` ends admission in the moment it is called. Each native call has a disposal policy: `work`
(reads, a fresh sign-out, login input, a request resolution, an interruption or steering) is
aborted, including work admitted after disposal began; `admitted` (a native opening, a turn, a login
reader) is refused once disposal began and joined if it started before; `teardown` (a close, an
opening's cleanup, a login cancel, a sign-out confirmation, every other recovery of a fence) is
always admitted and joined, never aborted. No session installs after disposal began. It starts every
teardown together (sessions, openings, logins and the cleanup owners it inherits, each retried
once), each dispatched before it joins the work it ends, so no teardown waits on another's or on
work only it releases, and disposes the provider instances
only when every native operation on them has settled and no fence remains. Its first failure,
including a fence that appears while it runs, rejects it at once with one `AgentHostCleanupError`
and keeps the instances; teardowns still running stay owned, and `retryCleanup()` disposes again,
joining them and retrying every owner left.

## What the host relies on

The host's guarantees hold for providers and session stores that keep this contract. Each line
says what the host does when it is broken, and the conformance check that tests it, if any.
Unchecked items are open follow-ups.

Providers:

- An opening that throws a plain error holds no native session; one that leaves a session throws
  the runtime's opening-bound cleanup error. If broken, the host never learns of the session and
  cannot close it. No check.
- Instance reads (`authenticationState.read`, `listConfiguration`, `checkReadiness`) never wait on
  a login iterator's progress. If broken, the host still drains the login, so only the account read
  and the `succeeded` publication wait; disposal aborts the read. Check:
  `authentication_read_beside_login` (opt-in, with `authenticationFlows`), which covers
  `authenticationState.read()` only; `listConfiguration` and `checkReadiness` beside a login have no
  check.
- An instance read (`checkReadiness`, `listConfiguration`, `authenticationState.read`) settles after
  its signal aborts, once its own cleanup finishes, independently of the instance's native
  `dispose()`. The host disposes an instance natively only once every native operation on it has
  settled, so if broken, a read that settles only when native `dispose()` releases it keeps
  `dispose` waiting for that read while native `dispose()` waits behind it: the caller's own call
  still rejects at its abort, but disposal never finishes. Check: `instance_read_abort` (opt-in,
  with `instanceReadAbortTimeoutMs`).
- A login iterator ends after its signal aborts, once its own cleanup finishes; it may yield more
  after its terminal output. If broken, the login stays owned: sessions and logins on the instance
  are refused and `dispose` waits. No check.
- A result is definitive only when the harness has finished: cancellation `canceled` or
  `completed`; sign-out and typed input `completed`; interruption `completed` or `canceled`;
  steering and a request resolution `delivered`. `accepted`, `waiting_for_request` and
  `delivery_uncertain` mean unsettled; a `failed` or `rejected` receipt means nothing was applied.
  A call may stay pending until its teardown (its session's close, its attempt's cancel, its
  attempt's abort, which the host sends in the same tick as the cancel): the host dispatches that
  teardown before it joins the call. If an early definitive receipt is returned, the host releases
  its fence while harness work continues; if `accepted` never resolves, the work stays owned. Check:
  `authentication_flow` (a cancel dispatched in the same tick as the attempt's abort returns
  `canceled` or `completed` once both are joined, and the login ends once its signal aborts).
- A native `close()` settles without waiting for the runtime to call the turn iterator's `return()`:
  the runtime awaits the close first and calls `return()` only after it. If broken, the close and
  the turn wait on each other, so `close`, `dispose` and the turn never settle. Check:
  `close_beside_turn` (opt-in, with `closeBesideTurn`).
- Native pulls and turn operations still pending at a native `close()` (the iterator's next
  `next()`, steering, an interruption, a request resolution) settle after that close without
  waiting for the runtime to call the raw iterator's `return()`: the runtime joins them before it
  calls `return()`. If broken, for example a steer that returns `delivery_uncertain` only once
  `return()` releases its local cleanup, the public `close()`, `dispose()` and the turn stall even
  though the native session closed promptly. Check: `close_beside_turn`, which enters the next pull
  and a steer or an interruption before it closes.
- A close that resolves has ended the native session; a turn's iterator ends after its terminal
  output or its session's close, and `return()` resolves after its own cleanup. If broken, the host
  frees the session's slot while it runs on, or keeps the turn owned and `close` and `dispose` wait;
  an iterator cleanup that throws after the provider's close makes the runtime's close reject, so the
  host keeps the session's cleanup owner, whose retry then completes without another native close.
  No check.
- A request resolution that is `delivered` was taken by the harness; one `rejected` with
  `requestState: "pending"` applied nothing and the request is still open. If broken, a false
  `delivered` settles the request and clears its deadline, so the native request can stay open and
  the turn waits for the harness to end it; a false `pending` sends the host's own cancel after an
  answer the harness took. No check.

Session stores:

- `save(record, expectedOwner)` and `delete(sessionId, owner)` apply atomically only while that
  owner holds the record (`null`: none stored), and otherwise reject with
  `AgentSessionStoreConflictError`, changing nothing; deleting an absent record resolves. If broken,
  two acquisitions can both write or delete one record. No check.
- A settled `save` or `delete` is final: a rejection means the change did not and will not apply. A
  store that cannot know keeps the promise pending, or resolves the outcome itself before settling.
  The host also reconciles a lost acknowledgement by read-back. If a rejected save applies later, a
  failed opening's record can reappear after its native session closed: `resumeSession` then either
  resumes it as an ordinary session, whose `close` deletes it, or fails natively, leaving nothing
  live and the id free, and the record stays until the application deletes it from its store.
  No check.
- `load` returns the latest settled write. If broken, a stale read-back can make a handle report
  its own write as superseded, or treat a committed claim as a store error to retry. No check.
- A record round-trips exactly, its provider binding untouched. If broken, a resume fails natively,
  or, when the altered binding is still valid for the provider, resumes a different native session
  than the one the host saved. No check.

## When the harness never settles

With a provider that keeps the contract above, every public call settles within its deadline
(`limits.requestTimeoutMs` for a turn's requests, `limits.interruptTimeoutMs` for its interruptions,
`limits.authenticationTimeoutMs` for a login) or once the application's own teardown runs (`close`, `dispose`,
`cancelAuthentication`, or aborting the call's signal), because the host dispatches each teardown
before it joins the work the teardown releases.

The host waits as long as the harness's native work does, and never guesses that it ended. An
opening, a parked session reopening, a turn and its interruption, steering or request resolution, a
login and its cancel, input or sign-out, `close()` and `dispose()` each stay pending while the
harness work they own has not settled, and a fence an uncertain failure left keeps sessions, logins
and disposal refused on its instance until its `retryCleanup()` succeeds. A harness that never
settles therefore leaves the host unable to dispose that instance. Stop the host's process, or the
workspace that runs the harness, and confirm outside the host that the harness's own processes for
that instance (its session, its login program, its sign-out) have exited. Only then is it safe to
create a replacement host on the same store and `resumeSession` a durable record: the replacement
takes the record over under a new owner, and the stopped host can no longer write it.

## Errors and cleanup

Provider events pass through unchanged: `onEvent`, `onOutput` and `stream` receive the validated
protocol events the provider published, so a `runtime.error` payload carries the harness's own text
unless the application asks the provider for a `displayPolicy`. Host-written messages apply only to
the errors the host throws and to authentication state.

Host refusals are `AgentHostError` with a `code` from `AGENT_HOST_ERROR_CODES`. Provider failures,
thrown or in a failed receipt, pass through one boundary: they surface only from the call that
caused them, as a fresh `AgentHostError` (`agent_host_provider_failed`, or the operation's own code)
whose `failure` keeps the provider's code, category and recovery with a host-written message. That
holds for a provider that throws the host's own `AgentHostError` class too. An abort reason the host
itself gave the provider comes back as a fresh `AgentHostError` built from the code and message the
host recorded when it aborted, so nothing the provider attached to that reason reaches the caller. A steering result that is not `delivered`
carries the same sanitized `error`, and so does a driver that fails to materialize. When
`createAgentHost` fails after other instances materialized and the runtime registry could not
finish disposing one of them, it rejects with an `AgentHostCleanupError` whose `retryCleanup()`
drives the registry's cleanup retry. A retry that fails again rejects with an `AgentHostError` and
follows the registry's newer cleanup error the next time; a disposal still owed also rejects, as
incomplete cleanup, and the next retry drives it again.
The harness's own error text can carry secrets and never reaches a host error, its `cause`, a receipt
or a state. Errors from the application's callbacks pass through unchanged. Store errors do not:
no object a store supplies ever reaches the application by identity. Every store rejection becomes
an `AgentHostError` coded `agent_host_store_failed`, or `agent_host_store_conflict` for the store's
conflict refusal, whose `store` field holds string copies of the rejection's `name`, `code` and
`message`, read through the guard (a string rejection is its message; a rejection any part of whose
inspection throws contributes none), and nothing else: no reference to the original object, its
cause chain or any callable. A loaded record whose inspection throws is `agent_host_store_failed`,
and every loaded record is a JSON copy the host owns. When provider cleanup fails, the host throws
`AgentHostCleanupError`, an `AggregateError` whose `retryCleanup()` repeats only the cleanup that
remains. A session's cleanup can have more than one owner (a turn's rejection and the next turn's).
Every owner of one failure observes its one recovery, so a retry that joins it while it runs settles
with it, and once that failure settled a retry resolves at once: none waits behind a later turn, even
one whose own callback awaits it. A requested close or disposal keeps its own path, dispatching the
running turn's native close before it joins the turn. Until it succeeds, the session's record and its live-session slot are kept, and a parked
session's next turn throws the same error. A turn after idle parking waits for the parked session's
native close before resuming it.

## Platforms

macOS and Linux with Node.js 22 or newer.
