// ------------------------------------------------------------------------------------------------
//                turnRunner.ts - One OpenCode prompt: native events, requests and turn settlement
// ------------------------------------------------------------------------------------------------

import { AgentProviderContractError, type AgentProviderOutput } from '@agen-ai/agent-runtime';

import { ProviderTurnUncertaintyError, providerTurnCleanupError, type ProviderRunTurnContext } from '@agen-ai/provider-kit';

import type { OpenCodeCollaborationGraph } from './collaboration.js';
import { mapOpenCodeEvent, openCodeLateFieldWarnings, type OpenCodeTerminal } from './events/mapper.js';
import { createOpenCodeNotices } from './events/notices.js';
import { createOpenCodeTurnState, openCodeOutput, openCodeProviderRefs, type OpenCodeCarried, type OpenCodeTurnContext } from './events/types.js';
import { OPENCODE_CREDENTIALS_REFRESHED, OPENCODE_CREDENTIALS_UNFINISHED, OPENCODE_KEYS_PENDING_SIGNAL, type OpenCodeConsumerItem,
  type OpenCodeEventConsumer } from './eventRouter.js';
import type { OpenCodeDisplay } from './displayText.js';
import { OpenCodeWriteCallers, type OpenCodeWriteOwner } from './joinedCalls.js';
import type { OpenCodeMaterialization, OpenCodeMaterializationRuntime } from './materializationRuntime.js';
import type { OpenCodeReplyReceipt } from './requests/delivery.js';
import type { OpenCodePendingRequest } from './requests/types.js';
import type { OpenCodeReservation, OpenCodeSessionOwner } from './sessionOwner.js';
import type { OpenCodeSessionSettings } from './sessionSettings.js';
import { OPENCODE_SESSION_STOPPED, openCodeStopCaused } from './sessionStop.js';
import { openCodeSettingNoticePayload } from './settingReports.js';
import { createOpenCodeConfigurationCatalog } from './configurationCatalog.js';
import type { OpenCodeEffectiveSettings } from './effectiveSettings.js';
import { openCodeOmissionNotices, openCodeOmissionPublished, openCodeOmissionWarning, type OpenCodeOmissionSlot } from './variantOmissions.js';
import { OPENCODE_ANCESTRY_UNREAD } from './sessionTree.js';
import { createOpenCodeTurnPublication } from './turnPublication.js';
import { OPENCODE_KEYS_PENDING, openCodeInputSummary, openCodeTurnMapping, removeUndeliveredOpenCodePrompt, settleOpenCodeTurn } from './turnSettlement.js';
import { createOpenCodeTurnRequests, type OpenCodeTurnRequests } from './turnRequests.js';
import { openCodeTurnReasonCode, OpenCodeTurnError } from './turnErrors.js';
import { assertOpenCodeSessionTakesImages } from './inputCapability.js';
import { createOpenCodeReferenceResolver } from './contentReferences.js';
import { interruptOpenCodeTurn } from './steering.js';
import { prepareOpenCodePrompt } from './turnInput.js';
import { submitOpenCodePrompt } from './promptSubmission.js';
import { observeOpenCodeApplication } from './applicationCallbacks.js';
import { within } from './within.js';
import { openCodeUnreachable } from './transport/client.js';

// ------------------------------------------------------------------------------------------------
//                Contracts
// ------------------------------------------------------------------------------------------------

export interface OpenCodeActiveTurn {
  readonly turnId: string;
  readonly materialization: OpenCodeMaterialization;
  readonly consumer: OpenCodeEventConsumer;
  readonly requests: OpenCodeTurnRequests;
  /** The prompt was handed to the transport: OpenCode may have it, whatever its answer. */
  promptSubmitted: boolean;
  /** OpenCode accepted the prompt: the turn has started at OpenCode and can be steered. */
  promptAccepted: boolean;
  /** OpenCode's inbox entry for the prompt, once it answered: the execution it is delivered into is the turn's. */
  promptInbox?: string;
  interrupted: boolean;
  /** The turn's own signal: its abort is the turn's stop, whose teardown reads what OpenCode was sent. */
  readonly signal?: AbortSignal;

}

