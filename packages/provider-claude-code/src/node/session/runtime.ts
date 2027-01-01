// ------------------------------------------------------------------------------------------------
//                runtime.ts - One Claude Code query as a provider session (B4, D34, D47, checklist 3 to 5)
// ------------------------------------------------------------------------------------------------
// Two stages: the reader pulls every frame the SDK decodes into the inbox (inbox.ts), never waiting for
// the application; the router takes them in order through ingress (ingress.ts) and pauses only while
// the running turn's output, or between turns the idle buffer, is full (flow.ts). A turn pushes one
// prompt and ends through the one teardown (teardown.ts). Its prompt is written after the provider's
// bounded read of Claude Code's report of its configuration (learning.ts); an abort or interrupt before
// then writes nothing. Interruption is dispatched once per turn and every later interrupt, and close, join it; it
// completes on Claude's terminal result, and its grace starts at dispatch, so it settles without
// Claude's reply and while output is paused. Close ends an entered turn through that interruption,
// routes every frame Claude Code wrote before it, in order, then closes the query and ends Claude
// Code's process group; nothing in it waits on a reply Claude may withhold.

import { randomBytes } from 'node:crypto';

import type { AgentTurnId } from '@agen-ai/agent-protocol';
import {
  isAgentRuntimeSessionCloseReason, type AgentProviderStartTurnInput, type AgentProviderTurnExecution, type AgentTurnSteeringResult,
} from '@agen-ai/agent-runtime';

import { captureClaudeCodeTurn, reserveClaudeCodePrompt } from '../controls/prompt.js';
import { invokeClaudeCodeCallback, emitClaudeCodeDiagnostic } from '../diagnostics.js';
import { withClaudeCodeDisplayPolicy } from '../displayText.js';
import { claudeCodeError, ClaudeCodeProviderError } from '../errors.js';
import { CLAUDE_CODE_CREDENTIALS_UNSETTLED, CLAUDE_CODE_KEYS_PENDING, CLAUDE_CODE_PROTECTION_WARNINGS } from '../learning.js';
import { createClaudeCodeCollaborationGraph } from '../mapping/collaboration.js';
import { createClaudeCodeContentMapper } from '../mapping/content.js';
import { claudeCodeReadsMode, claudeCodeSetsMode } from '../permissionModes.js';
import { createClaudeCodeRequestBridge } from '../requests/bridge.js';
import { nativeRecord, type ClaudeCodeUserMessage } from '../sdk/contracts.js';
import { ClaudeCodeTurnOutputs } from '../turn/publication.js';
import { createClaudeCodeUsage } from '../usage.js';
import {
  claudeCodeBackgroundWrite, createClaudeCodeCloseHandOver, createClaudeCodeCloseOutcome, createClaudeCodeWriteOwner, joinClaudeCodeDisposal,
  ownClaudeCodeReceipt, waitForClaudeCodeCaller,
  type ClaudeCodeDeparture, type ClaudeCodeWriteOwner,
} from './callerWait.js';
import { createClaudeCodeCloseCycle } from './closeCycle.js';
import type { ClaudeCodeCleanup, ClaudeCodeRuntimeInput, ClaudeCodeSessionCore } from './core.js';
import { CLAUDE_CODE_FLOW_DEFAULTS, createClaudeCodeFlow } from './flow.js';
import { createClaudeCodeInbox } from './inbox.js';
import { claudeCodeModeRestoreCode, createClaudeCodeModes } from './modes.js';
import { createClaudeCodeIngress } from './ingress.js';
import { CLAUDE_CODE_MEMBER_INPUT, claudeCodeUserMessage } from './input.js';
import type { ClaudeCodeNativeConnection } from './native.js';
import { createClaudeCodePromptCallbacks } from './prompts.js';
import { createClaudeCodeInFlight, createClaudeCodeSender, sendClaudeCodeWrite, type ClaudeCodeControl, type ClaudeCodeSettled } from './sent.js';
import { createClaudeCodeSessionState, setClaudeCodePermissionMode } from './state.js';
import { createClaudeCodeSteering } from './steering.js';
import { CLAUDE_CODE_INTERRUPT_GRACE_MS, endClaudeCodeTurn } from './teardown.js';
import type { ClaudeCodeTurnExit, ClaudeCodeTurnState } from './turn.js';

/** The share of close's deadline the turn's interrupt and the frames before it leave to the steps after them (teardown, restore, hand-back). */
const CLAUDE_CODE_CLOSE_KEPT_SHARE = 0.25;
/** An owed interrupt is sent again after this, then ever less often, up to the maximum. */
const CLAUDE_CODE_INTERRUPT_RETRY_MS = 100;
const CLAUDE_CODE_INTERRUPT_RETRY_MAX_MS = 5_000;

export type { ClaudeCodeRuntimeInput } from './core.js';
type InterruptOutcome = 'completed' | 'accepted' | 'failed';

export type ClaudeCodeRuntime = ReturnType<typeof createClaudeCodeRuntime>;
/** `composed`: the provider wrote the input itself (an operation such as `/compact`), so no member is its author. */
type ClaudeCodeTurnInput = AgentProviderStartTurnInput & { readonly composed?: true; readonly onDispatched?: () => void };

