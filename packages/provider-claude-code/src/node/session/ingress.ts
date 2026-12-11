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

import { CLAUDE_CODE_CREDENTIALS_UNSETTLED } from '../learning.js';
import { claudeCodeMessageHandling, createClaudeCodeUnknownMessagePolicy } from '../messages/catalog.js';
import { claudeCodeNotices } from '../messages/notices.js';
import { claudeCodeUserMessageIds, nativeRecord, nativeString, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeHeldEntry, ClaudeCodeSessionCore } from './core.js';
import { claudeCodeIngressNodes, claudeCodeSubagentRefs, replayedClaudeCodeEnvelope, routeClaudeCodeFrame } from './router.js';
import { observeClaudeCodeInit, observeClaudeCodeLifecycle } from './state.js';
import { claudeCodeAssistantError, type ClaudeCodeTurnExit, type ClaudeCodeTurnState } from './turn.js';

/** SDKMessageOrigin kinds for turns Claude starts itself, never the application's prompt. */
const AUTONOMOUS_ORIGINS: ReadonlySet<string> = new Set([
  'task-notification', 'channel', 'peer', 'coordinator', 'observer', 'observer-activity', 'auto-continuation',
]);

const subagentFrame = (message: NativeRecord) =>
  message.agent_id !== undefined || (message.parent_tool_use_id !== null && message.parent_tool_use_id !== undefined);

export function createClaudeCodeIngress(core: ClaudeCodeSessionCore,
  endTurn: (turn: ClaudeCodeTurnState, exit: ClaudeCodeTurnExit) => Promise<void>) {
  const unknown = createClaudeCodeUnknownMessagePolicy(core.report);

  function deliver(entry: ClaudeCodeHeldEntry, turn: ClaudeCodeTurnState): void {
    if (entry.kind === 'node') {
      const taskId = core.graph.find(entry.node.collaborationId)?.taskId;
      turn.outputs.event({ type: 'collaboration.updated', payload: { node: entry.node },
        ...(taskId ? { providerRefs: claudeCodeSubagentRefs(taskId) } : {}) });
    } else if (claudeCodeMessageHandling(entry.message) === 'turn_result') {
      for (const observation of core.usage.observe(entry.message, undefined)) turn.outputs.event({ type: 'usage.observed', payload: observation });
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
  function began(message: NativeRecord, handling: string, lifecycle?: string): void {
    const turn = core.active;
    if (!turn || turn.ended || !turn.dispatched || turn.nativeStarted) return;
    const ids = claudeCodeUserMessageIds(message);
    turn.nativeStarted = ids.includes(turn.promptUuid) || lifecycle === turn.promptUuid
      || (handling === 'session_init' && ids.length === 0 && !subagentFrame(message));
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
    if (replayedClaudeCodeEnvelope(core.routerContext, message)) return core.report('claude_code_frame_replayed');
    const handling = claudeCodeMessageHandling(message);
    if (handling === undefined) return unknown(message);
    began(message, handling);
    reloaded(message);
    if (handling === 'session_init') {
      observeClaudeCodeInit(core.state, message);
      return;
    }
    if (handling === 'lifecycle') {
      const uuid = observeClaudeCodeLifecycle(core.state, message);
      if (nativeString(message.state) === 'started') began(message, handling, uuid);
      if (uuid) core.steering.lifecycle(uuid, nativeString(message.state) ?? '', core.active?.ordinal);
      return;
    }
    if (handling === 'reset') return reset(message);
    for (const node of claudeCodeIngressNodes(core.routerContext, message)) publish({ kind: 'node', node });
    // A message with no output of its own still reaches the turn when it carries a warning or degraded-state notice.
    if ((handling === 'environment' || handling === 'no_output') && claudeCodeNotices(message).length === 0) return;
    const main = !subagentFrame(message);
    if ((message.type === 'assistant' || message.type === 'user') && main && typeof message.uuid === 'string') core.lastChainUuid = message.uuid;
    if (message.type === 'assistant' && main) core.assistantError = claudeCodeAssistantError(message) ?? core.assistantError;
    if (handling === 'turn_result') {
      const turn = core.active;
      const ids = claudeCodeUserMessageIds(message);
      const origin = nativeString(nativeRecord(message.origin).kind);
      const autonomous = origin !== undefined && AUTONOMOUS_ORIGINS.has(origin);
      if (turn && !turn.ended && (ids.includes(turn.promptUuid) || (ids.length === 0 && !autonomous && turn.nativeStarted))) {
        return endTurn(turn, { kind: 'result', result: message });
      }
    }
    publish({ kind: 'frame', message });
  }

  return Object.freeze({
    route,
    /**
     * Claude's own word on its permission mode (an init frame, a `status` report), taken as each frame is read, in Claude's order, and
     * apart from routing: a turn's end waiting on its restore is itself a frame being routed, and the report settling it comes after.
     */
    evidence(message: NativeRecord): void {
      const mode = nativeString(message.permissionMode);
      if (!mode) return;
      const handling = claudeCodeMessageHandling(message);
      if (handling === 'session_init') core.modes.snapshot(mode);
      else if (handling === 'status') core.modes.reported(mode);
    },
    /** Outputs held between turns, published in order at the start of `turn`. */
    release(turn: ClaudeCodeTurnState): void {
      for (const entry of core.held.splice(0)) deliver(entry, turn);
    },
  });
}