export interface OpenCodeTurnDependencies {
  readonly runtime: OpenCodeMaterializationRuntime;
  /** The session's owner: the turn's server is acquired, and its every write authorized, through it. */
  readonly owner: OpenCodeSessionOwner;
  readonly graph: OpenCodeCollaborationGraph;
  readonly display: OpenCodeDisplay;
  /** The session's one writer of OpenCode's agent and model. */
  readonly settings: OpenCodeSessionSettings;
  readonly turns: { active: OpenCodeActiveTurn | null };
  readonly closeAttempt: () => Promise<void> | undefined;
  readonly nativeSessionId: string;
  readonly now: () => Date;
  /** Tells the instance a content-free reason: an application callback's failure, the application's. */
  readonly warn?: (reasonCode: string) => void;
  /** What a turn's subagents left open for the next turn (detached work, carried past the turn's end). */
  readonly carried: OpenCodeCarried;
}

/**
 * A slot's omissions as warnings, named as the catalog publishes them; whether each reaches the turn's reader is decided as
 * the instance's boundary hands it over (`openCodeHandedOver`).
 */
function omissionWarnings(omissions: OpenCodeOmissionSlot, dependencies: OpenCodeTurnDependencies, command: ProviderRunTurnContext,
  effective: OpenCodeEffectiveSettings | undefined, context: OpenCodeTurnContext, occurredAt: string): AgentProviderOutput[] {
  const pending = omissions.pending();
  return openCodeOmissionNotices(pending, () => createOpenCodeConfigurationCatalog({ display: dependencies.display, effective,
    configuration: command.configuration })).map((entry, index) => openCodeOmissionWarning(openCodeOutput(context, occurredAt,
    { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context), payload: openCodeSettingNoticePayload(entry) }), omissions, pending[index]!));
}

/**
 * A plan turn's agent goes back before the turn ends, once OpenCode no longer runs it; else, or unconfirmed, a warning,
 * and close tries again. It is the turn's own cleanup, authorized while the session is open even after a stop.
 */
async function restorePlanMode(command: ProviderRunTurnContext, dependencies: OpenCodeTurnDependencies, reservation: OpenCodeReservation,
  materialization: OpenCodeMaterialization | undefined, context: OpenCodeTurnContext, occurredAt: string,
  owner: OpenCodeWriteOwner, settled = true): Promise<readonly AgentProviderOutput[]> {
  if (command.interactionMode !== 'plan' || !materialization) return [];
  // OpenCode 2.2.5 cannot clear a session's agent: one that was on OpenCode's own goes back to OpenCode's default as it
  // is now, read for this restore, never the one last read; an agent the session held before goes back as found.
  const current = settled ? await materialization.refreshSettings().catch(() => undefined) : undefined;
  const client = dependencies.owner.gated(reservation, materialization.client, true);
  const omissions = dependencies.settings.omissions();
  const { restored, notices } = settled ? await dependencies.settings.endPlanTurn({ client, effective: current, owner, omitted: omissions.sink })
    .catch(() => ({ restored: false, notices: [] })) : { restored: false, notices: [] };
  const warnings = [...notices.map((entry) => openCodeOutput(context, occurredAt, { type: 'runtime.warning',
    providerRefs: openCodeProviderRefs(context), payload: openCodeSettingNoticePayload(entry) })),
  ...omissionWarnings(omissions, dependencies, command, current, context, occurredAt)];
  if (!restored && !notices.some(({ kind }) => kind === 'unconfirmed')) {
    warnings.push(openCodeOutput(context, occurredAt, { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context), payload: {
      code: 'opencode_plan_mode_not_restored', message: 'OpenCode did not confirm leaving plan mode; closing the session tries again.' } }));
  }
  return warnings;
}

