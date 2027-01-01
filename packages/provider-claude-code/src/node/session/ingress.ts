// ------------------------------------------------------------------------------------------------
//                ingress.ts - Every Claude Code frame, consumed when it arrives (checklist 3 to 5)
// ------------------------------------------------------------------------------------------------
// Session state, request eligibility, steering evidence and the collaboration graph change at ingress,
// whatever the application is reading and whether or not a turn runs. Outputs go to the running turn;
// between turns (background subagents, Claude's own task-notification turns) they are held, and
// published in order at the start of the next turn; the router pauses while the buffer is full
// (flow.ts), so nothing is dropped. A result settles the running turn when it names the turn's prompt;
// one naming no prompt (older producers, the SDK documents) is that turn's result once Claude has begun
// the turn, because Claude emits exactly one result per turn, after that turn's messages, unless its
// `origin` is one of the kinds the SDK declares for a turn Claude started itself. An origin kind this
// build does not know follows the same ordering as one naming no origin. A reload Claude reports (an
// init, changed commands, an installed plugin) reads Claude Code's report of its configuration again;
// nothing waits for that read.

import { createClaudeCodeObservation, type ClaudeCodeControlFrameRoute } from '../controls/observation.js';
import { claudeCodeError } from '../errors.js';
import { CLAUDE_CODE_CREDENTIALS_UNSETTLED } from '../learning.js';
import { claudeCodeMessageHandling, createClaudeCodeUnknownMessagePolicy } from '../messages/catalog.js';
import { claudeCodeNotices } from '../messages/notices.js';
import { claudeCodeUserMessageIds, nativeArray, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import { publishClaudeCodeUsage } from '../usage.js';
import type { ClaudeCodeHeldEntry, ClaudeCodeSessionCore } from './core.js';
import { claudeCodeIngressNodes, claudeCodeSubagentRefs, replayedClaudeCodeEnvelope, routeClaudeCodeFrame } from './router.js';
import { observeClaudeCodeInit, observeClaudeCodeLifecycle } from './state.js';
import { claudeCodeAssistantError, claudeCodeOutputRefused, type ClaudeCodeTurnExit, type ClaudeCodeTurnState } from './turn.js';

/** Turns Claude starts itself. Their results can still name queued prompts they consumed. */
const AUTONOMOUS_ORIGINS: ReadonlySet<string> = new Set([
  'task-notification', 'channel', 'peer', 'coordinator', 'observer', 'observer-activity', 'auto-continuation',
]);

const subagentFrame = (message: NativeRecord) =>
  message.agent_id !== undefined || (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined);
const autonomousFrame = (message: NativeRecord) => AUTONOMOUS_ORIGINS.has(nativeString(nativeRecord(message.origin).kind) ?? '');

/** Record only accepted primary frames in routing order. The intake reader can already
 * be ahead of an independent result, so its current start marker cannot attribute a delta. */
function observeOutputRefusal(turn: ClaudeCodeTurnState, message: NativeRecord) {
  if (turn.refusedOutput === 'prompt') return;
  if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback') {
    const target = message.refused_user_message_uuid;
    if (target === turn.promptUuid) turn.refusedOutput = 'prompt';
    else if (target === null || target === undefined) turn.refusedOutput = 'unassigned';
    return;
  }
  const event = nativeRecord(message.event);
  const stop = message.type === 'assistant' ? nativeRecord(message.message).stop_reason
    : message.type === 'stream_event' && event.type === 'message_delta' ? nativeRecord(event.delta).stop_reason : undefined;
  if (claudeCodeOutputRefused(stop)) {
    turn.refusedOutput = claudeCodeUserMessageIds(message).includes(turn.promptUuid) ? 'prompt' : 'unassigned';
  }
}

// At routing time, the preceding assistant calls have reached the turn's tool
// map. A tool result has its own UUID and usually carries no prompt stamp.
function ownsUserAnchor(turn: ClaudeCodeTurnState | undefined, message: NativeRecord): boolean {
  if (!turn) return false;
  let result = false;
  for (const value of nativeArray(nativeRecord(message.message).content)) {
    const block = nativeRecord(value);
    if (block.type !== 'tool_result' && block.tool_use_id === undefined) continue;
    if (typeof block.tool_use_id !== 'string' || !turn.tools.has(block.tool_use_id)) return false;
    result = true;
  }
  return result || message.uuid === turn.promptUuid || claudeCodeUserMessageIds(message).includes(turn.promptUuid);
}