export function createClaudeCodeRuntime(input: ClaudeCodeRuntimeInput) {
  const run = <T>(operation: () => T): T => withClaudeCodeDisplayPolicy(input.displayPolicy, operation);
  const graph = createClaudeCodeCollaborationGraph(input.now);
  const inbox = createClaudeCodeInbox();
  const compactSummaries = new Map<string, string>();
  /** The reasons output protection is incomplete that a turn of this session has warned of. */
  const protectionWarned = new Set<string>();
  let signalClosing!: () => void;
  const closingStarted = new Promise<void>((resolve) => { signalClosing = resolve; });
  const core: ClaudeCodeSessionCore = {
    input, run, graph, anchors: new Map(), held: [], flow: createClaudeCodeFlow(), compacted: new Set(), closing: closingStarted,
    limits: { ...CLAUDE_CODE_FLOW_DEFAULTS, ...input.flowLimits },
    bridge: undefined as never, steering: undefined as never, routerContext: undefined as never, modes: undefined as never,
    report: (reasonCode, detail) => emitClaudeCodeDiagnostic(input.diagnostics, {
      reasonCode, exitCode: null, signal: null, stderrBytes: 0, harnessLogs: input.diagnostics.harnessLogs, ...detail,
    }),
    state: createClaudeCodeSessionState(input.nativeSessionId, { capabilities: new Set(), models: [], raw: {} }, input.fresh),
    usage: createClaudeCodeUsage('unknown'), connection: undefined, active: undefined, status: 'open', closeBy: undefined,
    lastChainUuid: undefined, assistantError: undefined,
  };
  const graceMs = input.interruptGraceMs ?? CLAUDE_CODE_INTERRUPT_GRACE_MS;
  /** What is left of close's one deadline, or the grace while the session is open. */
  const remaining = () => (core.closeBy === undefined ? graceMs : Math.max(0, core.closeBy - performance.now()));
  /** What is left for the turn's interrupt and the frames before it: during close, all but the share kept for the steps after them. */
  const remainingForTurn = () => (core.closeBy === undefined ? graceMs : Math.max(0, remaining() - graceMs * CLAUDE_CODE_CLOSE_KEPT_SHARE));
  /** `operation`, or nothing once `left` (close's deadline by default) runs out. */
  const withinClose = <T>(operation: Promise<T>, left = remaining): Promise<T | undefined> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([operation, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), left()); })])
      .finally(() => clearTimeout(timer));
  };
  /** Claude Code's output ended; with every process the session started exited too, its exit is observed. */
  let endOutput!: () => void;
  const outputEnded = new Promise<void>((resolve) => { endOutput = resolve; });
  /**
   * Claude Code's observed exit: its stdout read to the end (every answer and report it wrote taken), then every process the session
   * started exited. Only this settles a request or a receipt as unanswered.
   */
  const observedExit = (): Promise<void> => {
    const receiver = core.connection;
    return receiver ? outputEnded.then(() => receiver.exited()) : cycle.exited;
  };
  const settledLate = (operation: string, outcome: string) => core.report('claude_code_abandoned_call_settled', { operation, outcome });
  const cleanupWrites = createClaudeCodeWriteOwner();
  const closeOutcome = createClaudeCodeCloseOutcome();
  const cleanupOwners = [cleanupWrites, input.disposalWrites ?? claudeCodeBackgroundWrite] as const;
  /**
   * How a caller whose signal aborted leaves its owner. The registry stops the session to close it (its marked reason) before it calls
   * the provider's close: what the operation sent is close's from then on, and waits for close's callers to enter.
   */
  const closeHandOver = createClaudeCodeCloseHandOver(cleanupOwners, isAgentRuntimeSessionCloseReason);
  const { departure } = closeHandOver;
  const observerFailure = () => core.report('claude_code_application_callback_failed');
  /** Every control request the session sends Claude Code stays owed through its native settlement. */
  const sender = createClaudeCodeSender({
    control: () => core.connection?.control,
    exited: observedExit,
    report: settledLate,
    ...(input.owe ? { owe: input.owe } : {}),
  });
  /** A sent call as a promise: Claude's answer resolves it, Claude's refusal rejects with Claude's error, and no answer rejects plainly. */
  const answered = <T>(settled: Promise<ClaudeCodeSettled<T>> | undefined): Promise<T> => (settled === undefined
    ? Promise.reject(new Error('Claude Code has no query to send to.'))
    : settled.then((outcome) => (outcome.kind === 'answered' ? outcome.value
      : Promise.reject(outcome.kind === 'refused' ? outcome.error : new Error('Claude Code ended without answering.')))));
  // `cycle.released`: set once close hands Claude Code's query back, after the mode controller's own close: no mode write reaches Claude after it.
  Object.assign(core, {
    modes: createClaudeCodeModes({
      write: (mode, kind, owners = [claudeCodeBackgroundWrite], claimReport) => answered(sender.send(
        kind === 'restore' ? [...cleanupOwners, ...owners] : owners,
        kind === 'select' ? 'mode' : `mode_${kind}`, (control) => control.setPermissionMode(mode as never), undefined,
        kind === 'restore' ? (operation, outcome) => {
          if (!core.modes.closed && claimReport?.()) closeOutcome.carry(() => settledLate(operation, outcome), outcome === 'answered' ? 0 : 2);
        } : undefined)),
      // Once the session's own close runs, its restore is written even after the instance's abort: disposal restores before it stops.
      writable: () => !input.control && core.connection !== undefined && (core.status === 'open' || core.status === 'closing') && !cycle.released
        && (!input.instance?.aborted || core.status === 'closing'),
      closing: () => core.status !== 'open',
      graceMs: () => Math.min(graceMs, remaining()),
      changed: (mode) => setClaudeCodePermissionMode(core.state, mode),
      readable: (mode) => claudeCodeReadsMode(mode, input.permissionModes),
      restorable: (mode) => claudeCodeSetsMode(mode, input.permissionModes),
      unreadable: () => core.report('claude_code_permission_mode_unrecognized'),
      exited: observedExit,
      // Close reported the restore not restored; Claude's answer during its shutdown settles the receipt afterwards.
      settledAfterClose: (answer) => closeOutcome.carry(() => core.report(answer === 'accepted' ? 'claude_code_mode_restored_after_close'
        : answer === 'refused' ? 'claude_code_mode_restore_refused_after_close' : 'claude_code_mode_restore_ended_unconfirmed',
      { operation: 'mode_restore', outcome: answer }), answer === 'accepted' ? 0 : 2),
    }),
    bridge: createClaudeCodeRequestBridge({ nonce: randomBytes(6).toString('hex'), capabilities: () => core.state.capabilities,
      admit: primaryActivity => ingress.admitRequest?.(primaryActivity) ?? true,
      checkReply: input.control?.check,
      planGates: () => ({ bypassPermissions: input.bypassPermissionsAvailable, autoMode: core.state.modeBeforePlan === 'auto' }),
      closing: () => core.status !== 'open' || !!input.instance?.aborted, delivered: (mode) => {
        ingress.delivered(mode);
        core.modes.delivered(mode);
      },
      handoff(owner, send) {
        void sendClaudeCodeWrite('request_reply', ({ promise, resolve }) => {
          ownClaudeCodeReceipt([owner ?? claudeCodeBackgroundWrite], 'request_reply', promise, () => 'answered', settledLate);
          send();
          resolve(undefined);
        }, input.owe);
      } }),
    steering: createClaudeCodeSteering((uuid, owner) => (sender.offers('cancelAsyncMessage')
      ? sender.stop([owner, ...cleanupOwners], 'withdraw', uuid, (control) => control.cancelAsyncMessage!(uuid)) : undefined)),
    routerContext: {
      get state() { return core.state; }, graph, cwd: input.cwd, backgroundCommands: new Map(), planTasks: new Map(),
      onToolStarted: () => core.bridge.subjectsChanged(),
      compacted: core.compacted,
      compactSummaries,
      report: (reasonCode: string) => core.report(reasonCode),
    },
  });
  const endTurn = (turn: ClaudeCodeTurnState, exit: ClaudeCodeTurnExit) => endClaudeCodeTurn(core, turn, exit);
  const ingress = createClaudeCodeIngress(core, endTurn);
  let ordinal = 0;
  /** The turn between its start and its prompt's dispatch, and what ends its wait for the configuration read. */
  let entering: Readonly<{ turn: ClaudeCodeTurnState; cancel: () => void }> | undefined;
  // Count results at intake to stop interrupt retries even while publication is paused.
  // A controlled session has one prompt. Its result (including a batch that consumed
  // that prompt) also ends authority for affirmative replies before teardown.
  let resultsRead = 0;
  let readerEnded = false;
  /** Native setting writes in flight (model, effort): close joins them within its deadline. */
  const operations = new Set<Promise<unknown>>();

  function turnPort(turn: ClaudeCodeTurnState) {
    function subjectItem(toolUseId: string | undefined, agentId: string | undefined) {
      const own = toolUseId ? turn.tools.get(toolUseId) : undefined;
      if (own && turn.outputs.isOpen(own.itemId)) return own;
      const parent = agentId ? graph.agentToolUse(agentId) : undefined;
      const agentItem = parent ? turn.tools.get(parent) : undefined;
      return agentItem && turn.outputs.isOpen(agentItem.itemId) ? agentItem : undefined;
    }
    return {
      ordinal: turn.ordinal, outputs: turn.outputs,
      toolKnown: (toolUseId: string) => turn.tools.get(toolUseId)?.whole === true,
      toolArriving: (toolUseId: string) => inbox.holdsToolUse(toolUseId),
      caughtUp: () => inbox.caughtUp(),
      subjectItemId(toolUseId: string | undefined, agentId: string | undefined) {
        return subjectItem(toolUseId, agentId)?.itemId;
      },
      subjectDisplayAltered(toolUseId: string | undefined, agentId: string | undefined) {
        return subjectItem(toolUseId, agentId)?.displayAltered ?? [];
      },
    };
  }

  /** Before the next pull: wait while the running turn's queue, or between turns the idle buffer, is full. */
  async function capacity(): Promise<void> {
    for (;;) {
      if (core.status !== 'open') break;
      const turn = core.active && !core.active.ended ? core.active : undefined;
      if (turn ? turn.outputs.queued < core.limits.outputCapacity : core.held.length < core.limits.idleCapacity) break;
      core.flow.pause();
      await core.flow.next();
    }
    core.flow.resume();
  }

  async function processEnded(error: unknown): Promise<void> {
    if (core.status !== 'open') return;
    core.status = 'failed';
    stop ??= error instanceof ClaudeCodeProviderError ? error : new ClaudeCodeProviderError('claude_code_process_exited', 'Claude Code exited.');
    core.flow.changed();
    // The provider's own failures (a live bound, the ingress ceiling) keep their reason; anything else is Claude Code ending.
    const own = error instanceof ClaudeCodeProviderError;
    input.reporter.fail(own ? error.reasonCode : 'claude_code_process_exited', error);
    core.bridge.close();
    core.steering.abandon('failed');
    if (core.active) await endTurn(core.active, { kind: 'failed', error: own ? claudeCodeError(error.reasonCode, error.message, 'provider')
      : claudeCodeError('claude_code_process_exited', 'Claude Code exited before the turn finished.', 'provider', { kind: 'retry' }) });
  }

  /** Every frame Claude Code wrote by now, read and routed in order (the SDK's decoded queue included). */
  async function drained(): Promise<void> {
    await inbox.caughtUp();
    await inbox.routedThrough();
  }

  /** The session's stop, as it happened: its close, Claude Code's end (with the provider's own reason, if it had one) or the instance's dispose. */
  let stop: ClaudeCodeProviderError | undefined;
  /** What a call refused because the session stopped raises: the session's stop itself, wherever it is raised. */
  const unavailable = (): ClaudeCodeProviderError => {
    // The one resolver of the stop reason: the instance's disposal first, then the session's own stop.
    const reason: unknown = input.instance?.aborted ? input.instance.reason : undefined;
    if (reason instanceof ClaudeCodeProviderError) return reason;
    if (stop) return stop;
    return new ClaudeCodeProviderError('claude_code_session_unavailable', 'The Claude Code session is not open.');
  };
  /** Whether the session stopped (its close began, Claude Code ended, or the instance was disposed): calls are refused with its stop. */
  const stopped = () => core.status !== 'open' || !!input.instance?.aborted;

  /** Whether a user frame may reach Claude's stdin now: never once teardown began, the instance was disposed or the caller aborted. */
  function writable(signal?: AbortSignal): boolean {
    return core.status === 'open' && core.connection !== undefined && !input.instance?.aborted && !signal?.aborted;
  }

  /** The one place a user frame is written to Claude's stdin, checked immediately before the write. */
  function write(owner: ClaudeCodeWriteOwner, operation: string, message: ClaudeCodeUserMessage, signal?: AbortSignal,
    turn?: ClaudeCodeTurnInput) {
    if (!writable(signal)) throw unavailable();
    const uuid = message.uuid!;
    const { control } = input;
    if (control && !turn) throw unavailable();
    try {
      const sent = sender.input([owner], operation, () => core.connection!.input.push(control
        ? reserveClaudeCodePrompt(control, core, operation, turn!, message, () => writable(signal) && !readerEnded && resultsRead === 0)
        : message), (frame) => ingress.consumed(frame, uuid),
        operation === 'steer' ? uuid : undefined, operation === 'prompt');
      control?.observer.bind({ requestId: uuid });
      return sent;
    } catch (error) {
      if (control?.observer.receipt().send === 'dispatched') control.observer.uncertain();
      throw error;
    }
  }

  /** Whether `turn` holds plan mode as Claude reported it, within the grace and before `waiting` aborts. */
  async function confirmPlan(turn: ClaudeCodeTurnState, waiting: AbortSignal): Promise<boolean> {
    if (core.modes.holds(turn)) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<false>((resolve) => { timer = setTimeout(resolve, graceMs, false); });
    const confirmed = waitForClaudeCodeCaller(core.modes.confirmed(turn), waiting, () => false).then((settled) => settled && core.modes.holds(turn));
    try { return await Promise.race([confirmed, bound]); } finally { clearTimeout(timer); }
  }

  /** A plan turn that never started still ends its mode (modes.ts); no turn is left to warn in, so a diagnostic does. */
  function releaseUnstarted(turn: ClaudeCodeTurnState): void {
    void core.modes.release(turn, turn.writeOwner).then((restored) => {
      const code = claudeCodeModeRestoreCode(restored);
      if (code) core.report(code);
    });
  }

  async function enter(turn: ClaudeCodeTurnState, turnInput: ClaudeCodeTurnInput): Promise<void> {
    const { signal } = turnInput;
    const connection = core.connection;
    if (!writable() || !connection) throw unavailable();
    // One reservation, taken before the first await, covers a turn entering and a turn running: a second entry never overlaps it.
    if (core.active || entering) throw new ClaudeCodeProviderError('claude_code_turn_already_active', 'A Claude Code turn is already running.');
    signal?.throwIfAborted();
    const canceled = new AbortController();
    entering = { turn, cancel: () => canceled.abort() };
    // Every wait before the prompt ends at the caller's abort, an interrupt, close or the instance's dispose.
    const waiting = AbortSignal.any([canceled.signal, ...(signal ? [signal] : []), ...(input.instance ? [input.instance] : [])]);
    try {
      // The read starts with the turn; the prompt waits for it at most its budget, and never past a cancellation.
      const read = input.beforePrompt?.(waiting);
      // Prompt construction can lose the cancellation race before we join the concurrent settings read.
      // Observe rejection immediately and still await the original result on the live path.
      void read?.catch(() => undefined);
      const extra = input.control ? { ...CLAUDE_CODE_MEMBER_INPUT, session_id: input.control.nativeSessionId }
        : turnInput.composed ? {} : CLAUDE_CODE_MEMBER_INPUT;
      const message = await waitForClaudeCodeCaller(claudeCodeUserMessage(turnInput.parts, waiting, extra), waiting);
      signal?.throwIfAborted();
      (turn as { promptUuid: string }).promptUuid = message.uuid!;
      if (!writable()) throw unavailable();
      // Canceled before Claude answered plan mode: the turn is released, and the controller ends the mode once Claude answers.
      if (!input.control && turnInput.interactionMode === 'plan' && !turn.interrupted) {
        const planned = core.modes.plan(turn, () => !waiting.aborted && !turn.interrupted, turn.writeOwner);
        const answer = await waitForClaudeCodeCaller(planned, waiting, () => undefined);
        if (answer === 'refused') throw new ClaudeCodeProviderError('claude_code_plan_mode_not_applied', 'Claude Code did not enter plan mode.');
        if (answer === 'unfound') {
          throw new ClaudeCodeProviderError('claude_code_plan_mode_not_applied',
            'Claude Code did not report its permission mode, so plan mode would have no mode to return to; it was not entered.');
        }
        if (answer === 'unrestorable') {
          throw new ClaudeCodeProviderError('claude_code_plan_mode_not_applied',
            'Claude Code\'s permission mode is not one its own choices set back, so plan mode was not entered.');
        }
        if (answer === 'unconfirmed' || answer === 'unapplied') {
          throw new ClaudeCodeProviderError('claude_code_plan_mode_not_applied',
            'Claude Code did not show plan mode applied, so the plan turn\'s prompt was not sent.');
        }
        // Claude's report of plan mode, not the setter's answer, lets the prompt go out; it follows the answer in Claude's stream.
        if (answer === 'accepted' && !waiting.aborted && !await confirmPlan(turn, waiting) && !waiting.aborted) {
          throw new ClaudeCodeProviderError('claude_code_plan_mode_not_applied',
            'Claude Code did not report plan mode in time, so the plan turn\'s prompt was not sent.');
        }
      }
      const learned = await waitForClaudeCodeCaller(Promise.resolve(read), waiting, () => undefined);
      if (signal?.aborted || !writable() || core.active) {
        signal?.throwIfAborted();
        throw unavailable();
      }
      core.active = turn;
      invokeClaudeCodeCallback(observerFailure, turnInput.onProviderExecutionStarted);
      turn.outputs.event({ type: 'turn.started', payload: {} });
      core.bridge.attach(turnPort(turn));
      // Include mode changes already queued by Claude when the host released the turn.
      if (input.control && !await waitForClaudeCodeCaller(withinClose(inbox.caughtUp().then(() => true)), waiting)) {
        throw unavailable();
      }
      // Interrupted before its prompt was written: nothing reached Claude, and the turn ends canceled.
      if (turn.interrupted || signal?.aborted) return await endTurn(turn, { kind: 'closed' });
      // The turn's own warnings come before any output held from between turns.
      if (learned === 'unfinished') {
        turn.unsettled = true;
        turn.outputs.event(CLAUDE_CODE_CREDENTIALS_UNSETTLED);
      }
      for (const reason of input.incomplete?.() ?? []) {
        if (protectionWarned.has(reason) || !CLAUDE_CODE_PROTECTION_WARNINGS[reason]) continue;
        protectionWarned.add(reason);
        turn.outputs.event(CLAUDE_CODE_PROTECTION_WARNINGS[reason]!);
      }
      turn.keysStarted = input.keysStarted?.() ?? 0;
      if (input.keysPending?.()) {
        turn.keysWarned = true;
        turn.outputs.event(CLAUDE_CODE_KEYS_PENDING);
      }
      // In the step that writes the prompt: a plan turn's prompt goes out only while it still holds plan mode as Claude showed it
      // (a later selection, or Claude's own change, may have ended it while the prompt waited).
      if (!input.control && turnInput.interactionMode === 'plan' && !core.modes.holds(turn)) {
        return await endTurn(turn, { kind: 'failed', error: claudeCodeError('claude_code_plan_mode_not_applied',
          'Plan mode was no longer in effect when the plan turn\'s prompt was due, so it was not sent.', 'provider') });
      }
      ingress.release(turn);
      write(turn.writeOwner, turnInput.composed ? 'compact' : 'prompt', message, signal, turnInput);
      turn.dispatched = true;
      turnInput.onDispatched?.();
      core.flow.changed();
    } finally {
      if (entering?.turn === turn) entering = undefined;
    }
  }

  /** Claude Code's interrupt; `cancelQueued` is advertised by the capability, not by the SDK's types, and called with the query as receiver. */
  const sendInterrupt = (owner: ClaudeCodeWriteOwner, closeOwned: boolean) => sender.send([owner, ...(closeOwned ? cleanupOwners : [])], 'interrupt',
    (control) => (core.state.capabilities.has('interrupt_cancel_queued_v1') ? control.interrupt({ cancelQueued: true }) : control.interrupt()),
    undefined, closeOutcome.report(owner, settledLate));

  /**
   * An interrupt Claude Code failed to take stays owed (checklist 7): sent again, ever less often, until Claude reports a turn ended, its
   * output ends (its process is gone), or it takes one. It outlives close's deadline, owned and observed, and never holds the process open.
   */
  async function owe(resultsBefore: number, owner: ClaudeCodeWriteOwner, closeOwned: boolean): Promise<void> {
    for (let waitMs = CLAUDE_CODE_INTERRUPT_RETRY_MS; ; waitMs = Math.min(waitMs * 2, CLAUDE_CODE_INTERRUPT_RETRY_MAX_MS)) {
      await new Promise<void>((resolve) => { setTimeout(resolve, waitMs).unref?.(); });
      if (resultsRead > resultsBefore || readerEnded) return;
      // Claude's refusal is sent again; its answer, or Claude Code's end, ends what is owed.
      if (((await sendInterrupt(owner, closeOwned))?.kind ?? 'unanswered') !== 'refused') return;
    }
  }

  function dispatchInterrupt(turn: ClaudeCodeTurnState, owner: ClaudeCodeWriteOwner, closeOwned: boolean) {
    const resultsBefore = resultsRead;
    if (closeOwned) closeOutcome.take(owner);
    const sent = sendInterrupt(owner, closeOwned);
    if (!sent) return undefined;
    turn.interrupted = true;
    const ended = turn.settled.then((end): InterruptOutcome => end === 'result' ? 'completed' : 'accepted');
    const replied = sent.then(async (outcome): Promise<InterruptOutcome> => {
      if (outcome.kind === 'answered' || turn.ended) return ended;
      // Claude Code ended unanswered: nothing is left to interrupt.
      if (outcome.kind === 'unanswered') return 'accepted';
      await owe(resultsBefore, owner, closeOwned);
      // Claude's output ended: nothing is left to interrupt. Otherwise Claude took a later one, and the turn ends as Claude reports it.
      return readerEnded ? 'accepted' : ended;
    });
    return { owner, completion: Promise.race([ended, replied]) };
  }

  const interruptions = createClaudeCodeInFlight<ClaudeCodeTurnState, NonNullable<ReturnType<typeof dispatchInterrupt>>>();

  /** Close takes an interrupt in flight as its own, unless every application caller of it already left on its own (its one report). */
  const closeJoins = (owner: ClaudeCodeWriteOwner) => {
    if (owner.active > 0 || !owner.abandoned) { owner.handOver(cleanupOwners); closeOutcome.take(owner); }
  };
  /** As close or the instance's disposal begins, before any wait either ends: the turn's interrupt in flight. */
  const stopJoins = () => { for (const turn of [core.active, entering?.turn]) if (turn && interruptions.get(turn)) closeJoins(interruptions.get(turn)!.owner); };
  input.instance?.addEventListener('abort', stopJoins, { once: true });

  function interrupt(turnId: AgentTurnId, caller: 'application' | 'departure' | 'close', signal?: AbortSignal): Promise<InterruptOutcome> {
    const turn = [core.active, entering?.turn].find((candidate) => candidate?.turnId === turnId);
    if (!turn || !core.connection) return Promise.resolve('failed');
    const existing = interruptions.get(turn);
    if (!existing) signal?.throwIfAborted();
    if (!turn.dispatched) {
      // Its prompt was never written: it is canceled before anything reaches Claude, within the grace whatever Claude withholds.
      turn.interrupted = true;
      entering?.cancel();
      return Promise.resolve('completed');
    }
    const owner = existing?.owner ?? createClaudeCodeWriteOwner();
    const leave = caller === 'application' ? owner.enter() : undefined;
    if (existing && caller === 'close') closeJoins(owner);
    const request = existing ?? dispatchInterrupt(turn, owner, caller === 'close');
    if (!request) {
      leave?.(false);
      return Promise.resolve('failed');
    }
    if (!existing) interruptions.start(turn, request, request.completion);
    const pending = Symbol('interrupt_pending');
    const wait = withinClose(core.flow.race<InterruptOutcome | typeof pending>(request.completion, () => pending), remainingForTurn);
    const waited = caller === 'application' ? waitForClaudeCodeCaller(wait, signal, (): typeof pending => pending, leave,
      (outcome) => (outcome === undefined || outcome === pending) && core.status === 'open') : wait;
    return waited.then((outcome) => outcome === pending || outcome === undefined ? 'accepted' : outcome);
  }

  async function closeSteps(opening: boolean): Promise<void> {
    const turn = core.active;
    if (turn && !turn.ended) {
      // Every caller bounds its own wait. A join during close keeps the same teardown reserve as a fresh interrupt.
      await interrupt(turn.turnId, 'close');
      await withinClose(drained(), remainingForTurn);
      // Its teardown counts inside the deadline as well.
      if (!turn.ended) await withinClose(endTurn(turn, { kind: 'closed' }));
    }
    core.bridge.close();
    core.steering.abandon('closed');
    // A plan turn still entering, or one whose restore is still deciding, writes the intent back before the query is handed back.
    const restores = await core.modes.close(!opening);
    const warnings = new Set(restores.map(claudeCodeModeRestoreCode));
    for (const code of warnings) if (code) core.report(code);
    // A restore whose receipt is still open is owed work until Claude answers it or Claude Code's exit settles it.
    void input.owe?.('receipt', core.modes.receipts());
    await withinClose(Promise.all([...operations]));
    await withinClose(cycle.handBack());
  }

  /**
   * One deadline for all of close: the interrupt, the frames before it, the restore and the answers owed; it returns by then. Its hand-back
   * lets Claude Code's own shutdown go on past the deadline with its normal grace, still owned and reaped, so it can stop the tool
   * processes it started.
   */
  const cycle = createClaudeCodeCloseCycle({
    run, within: withinClose, deadlineMs: () => graceMs, owed: () => sender.owed() || (core.connection?.owed() ?? false),
    ...(input.admit ? { admit: input.admit } : {}),
    deadline: (fresh) => { core.closeBy = fresh ? performance.now() + graceMs : core.closeBy ?? performance.now() + graceMs; },
    began: () => {
      stop ??= new ClaudeCodeProviderError('claude_code_session_closed', 'The Claude Code session was closed.');
      if (core.status === 'open') core.status = 'closing';
      closeOutcome.begin(cycle.exited);
      input.instance?.removeEventListener('abort', stopJoins);
      stopJoins();
      entering?.cancel();
      signalClosing();
      core.flow.changed();
      sender.retry(cleanupOwners, (operation, outcome) => closeOutcome.carry(() => settledLate(operation, outcome), outcome === 'answered' ? 0 : 1));
    },
    steps: closeSteps,
    end: async () => {
      const ended = await (core.connection?.close(core.closeBy) ?? true);
      if (ended) await sender.drained();
      return ended;
    },
    unconfirmed: () => core.report('claude_code_process_group_termination_unconfirmed'),
    incomplete: () => core.report('claude_code_close_incomplete'),
    finished: () => {
      void input.reporter.finish();
      core.status = 'closed';
    },
  });

  return Object.freeze({
    prompts: createClaudeCodePromptCallbacks({ bridge: core.bridge, control: input.control, run, sessionId: () => core.state.sessionId }),
    controlled: !!input.control,
    get state() { return core.state; },
    get connection() { return core.connection; },
    get status() { return core.status; },
    /** The session's stop, raised by every call refused because the session stopped. */
    stopped: unavailable,
    /** The member selects a permission mode: theirs once Claude accepts it, ending a plan turn's override (modes.ts). */
    selectMode(mode: string, signal?: AbortSignal, opening = false) {
      signal?.throwIfAborted();
      const owner = createClaudeCodeWriteOwner();
      const leave = owner.enter();
      const forget = opening && input.disposalWrites ? joinClaudeCodeDisposal(owner, input.instance, input.disposalWrites) : undefined;
      const applied = core.modes.select(mode, owner);
      if (forget) applied.then(forget, forget);
      return waitForClaudeCodeCaller(applied, signal, () => 'unconfirmed' as const, leave);
    },
    /** A sent setting stays owned to its matched reply or observed exit. Its public result can be unconfirmed. */
    owned(operation: 'model' | 'effort', call: (control: ClaudeCodeControl) => Promise<void>, signal?: AbortSignal)
      : Promise<Readonly<{ value: void }> | 'closed' | 'unanswered'> {
      signal?.throwIfAborted();
      if (input.control || !core.connection || core.status !== 'open' || input.instance?.aborted) return Promise.resolve('closed');
      const owner = createClaudeCodeWriteOwner();
      const leave = owner.enter();
      const noAnswer = Promise.withResolvers<'unanswered'>();
      const settled = sender.send([owner], operation, call, () => {
        noAnswer.resolve('unanswered');
        operations.delete(tracked);
      });
      if (!settled) {
        leave(false);
        return Promise.resolve('closed');
      }
      const tracked: Promise<unknown> = settled.finally(() => operations.delete(tracked));
      operations.add(tracked);
      const wait = Promise.race([settled, noAnswer.promise]);
      return waitForClaudeCodeCaller(wait, signal, () => 'unanswered' as const, leave).then((outcome) => {
        if (outcome === 'unanswered' || outcome.kind === 'unanswered') return 'unanswered';
        if (outcome.kind === 'refused') throw outcome.error;
        return { value: outcome.value };
      });
    },
    /** Resolves when the session begins to close. */
    closeStarted: core.closing,
    /** Settles once close has handed Claude Code back and its end is observed (or could not be confirmed), never on an application's callback. */
    /** Claude Code's processes all exited, as the operating system reports it: what a resume of this conversation waits for. */
    exited: () => core.connection?.exited() ?? Promise.resolve(),
    now: input.now,
    graph,
    anchorFor: (turnId: string) => core.anchors.get(turnId),
    /** `settled`, or `unsettled()` once reading is paused: a control confirmed by native frames never waits on the reader. */
    whileReading: <Result>(settled: Promise<Result>, unsettled: () => Result): Promise<Result> => core.flow.race(settled, unsettled),
    /** Whether Claude's own compact_boundary for this turn arrived after its prompt was dispatched (read once). */
    /** The summary Claude wrote for this turn's own compaction, if any (read once). */
    takeCompactionSummary(turnId: string): string | undefined {
      const summary = compactSummaries.get(turnId);
      compactSummaries.delete(turnId);
      return summary;
    },
    takeCompaction(turnId: string): boolean {
      const found = core.compacted.has(turnId);
      core.compacted.delete(turnId);
      return found;
    },
    attach(opened: ClaudeCodeNativeConnection): void {
      core.connection = opened;
      core.state = createClaudeCodeSessionState(input.nativeSessionId, opened.initialization, input.fresh);
      core.modes.start(opened.initialization.permissionMode);
      core.usage = createClaudeCodeUsage(input.usageOrigin(opened.initialization.claudeCodeVersion));
      void (async () => {
        try {
          for await (const message of opened.query) {
            const frame = nativeRecord(message);
            // Claude's word on its mode is taken as it is read: a turn's end waiting on a restore never holds up the report settling it.
            if (!run(() => {
              const route = ingress.evidence(frame);
              if (route === 'discard') return false;
              if (route === 'query') return true;
              if (frame.type === 'result') resultsRead += 1;
              sender.observe(frame);
              return route !== 'delivery';
            })) continue;
            inbox.push(frame);
          }
          inbox.end();
        } catch (error) {
          inbox.end(error);
        } finally {
          readerEnded = true;
          endOutput();
        }
      })();
      void (async () => {
        try {
          for (let message = await inbox.take(); message; message = await inbox.take()) {
            await run(() => ingress.route(message));
            inbox.routedOne();
            core.bridge.subjectsChanged();
            await capacity();
          }
          await run(() => processEnded(inbox.ended?.error));
        } catch (error) {
          inbox.stop();
          await run(() => processEnded(error));
        }
      })();
    },
    startTurn(turnInput: ClaudeCodeTurnInput, operationOwner?: ClaudeCodeWriteOwner): AgentProviderTurnExecution {
      if (input.control) {
        if (ordinal || operationOwner) throw unavailable();
        turnInput = captureClaudeCodeTurn(input.control, turnInput);
      }
      const { promise: settled, resolve: settle } = Promise.withResolvers<ClaudeCodeTurnExit['kind']>();
      ordinal += 1;
      const outputs = new ClaudeCodeTurnOutputs(input.sessionId, turnInput.turnId, input.now, () => core.flow.changed());
      const turn: ClaudeCodeTurnState = {
        writeOwner: operationOwner ?? createClaudeCodeWriteOwner(),
        turnId: turnInput.turnId, ordinal, promptUuid: '', outputs, content: createClaudeCodeContentMapper(outputs),
        tools: new Map(), children: new Map(), structuredOutput: input.structuredOutput, outputSchema: input.outputSchema, dispatched: false, nativeStart: 'unmarked',
        interrupted: false, ended: false, settled, settle,
      };
      let entered: Promise<void> | undefined;
      const signal = turnInput.signal;
      const ended = { value: undefined, done: true } as const;
      let opened = false;
      return {
        turnId: turnInput.turnId,
        outputs: {
          [Symbol.asyncIterator]: () => {
            if (opened) throw new ClaudeCodeProviderError('claude_code_turn_reader_reused', 'The Claude Code turn already has an output reader.');
            opened = true;
            const readerStopped = new AbortController();
            let leave: ((departed: ClaudeCodeDeparture) => void) | undefined;
            let finished = false;
            const finish = (departed: ClaudeCodeDeparture) => {
              if (finished) return;
              finished = true;
              signal?.removeEventListener('abort', abort);
              leave?.(departed);
              if (departed) readerStopped.abort(signal?.reason);
              if (departed && entered && !turn.ended) void run(() => interrupt(turn.turnId, 'departure'));
            };
            const abort = () => finish(departure(turn.writeOwner, signal));
            return {
              next: async () => {
                signal?.throwIfAborted();
                if (finished) return ended;
                if (!entered) {
                  if (!operationOwner) leave = turn.writeOwner.enter();
                  signal?.addEventListener('abort', abort, { once: true });
                  entered = run(() => enter(turn, turnInput)).catch(async (error: unknown) => {
                    if (core.active === turn && !turn.ended) {
                      await endTurn(turn, signal?.aborted || turn.interrupted ? { kind: 'closed' } : { kind: 'failed', error: error instanceof ClaudeCodeProviderError
                        ? claudeCodeError(error.reasonCode, error.message, 'provider') : claudeCodeError('claude_code_turn_not_started', 'The turn did not start.', 'provider') });
                      return;
                    }
                    releaseUnstarted(turn);
                    outputs.fail(error);
                    turn.settle('failed');
                  });
                }
                try {
                  const next = await waitForClaudeCodeCaller(entered.then(() => finished ? ended : outputs.next()), readerStopped.signal, () => {
                    signal?.throwIfAborted();
                    return ended;
                  });
                  if (finished) return ended;
                  if (next.done || (next.value.kind === 'event' && next.value.event.type === 'turn.completed')) finish(false);
                  // The turn's start is the reader's result for what its entry settled (a plan turn's setter).
                  else if (leave && next.value.kind === 'event' && next.value.event.type === 'turn.started') turn.writeOwner.received();
                  return next;
                } catch (error) {
                  finish(signal?.aborted ? departure(turn.writeOwner, signal) : false);
                  throw error;
                }
              },
              return: async () => { finish(true); return ended; },
              throw: async (error: unknown) => { finish(true); throw error; },
            };
          },
        },
        async resolveRequest(resolution) {
          resolution.signal?.throwIfAborted();
          invokeClaudeCodeCallback(observerFailure, resolution.onProviderExecutionStarted);
          resolution.signal?.throwIfAborted();
          const owner = createClaudeCodeWriteOwner();
          const leave = owner.enter();
          try {
            const result = run(() => core.bridge.resolve(resolution.resolution, owner, resolution.signal));
            // The SDK callback receives the reply synchronously. Its receipt is already available at this boundary.
            return await waitForClaudeCodeCaller(Promise.resolve(result), resolution.signal, () => result, () => leave(false));
          } finally {
            leave(false);
          }
        },
      };
    },
    /** Interrupts the turn; the caller's abort ends only its own wait (`accepted`), and the interrupt goes on. */
    interrupt: (turnId: AgentTurnId, signal?: AbortSignal) => run(() => interrupt(turnId, 'application', signal)),
    /** How an operation's caller whose signal aborted leaves its owner: abandoned, or close's after the session's own close. */
    departure,
    /** A control request a port sends (sent.ts), and whether Claude Code offers an optional one. */
    stop: sender.stop,
    observe: <Args extends unknown[]>(callback: ((...args: Args) => unknown) | undefined, ...args: Args) =>
      invokeClaudeCodeCallback(observerFailure, callback, ...args),
    offers: sender.offers,
    async steer(turnId: AgentTurnId, parts: Parameters<typeof claudeCodeUserMessage>[0], signal?: AbortSignal): Promise<AgentTurnSteeringResult> {
      signal?.throwIfAborted();
      if (input.control) return { status: 'rejected', error: claudeCodeError('claude_code_steering_unavailable',
        'This Claude Code session permits only its original prompt.', 'invalid_request') };
      const turn = core.active;
      const connection = core.connection;
      if (stopped()) {
        const stop = unavailable();
        return { status: 'rejected', error: claudeCodeError(stop.reasonCode, stop.message, 'provider') };
      }
      if (!turn || turn.turnId !== turnId || turn.ended || !connection) {
        return { status: 'rejected', error: claudeCodeError('claude_code_turn_not_running', 'No Claude Code turn is running.', 'invalid_request') };
      }
      // Its confirmation would sit behind output the application has not read: nothing is sent, so nothing is left to settle.
      if (core.flow.paused) {
        return { status: 'rejected', error: claudeCodeError('claude_code_steering_unread',
          'Claude Code cannot confirm input while the application has not read the turn\'s output; nothing was sent.', 'invalid_request') };
      }
      const message = await waitForClaudeCodeCaller(claudeCodeUserMessage(parts, signal, CLAUDE_CODE_MEMBER_INPUT), signal);
      // Aborted, or the turn or session ended, while its message was built: nothing is written.
      signal?.throwIfAborted();
      if (turn.ended || !writable(signal)) {
        return { status: 'rejected', error: claudeCodeError('claude_code_turn_not_running', 'No Claude Code turn is running.', 'invalid_request') };
      }
      const owner = createClaudeCodeWriteOwner();
      const leave = owner.enter();
      const tracked = core.steering.track(message.uuid!, turn.ordinal, owner);
      try { write(owner, 'steer', message, signal); } catch (error) { leave(false); throw error; }
      const confirmed = core.flow.race(tracked, () => ({ status: 'delivery_uncertain' as const, error: claudeCodeError('claude_code_steering_unread',
        'Claude Code\'s confirmation is behind output the application has not read yet.', 'provider', { kind: 'unknown' }) }));
      // The caller's abort ends its own wait at once; the input it sent stays owned, its receipt tracked until Claude confirms it or ends.
      return waitForClaudeCodeCaller(confirmed, signal, () => ({ status: 'delivery_uncertain' as const,
        error: claudeCodeError('claude_code_steering_unconfirmed', 'The caller stopped waiting before Claude Code confirmed the input; Claude Code may still use it.',
          'provider', { kind: 'unknown' }) }), leave);
    },
    /**
     * `opening`: the opening ends before handing the session out, so no write's answer has anyone waiting for it. A call while close runs
     * joins it; one after a close whose hand-back could not confirm Claude Code ended hands it back again, within a deadline of its own.
     * Resolves with whether cleanup completed or work is still owed (`ClaudeCodeCleanup`), as it stands when the call returns.
     */
    close: (opening = false, signal?: AbortSignal): Promise<ClaudeCodeCleanup> => {
      const leave = opening || signal?.aborted ? undefined : cleanupWrites.enter();
      closeHandOver.arrived();
      return cycle.close(opening, { signal, leave });
    },
    /** Close's attempt to its end, however long it runs: what the instance's dispose joins, under its own deadline. */
    cleanup: (): Promise<ClaudeCodeCleanup> => cycle.cleanup(),
  });
}