// ------------------------------------------------------------------------------------------------
//                Turn Execution
// ------------------------------------------------------------------------------------------------

/** Reads that did not finish, told to the turn as content-free warnings: the credential set's, and an opening's subagent lists. */
const SIGNALED_WARNINGS: ReadonlyMap<symbol, Readonly<{ code: string; message: string }>> = new Map([
  [OPENCODE_CREDENTIALS_UNFINISHED, { code: 'opencode_credential_read_late',
    message: 'OpenCode\'s configuration, or a file it names, could not be read in time, so output was released with the credentials known then.' }],
  [OPENCODE_ANCESTRY_UNREAD, { code: 'opencode_ancestry_read_late',
    message: 'OpenCode\'s subagent sessions could not all be read in time, so subagents from before this connection may be missing.' }],
]);

/** Every output leaves through the turn's publication, which ends every item it started on every exit; one it refuses fails the turn. */
export async function* runOpenCodeTurn(
  command: ProviderRunTurnContext,
  dependencies: OpenCodeTurnDependencies,
  reservation: OpenCodeReservation,
  wait: Readonly<{ owner: OpenCodeWriteOwner; leave: () => void; signal?: AbortSignal }>,
): AsyncIterable<AgentProviderOutput> {
  const { owner, signal: caller } = wait;
  // The turn's cleanup once its reader may have left: a close joining it owns it, else a reader that left gets one report.
  const cleanup = new OpenCodeWriteCallers();
  cleanup.include(owner);
  const state = createOpenCodeTurnState(dependencies.carried);
  const publication = createOpenCodeTurnPublication(dependencies.display);
  /** Outputs published one by one, none or more each, a variant warning's decision carried to what it published. */
  const published = (outputs: readonly AgentProviderOutput[]) => outputs.flatMap((output) => {
    const shown = publication.publish([output]);
    for (const entry of shown) openCodeOmissionPublished(output, entry);
    return shown;
  });
  let materialization: OpenCodeMaterialization | undefined;
  let context: OpenCodeTurnContext = { sessionId: command.sessionId, turnId: command.turnId,
    nativeSessionId: dependencies.nativeSessionId, materializationRevision: 'unstarted', display: dependencies.display };
  const now = () => dependencies.now().toISOString();
  let active: OpenCodeActiveTurn | undefined;
  let announced = false;
  let historyAnchor: string | undefined;
  let flushAccepted: ((connectionClosed: boolean) => AsyncIterable<AgentProviderOutput>) | undefined;
  const waitForSessionClose = () => dependencies.closeAttempt()?.then(() => true, () => false);
  const warnings: AgentProviderOutput[] = [];
  let failed = false;
  let stopping: Promise<void> | undefined;
  /** Once per turn, while an encrypted key's candidate passphrases are still being tried: as it starts, ends, or attempts begin. */
  let keysTold = false;
  const keysWarning = (): readonly AgentProviderOutput[] => {
    if (keysTold) return [];
    keysTold = true;
    return [openCodeOutput(context, now(), { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context), payload: OPENCODE_KEYS_PENDING })];
  };
  const keysPending = () => (dependencies.display.credentials.keysPending() ? keysWarning() : []);
  /** The variants this turn's settings left out, warned of as the turn starts. */
  const omissions = dependencies.settings.omissions();
  const omitted = () => published(omissionWarnings(omissions, dependencies, command, materialization?.effective(), context, now()));
  /** The turn starts at OpenCode once OpenCode accepted its prompt; a steer from then on follows that prompt. */
  const announce = (): readonly AgentProviderOutput[] => {
    announced = true;
    return [...publication.publish([openCodeOutput(context, now(), { type: 'turn.started', providerRefs: openCodeProviderRefs(context), payload: { message: openCodeInputSummary(command, dependencies.display) } }),
      openCodeOutput(context, now(), { type: 'turn.state_changed', providerRefs: openCodeProviderRefs(context), payload: { state: 'running' } }),
      ...warnings.splice(0)]), ...omitted()];
  };
  try {
    materialization = await dependencies.owner.acquire(reservation);
    context = { ...context, materializationRevision: materialization.revision };
    const client = dependencies.owner.gated(reservation, materialization.client);
    // An account saved since the last read (another client's login) is learned before this turn's output is published.
    void materialization.refreshSavedAccounts();
    const prompt = await prepareOpenCodePrompt({ parts: command.parts, resolveReferences: createOpenCodeReferenceResolver(materialization.client),
      ...(command.summary ? { summary: command.summary } : {}), ...(command.signal ? { signal: command.signal } : {}) });
    // The catalogs read at opening, or after the turn before, decide; this turn reads them again once it ends.
    const effective = materialization.effective();
    await materialization.refreshMcpServers(command.signal);
    const preparing = dependencies.settings.beginTurn({ client, effective, interactionMode: command.interactionMode, owner, omitted: omissions.sink,
      ...(command.signal ? { signal: command.signal } : {}) });
    const told = await (caller ? within(preparing, caller) : preparing);
    warnings.push(...told.map((entry) => openCodeOutput(context, now(), { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context),
      payload: openCodeSettingNoticePayload(entry) })), ...keysPending());
    if (prompt.images > 0) await assertOpenCodeSessionTakesImages(materialization, context.nativeSessionId, effective, command.signal);
    const owned = materialization;
    const consumer = owned.attach();
    const requests = createOpenCodeTurnRequests({ materialization: owned, graph: dependencies.graph, publication,
      mapping: () => openCodeTurnMapping(context, state, owned, now()) });
    const turn: OpenCodeActiveTurn = { turnId: command.turnId, materialization: owned, consumer, requests, promptSubmitted: false, promptAccepted: false,
      interrupted: false, ...(command.signal ? { signal: command.signal } : {}) };
    active = turn;
    dependencies.turns.active = turn;
    observeOpenCodeApplication(command.onProviderExecutionStarted, dependencies.warn);
    // The session's gate authorizes the prompt as it is sent: a stop or close the callback asked for leaves it unsent, the
    // turn canceled, nothing to interrupt. Once sent, its receipt is read whatever the turn's caller does since, and the
    // connection holds the entry, so whoever releases it cancels the entry until OpenCode delivers it.
    const inbox = await submitOpenCodePrompt({ client, ingress: owned.router.ingress, inbox: owned.inbox,
      nativeSessionId: context.nativeSessionId, owned: owned.owned, purpose: 'prompt', body: prompt.body,
      dispatched: () => { turn.promptSubmitted = true; }, owner, ...(caller ? { caller } : {}) });
    if (!inbox) throw new OpenCodeTurnError('opencode_prompt_receipt_invalid');
    historyAnchor = inbox;
    turn.promptInbox = inbox;
    turn.promptAccepted = true;
    // A stop asked while the prompt's receipt was on its way (a write is never cut short): now that OpenCode holds the
    // entry, the stop reaches it there.
    if (turn.interrupted) await interruptOpenCodeTurn(turn, context.nativeSessionId, { owner }).catch(() => undefined);
    yield* announce();
    let delivered = false;
    const notices = createOpenCodeNotices(owned.client);
    async function* consume(item: OpenCodeConsumerItem): AsyncGenerator<AgentProviderOutput, OpenCodeTerminal | undefined> {
      if (item.kind === 'failed') throw item.error;
      if (item.kind === 'signal') {
        const warning = SIGNALED_WARNINGS.get(item.signal as symbol);
        if (warning) {
          yield* publication.publish([openCodeOutput(context, now(), { type: 'runtime.warning', providerRefs: openCodeProviderRefs(context), payload: warning })]);
          return undefined;
        }
        if (item.signal === OPENCODE_KEYS_PENDING_SIGNAL) {
          yield* publication.publish(keysWarning());
          return undefined;
        }
        if (item.signal === OPENCODE_CREDENTIALS_REFRESHED) {
          yield* publication.publish(openCodeLateFieldWarnings({ context, occurredAt: now() }));
          return undefined;
        }
        const { pending, receipt } = item.signal as { pending: OpenCodePendingRequest; receipt: OpenCodeReplyReceipt };
        yield* requests.received(pending, receipt);
        return undefined;
      }
      const occurredAt = now();
      const mapped = mapOpenCodeEvent({ context, state, graph: dependencies.graph, occurredAt, workspace: owned.workspace,
        mcpServers: owned.mcpServers(), inboxId: historyAnchor, delivered, descendant: owned.descendant }, item.event);
      if (mapped.delivered) delivered = true;
      const noticed = await notices.observe({ context, occurredAt, delivered, descendant: owned.descendant,
        ...(command.signal ? { signal: command.signal } : {}) }, item.event);
      yield* requests.withdraw(mapped);
      yield* publication.publish([...mapped.outputs, ...noticed]);
      yield* requests.observe(mapped);
      if (mapped.ask) yield* requests.ask(mapped.ask);
      return mapped.terminal;
    }
    const drainAccepted = async function* (connectionClosed: boolean) {
      for await (const item of consumer.drain()) {
        if (item.kind === 'failed') break;
        try {
          if ((yield* consume(item)) && !connectionClosed) break;
        } catch { /* A failure mapping one event leaves the later native evidence intact. */ }
      }
    };
    flushAccepted = drainAccepted;
    while (!state.terminal) {
      const terminal = yield* consume(await consumer.next(command.signal));
      if (!terminal) continue;
      const connectionClosed = await waitForSessionClose() ?? false;
      if (connectionClosed) yield* drainAccepted(true);
      flushAccepted = undefined;
      const occurredAt = now();
      yield* await requests.end(owner);
      if (!delivered) yield* published(await removeUndeliveredOpenCodePrompt(owned, context, inbox, occurredAt, owner));
      yield* published(await restorePlanMode(command, dependencies, reservation, owned, context, occurredAt, owner));
      yield* published(keysPending());
      yield* settleOpenCodeTurn({ publication, context, state, materialization: owned, occurredAt, outcome: terminal.outcome, connectionClosed, historyAnchor,
        ...(terminal.outcome === 'failed' ? { reasonCode: 'opencode_execution_failed' } : {}),
        ...(terminal.errorType ? { reason: terminal.errorType } : {}) });
    }
  } catch (error) {
    failed = true;
    // Before admission the turn has published nothing. Its reader leaves immediately; the inbox and teardown
    // retain the receipt, even if OpenCode only confirms admission after the HTTP connection resets.
    const abandonedAdmission = !announced && active?.promptSubmitted && !active.materialization.owned && openCodeUnreachable(error);
    if (!announced && (caller?.aborted || abandonedAdmission)) {
      if (active?.promptSubmitted) {
        stopping = dependencies.runtime.stopCurrent(materialization?.revision, undefined, owner);
        void stopping.catch(() => undefined);
      }
      if (caller?.aborted) {
        // Its reader is gone, so the turn's own cleanup puts back a plan switch OpenCode may have applied, once it no longer runs the turn.
        const settled = await (stopping ?? Promise.resolve()).then(() => true, () => false);
        await restorePlanMode(command, dependencies, reservation, materialization, context, now(), cleanup, settled).catch(() => undefined);
        throw caller.reason;
      }
      throw new ProviderTurnUncertaintyError({ cause: error });
    }
    if (flushAccepted) yield* flushAccepted(await waitForSessionClose() ?? false);
    const withdrawn = await active?.requests.end(cleanup).catch(() => []) ?? [];
    const occurredAt = now();
    // OpenCode loads a session's agent at each step, so a plan turn it may run is settled before plan mode goes back: one it accepted
    // is interrupted; one sent and never answered is stopped with its connection, as close stops it, and close or the next turn restores.
    let settled = state.terminal !== undefined || command.interactionMode !== 'plan' || !active?.promptSubmitted;
    if (!settled && active?.promptAccepted) settled = (await interruptOpenCodeTurn(active, dependencies.nativeSessionId, { owner }).catch(() => undefined))?.kind === 'settled';
    else if (!settled) await dependencies.runtime.stopCurrent(materialization?.revision, undefined, owner).catch(() => undefined);
    const restoring = state.terminal ? [] : await restorePlanMode(command, dependencies, reservation, materialization, context, occurredAt, cleanup, settled);
    if (active?.promptSubmitted || state.terminal) {
      // The outcome stays unknown, but nothing this turn showed is left running: a request first, then its items. A turn
      // OpenCode never confirmed started has shown nothing.
      if (announced) {
        yield* published(restoring);
        yield* withdrawn;
        yield* publication.teardown(openCodeTurnMapping(context, state, materialization, occurredAt), command.signal?.aborted ? 'canceled' : 'failed',
          () => (error instanceof AgentProviderContractError ? undefined : materialization?.usage.checkpoint('observation_interrupted')));
      }
      let reported: unknown = error instanceof ProviderTurnUncertaintyError ? error : new ProviderTurnUncertaintyError({ cause: error });
      try {
        stopping = dependencies.runtime.stopCurrent(materialization?.revision, undefined, owner);
        await stopping;
      } catch (cleanupError) { reported = providerTurnCleanupError(reported, cleanupError); }
      throw reported;
    }
    if (!announced) {
      yield* [...publication.publish([openCodeOutput(context, occurredAt, { type: 'turn.started', providerRefs: openCodeProviderRefs(context), payload: { message: openCodeInputSummary(command, dependencies.display) } }),
        ...warnings.splice(0)]), ...omitted()];
    }
    yield* published(restoring);
    // A turn the session's stop cut short ends as that stop (`sessionStop.ts`).
    const stopped = !dependencies.owner.isOpen() && openCodeStopCaused(error);
    yield* settleOpenCodeTurn({ publication, context, state, materialization, occurredAt, outcome: stopped || command.signal?.aborted ? 'canceled' : 'failed',
      ...(stopped ? { reason: OPENCODE_SESSION_STOPPED } : { reasonCode: openCodeTurnReasonCode(error) }), historyAnchor });
  } finally {
    // A reader that returned early leaves a turn OpenCode may still run: it is settled before the session takes other
    // work (interrupted, or its connection stopped), and its plan mode goes back once OpenCode no longer runs it.
    if (active?.promptAccepted && !state.terminal && !failed) {
      wait.leave();
      // The application's answer already on its way is answered before OpenCode is told to stop (D49, review 32 A).
      await active.requests.active()?.pending.answering;
      const interrupted = (await interruptOpenCodeTurn(active, dependencies.nativeSessionId, { owner }).catch(() => undefined))?.kind === 'settled';
      const settled = interrupted || await dependencies.runtime.stopCurrent(active.materialization.revision, undefined, owner).then(() => true, () => false);
      await restorePlanMode(command, dependencies, reservation, active.materialization, context, now(), cleanup, settled).catch(() => undefined);
    }
    // A caller can leave while the error publications are suspended at a yield. Its connection still needs teardown.
    if (caller?.aborted && failed && active?.promptSubmitted && !stopping) {
      await dependencies.runtime.stopCurrent(materialization?.revision, undefined, owner).catch(() => undefined);
    }
    await active?.requests.refuseAll(cleanup);
    active?.consumer.detach();
    if (active && dependencies.turns.active === active) dependencies.turns.active = null;
    // The next turn uses what OpenCode's catalogs hold once this one ended; a server that failed reads them as it opens again.
    if (active) {
      try {
        active.materialization.assertAlive();
        void active.materialization.refreshSettings().catch(() => undefined);
      } catch { /* nothing left to read from */ }
    }
  }
}