export function createClaudeCodeIngress(core: ClaudeCodeSessionCore,
  endTurn: (turn: ClaudeCodeTurnState, exit: ClaudeCodeTurnExit) => Promise<void>) {
  const unknown = createClaudeCodeUnknownMessagePolicy(core.report);
  const controls = core.input.control && createClaudeCodeObservation(core.input.control, core);
  const primary = (frame: NativeRecord) => !controls || (!subagentFrame(frame) && !autonomousFrame(frame));
  // Preserve the intake decision across the inbox. Origin alone cannot identify a shared or foreign prompt.
  const frameRoutes = new WeakMap<NativeRecord, ClaudeCodeControlFrameRoute>();

  function deliver(entry: ClaudeCodeHeldEntry, turn: ClaudeCodeTurnState): void {
    if (entry.kind === 'node') {
      const taskId = core.graph.find(entry.node.collaborationId)?.taskId;
      turn.outputs.event({ type: 'collaboration.updated', payload: { node: entry.node },
        ...(taskId ? { providerRefs: claudeCodeSubagentRefs(taskId) } : {}) });
    } else if (claudeCodeMessageHandling(entry.message) === 'turn_result') {
      publishClaudeCodeUsage(turn.outputs, () => core.usage.observe(entry.message, undefined));
    } else {
      routeClaudeCodeFrame(core.routerContext, turn, entry.message);
    }
  }

  function publish(entry: ClaudeCodeHeldEntry): void {
    const turn = core.active;
    if (turn && !turn.ended) return deliver(entry, turn);
    core.held.push(entry);
  }

  /** Claude reloaded what it loads: read its report again; one that does not finish is also a warning in the running turn. */
  function reloaded(message: NativeRecord): void {
    const subtype = message.type === 'system' ? message.subtype : undefined;
    if (subtype === 'init' || subtype === 'commands_changed' || (subtype === 'plugin_install' && (message.status === 'installed' || message.status === 'completed'))) {
      void core.input.refreshCredentials?.().then((outcome) => core.run(() => {
        const turn = core.active;
        if (outcome !== 'unfinished' || !turn || turn.ended || turn.unsettled) return;
        turn.unsettled = true;
        turn.outputs.event(CLAUDE_CODE_CREDENTIALS_UNSETTLED);
      }));
    }
  }

  /** Claude began the running turn: an init after its prompt, its lifecycle `started`, or any frame naming its uuid. */
  function began(message: NativeRecord, handling: string | undefined): void {
    const turn = core.active;
    if (!turn || turn.ended || !turn.dispatched || turn.nativeStart === 'prompt' || !primary(message)) return;
    const ids = claudeCodeUserMessageIds(message);
    if (ids.includes(turn.promptUuid) || (handling === 'lifecycle' && message.state === 'started' && message.command_uuid === turn.promptUuid)) {
      turn.nativeStart = 'prompt';
    } else if (handling === 'session_init' && ids.length === 0 && !subagentFrame(message)) turn.nativeStart = 'initialization';
  }

  /** conversation_reset: Claude discarded the conversation and continues under a new id (D9 of MS011). */
  function reset(message: NativeRecord): void {
    core.usage.reset();
    const next = nativeString(message.new_conversation_id) ?? nativeString(message.new_session_id);
    if (!next || next === core.state.sessionId) return;
    core.state.sessionId = next;
    core.anchors.clear();
    core.lastChainUuid = undefined;
  }

  async function route(message: NativeRecord): Promise<void> {
    const resultRoute = frameRoutes.get(message);
    if (resultRoute?.kind === 'query') {
      if (resultRoute.clearUnassigned) {
        core.assistantError = undefined;
        core.lastChainUuid = undefined;
        if (core.active?.refusedOutput === 'unassigned') delete core.active.refusedOutput;
      }
      return publish({ kind: 'frame', message });
    }
    if (resultRoute?.kind === 'ambiguous') {
      const turn = core.active;
      if (!turn?.dispatched || turn.ended) return;
      // The result may be the first sign that the preceding assistant UUID
      // belongs to shared work. Do not publish a fork point for this Task.
      core.lastChainUuid = undefined;
      return endTurn(turn, {
        kind: 'failed', error: claudeCodeError('claude_code_ambiguous_result',
          'Claude Code returned a result that cannot be attributed solely to the approved prompt.'),
        ...(message.session_id === core.input.nativeSessionId && { queryResult: message }),
      });
    }
    if (replayedClaudeCodeEnvelope(core.routerContext, message)) return core.report('claude_code_frame_replayed');
    const handling = claudeCodeMessageHandling(message);
    if (handling === undefined) return unknown(message);
    if (!controls) began(message, handling);
    reloaded(message);
    if (handling === 'session_init') {
      observeClaudeCodeInit(core.state, message);
      return;
    }
    if (handling === 'lifecycle') {
      const uuid = observeClaudeCodeLifecycle(core.state, message);
      if (uuid) core.steering.lifecycle(uuid, nativeString(message.state) ?? '', core.active?.ordinal);
      return;
    }
    if (handling === 'reset') return reset(message);
    for (const node of claudeCodeIngressNodes(core.routerContext, message)) publish({ kind: 'node', node });
    // A message with no output of its own still reaches the turn when it carries a warning or degraded-state notice.
    if ((handling === 'environment' || handling === 'no_output') && claudeCodeNotices(message).length === 0) return;
    const main = !subagentFrame(message) && primary(message);
    if (main && core.input.control?.output && core.active?.dispatched) observeOutputRefusal(core.active, message);
    if (main && typeof message.uuid === 'string' && (message.type === 'assistant'
      || (message.type === 'user' && (!controls || ownsUserAnchor(core.active, message))))) core.lastChainUuid = message.uuid;
    if (message.type === 'assistant' && main) core.assistantError = claudeCodeAssistantError(message) ?? core.assistantError;
    if (handling === 'turn_result') {
      const turn = core.active;
      const ids = claudeCodeUserMessageIds(message);
      const autonomous = autonomousFrame(message);
      if (turn && !turn.ended && (ids.includes(turn.promptUuid) || (ids.length === 0 && !autonomous && turn.nativeStart !== 'unmarked'))) {
        return endTurn(turn, { kind: 'result', result: message });
      }
    }
    publish({ kind: 'frame', message });
  }

  return Object.freeze({
    route,
    admitRequest: controls?.admitRequest,
    /** Delivery can be confirmed even when the reply cannot establish the approved turn's outcome. */
    consumed(frame: NativeRecord, uuid: string) {
      const route = frameRoutes.get(frame);
      if (route?.kind === 'delivery') return route.requestId === uuid;
      // Normal routing prefers the plural IDs. An ambiguous result can echo
      // this prompt only in the singular field alongside a different batch.
      const ambiguous = route?.kind === 'ambiguous';
      if (ambiguous && frame.user_message_uuid === uuid) return true;
      return (primary(frame) || ambiguous) && (claudeCodeUserMessageIds(frame).includes(uuid)
        || (frame.type === 'command_lifecycle' && frame.command_uuid === uuid && (frame.state === 'started' || frame.state === 'cancelled')));
    },
    delivered(mode: string) { controls?.delivered(mode); },
    /**
     * Claude's own word on its permission mode (an init frame, a `status` report), taken as each frame is read, in Claude's order, and
     * apart from routing: a turn's end waiting on its restore is itself a frame being routed, and the report settling it comes after.
     */
    evidence(message: NativeRecord): 'discard' | 'delivery' | 'query' | 'route' {
      if (controls) {
        // Use the same start markers as ordinary routing, but in intake order.
        // A buffered init from before the write cannot start a controlled turn.
        const accepted = controls.accept(message, subagentFrame(message), autonomousFrame(message));
        if (!accepted) return 'discard';
        if (accepted === true) began(message, claudeCodeMessageHandling(message));
        else {
          frameRoutes.set(message, accepted);
          if (accepted.kind !== 'ambiguous') return accepted.kind;
        }
      }
      const mode = nativeString(message.permissionMode);
      if (!mode) return 'route';
      const handling = claudeCodeMessageHandling(message);
      if (handling === 'session_init') core.modes.snapshot(mode);
      else if (handling === 'status') core.modes.reported(mode);
      return 'route';
    },
    /** Outputs held between turns, published in order at the start of `turn`. */
    release(turn: ClaudeCodeTurnState): void {
      for (const entry of core.held.splice(0)) deliver(entry, turn);
    },
  });
}
