// ------------------------------------------------------------------------------------------------
//                observation.ts - Primary Claude Code facts captured at the single query reader
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH } from '@agen-ai/agent-protocol';
import { containsHostSensitiveMaterial, controlReason } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema } from '../../controlReceipt.js';
import {
  claudeCodeModeConflict, conflictsWithClaudeCodeFastMode, isClaudeCodeControlMode, isClaudeCodeControlModel, isClaudeCodeControlTool, type ClaudeCodeControlField,
} from '../../controlTypes.js';
import { currentClaudeCodeCredentialGuard } from '../credentials.js';
import { ClaudeCodeProviderError } from '../errors.js';
import { claudeCodeUserMessageIds, nativeArray, nativeCount, nativeRecord, type NativeRecord } from '../sdk/contracts.js';
import type { ClaudeCodeSessionCore } from '../session/core.js';
import { createClaudeCodeReplyOwnership } from './prompt.js';
import type { ClaudeCodeControlRuntime } from './runtime.js';

const init = 'system/init';
const status = 'system/status';
const noFallback = 'system/model_refusal_no_fallback';
const limit = AGENT_PROTOCOL_COLLECTION_MAX_LENGTH;

function safe(value: string) {
  return !containsHostSensitiveMaterial(value) && !currentClaudeCodeCredentialGuard()?.holds(value);
}

function publicId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.:+-]{0,127}$/u.test(value) && safe(value);
}

function tools(input: unknown) {
  const names = new Set<string>();
  if (!Array.isArray(input)) return { names: [], partial: true };
  const count = Math.min(limit, input.length);
  for (let index = 0; index < count; index++) {
    const value: unknown = input[index];
    if (isClaudeCodeControlTool(value) && safe(value)) names.add(value);
  }
  return { names: [...names], partial: names.size !== input.length };
}

function servers(input: unknown, registered: readonly string[] | undefined) {
  const statuses: string[] = [];
  if (!Array.isArray(input)) return { statuses, partial: true };
  const names = new Set<string>();
  const count = Math.min(limit, input.length);
  for (let index = 0; index < count; index++) {
    const entry = nativeRecord(input[index]);
    const { name, status } = entry;
    if (typeof name !== 'string' || !name.trim() || name.length > 256 || names.has(name)
      || (registered && !registered.includes(name))
      || typeof status !== 'string' || !safe(status)
      || !claudeCodeControlSchema.fields.mcpStatus.accepts({ statuses: [status], partial: false })) continue;
    names.add(name);
    statuses.push(status);
  }
  return { statuses, partial: statuses.length !== input.length || (registered !== undefined && names.size !== registered.length) };
}

/** A batch can name this prompt without attributing the whole turn to it. */
function promptIdentity(message: NativeRecord, expected: string): 'missing' | 'match' | 'mixed' | 'foreign' {
  const singular = Object.hasOwn(message, 'user_message_uuid');
  const plural = Object.hasOwn(message, 'user_message_uuids');
  if (!singular && !plural) return 'missing';
  const ids = message.user_message_uuids;
  if ((singular && message.user_message_uuid !== expected)
    || (plural && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== expected))) {
    return message.user_message_uuid === expected || nativeArray(ids).includes(expected) ? 'mixed' : 'foreign';
  }
  return 'match';
}

// Claude can name gateway and dated models outside the portable selector vocabulary.
// Compare these claims privately. Only the fact of a conflict may enter the receipt.
function namesModel(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value !== '<synthetic>';
}

/** Partial starts and targeted refusals can contradict the model without establishing use. */
function replyModel(message: NativeRecord, requestId: string, selector: string) {
  if (message.type === 'assistant') {
    const content = nativeRecord(message.message);
    if ('model' in content && content.model !== '<synthetic>') return { source: 'assistant', value: content.model } as const;
  } else if (message.type === 'stream_event') {
    const event = nativeRecord(message.event);
    if (event.type !== 'message_start') return;
    const value = nativeRecord(event.message).model;
    if (namesModel(value)) return { source: 'stream_event/message_start', value } as const;
  } else if (message.type === 'system' && message.subtype === 'model_refusal_no_fallback'
    && message.refused_user_message_uuid === requestId) {
    // With no retry there is no session swap. The original selector alone proves no change.
    const value = message.original_model;
    if (value !== selector && namesModel(value)) return { source: noFallback, value } as const;
  }
}

type ReplySource = NonNullable<ReturnType<typeof replyModel>>['source'];

// Hook frames carry a hook ID, not the prompt ID. Count only events that imply
// turn activity. Setup, configuration and notification hooks also run at startup.
const turnHooks: ReadonlySet<string> = new Set([
  'UserPromptSubmit', 'UserPromptExpansion', 'MessageDisplay',
  'PreToolUse', 'PermissionRequest', 'PermissionDenied', 'PostToolUse', 'PostToolUseFailure', 'PostToolBatch',
  'PreCompact', 'PostCompact', 'Stop', 'StopFailure', 'Interrupt',
]);

// A fresh launch can receive startup snapshots, hooks and background notifications.
// These primary frames instead require an earlier command, model response or tool use.
function priorTurn(message: NativeRecord): boolean {
  switch (message.type) {
    case 'result': case 'command_lifecycle': case 'assistant': case 'stream_event':
    case 'tool_progress': case 'tool_use_summary': case 'prompt_suggestion':
      return true;
    case 'active_goal':
      // Claude also sends the initial goal snapshot. Only a completed
      // iteration establishes that the goal already reached its Stop hook.
      if (nativeCount(nativeRecord(message.value).iterations)) return true;
      break;
    case 'user':
      if (message.isReplay === true || message.isSynthetic !== true || 'tool_use_result' in message) return true;
      if (nativeArray(nativeRecord(message.message).content).some(block => nativeRecord(block).type === 'tool_result')) return true;
      break;
    case 'system':
      switch (message.subtype) {
        case 'post_turn_summary':
          return true;
        case 'task_summary':
          // The main thread publishes progress during tool execution and
          // clears it with a null detail when idle.
          if (typeof message.detail === 'string' && message.detail.trim()) return true;
          break;
        case 'status':
          // Null also accompanies mode changes and completed compaction. A
          // session_state_changed snapshot can reflect background work alone.
          if (message.status === 'requesting' || message.status === 'compacting'
            || message.compact_result === 'success' || message.compact_result === 'failed'
            || (typeof message.compact_error === 'string' && message.compact_error.length > 0)) return true;
          break;
        case 'hook_started': case 'hook_progress': case 'hook_response':
          if (typeof message.hook_event === 'string' && turnHooks.has(message.hook_event)) return true;
          break;
        case 'task_started': {
          // A foreground task blocks its launching tool. Depth 1 identifies a
          // main-thread subagent even when Claude omits the optional tool ID.
          // Shell tasks have no depth, and an absent parent alone is ambiguous.
          const topLevelAgent = message.spawn_depth === 1 && (message.task_type === undefined || message.task_type === 'local_agent');
          const hasTool = typeof message.tool_use_id === 'string' && message.tool_use_id.length > 0;
          if (message.is_backgrounded === false && message.ambient !== true && message.skip_transcript !== true
            && message.parent_task_id == null && (message.spawn_depth == null || message.spawn_depth === 1)
            && (hasTool || topLevelAgent)) return true;
          break;
        }
        // The SDK's optional, nullable rewind target says nothing about whether the session model changed.
        case 'model_refusal_fallback': return message.scope !== 'local';
        case 'model_refusal_no_fallback': case 'thinking_tokens': case 'permission_denied':
        case 'local_command_output': case 'memory_recall': case 'compact_boundary': case 'api_retry':
          return true;
      }
  }
  return Object.hasOwn(message, 'user_message_uuid') || Object.hasOwn(message, 'user_message_uuids')
    || typeof message.refused_user_message_uuid === 'string';
}

export type ClaudeCodeControlFrameRoute =
  | { kind: 'ambiguous' }
  | { kind: 'query'; clearUnassigned: boolean }
  | { kind: 'delivery'; requestId: string };

function echoesPrompt(frame: NativeRecord): boolean {
  if (frame.type === 'stream_event') {
    const type = nativeRecord(frame.event).type;
    return typeof type === 'string' && type.length > 0 && type !== 'ping';
  }
  return frame.type === 'assistant' || (frame.type === 'system' && frame.subtype === 'thinking_tokens');
}

export function createClaudeCodeObservation(control: ClaudeCodeControlRuntime, core: Pick<ClaudeCodeSessionCore, 'state' | 'active'>) {
  const { observer, selection, menu, nativeSessionId } = control;
  const registeredServers = control.approvedSources?.mcpServers && Object.keys(control.approvedSources.mcpServers);
  const expectedModel = menu.models.find(row => row.value === selection.model)?.resolvedModel ?? selection.model;
  const children = new Set<string>();
  const replies = createClaudeCodeReplyOwnership();
  // A producer can omit the prompt echo on individual assistant blocks. Keep
  // one safe example of each outcome until the primary prompt is identified.
  const pendingModels = new Map<'expected' | 'other', string>();
  let started = false;
  let correlated = false;
  let sharedReply = false;
  let ended = false;
  let delivered: string | undefined;

  function endResult() {
    ended = true;
    sharedReply = false;
    pendingModels.clear();
  }

  function independentResult(frame: NativeRecord): ClaudeCodeControlFrameRoute {
    replies.independentResult(frame);
    const turn = core.active;
    // The reader can be ahead of publication. Preserve a start that already
    // qualified an ordered result, as well as one tied to the approved UUID.
    const clearUnassigned = !ended && turn?.nativeStart !== 'prompt';
    pendingModels.clear();
    if (clearUnassigned) {
      started = false;
      if (turn) turn.nativeStart = 'unmarked';
    }
    return { kind: 'query', clearUnassigned };
  }

  function mismatch(field?: ClaudeCodeControlField) {
    observer.invalidate(controlReason('mismatch', 'observe', field));
  }

  function report(field: ClaudeCodeControlField, source: string, value: unknown) {
    if (!claudeCodeControlSchema.fields[field].accepts(value) || (typeof value === 'string' && !safe(value))) {
      observer.conflict(field, source);
      mismatch(field);
      return;
    }
    if (field === 'fastModeState' && conflictsWithClaudeCodeFastMode(selection.fastMode, value)) mismatch('fastMode');
    observer.reported(field, source, value);
    if (observer.receipt().fields.some(entry => entry.field === field && entry.outcome === 'mismatch')) mismatch(field);
  }

  function model(source: typeof init | ReplySource, value: unknown) {
    // The native result ends attribution even while its public terminal is buffered.
    // Later session state can still contradict the selected model.
    if (!ended && (source === init || source === 'assistant')) {
      if (!isClaudeCodeControlModel(value) || !safe(value)) observer.conflict('activeModel', source);
      else if (source === init) observer.reported('activeModel', source, value);
      else if (correlated) observer.used('activeModel', source, value);
      else {
        const key = value === expectedModel ? 'expected' : 'other';
        if (!pendingModels.has(key)) pendingModels.set(key, value);
      }
    }
    if (value !== expectedModel || !safe(expectedModel)) {
      observer.conflict('model', source);
      mismatch('model');
    } else if (!ended && source === init) observer.reported('model', init, selection.model);
  }

  function mode(source: typeof init | typeof status, value: unknown) {
    if (claudeCodeModeConflict(selection, value)) mismatch('permissionMode');
    if (source === init && !delivered) return report('permissionMode', init, value);
    // ExitPlanMode and remembered native approvals can explicitly authorize a new mode.
    report('currentMode', source, value);
    const expected = delivered ?? selection.permissionMode;
    if (expected && expected !== value) {
      observer.conflict('permissionMode', source);
      mismatch('permissionMode');
    }
  }

  function system(message: NativeRecord, requestId: string) {
    switch (message.subtype) {
      case 'init':
        if ('model' in message) model(init, message.model);
        if ('permissionMode' in message) mode(init, message.permissionMode);
        if ('tools' in message) report('toolInventory', init, tools(message.tools));
        if ('mcp_servers' in message) report('mcpStatus', init, servers(message.mcp_servers, registeredServers));
        if ('effort' in message) report('nextMessageEffort', init, message.effort);
        if ('fast_mode_state' in message) report('fastModeState', init, message.fast_mode_state);
        break;
      case 'status':
        if ('permissionMode' in message) mode(status, message.permissionMode);
        break;
      case 'api_retry':
        if (started && !ended) observer.retry();
        break;
      case 'model_refusal_fallback': {
        // A persistent swap can be the first frame after dispatch. Its rewind
        // target can identify activity but does not qualify an anonymous result.
        if (ended || message.scope === 'local') break;
        const target = message.refused_user_message_uuid;
        if (target !== undefined && target !== null && target !== requestId) {
          observer.invalidate(controlReason('ambiguous', 'observe', 'model'));
          break;
        }
        if (target === requestId) started = true;
        const { original_model: from, fallback_model: to, direction } = message;
        // Session-scoped fallbacks change Claude's active model, even without an assistant frame.
        const valid = (message.scope === undefined || message.scope === 'session')
          && publicId(from) && publicId(to) && (direction === 'retry' || direction === 'revert' || direction === 'sticky');
        if (valid) {
          if (direction === 'revert') observer.reroute(to, from);
          else observer.reroute(from, to);
        }
        if (!valid || from !== expectedModel || to !== expectedModel) {
          observer.conflict('model', 'system/model_refusal_fallback');
          mismatch('model');
        }
        break;
      }
    }
  }

  return {
    delivered(value: string) { if (isClaudeCodeControlMode(value)) delivered = value; },
    // SDK callbacks can arrive before any corresponding query frame. A tool call
    // or model refusal on the main thread is itself evidence of a prior turn.
    admitRequest(primaryActivity: boolean) {
      const receipt = observer.receipt();
      if (receipt.cleanup !== 'pending') return false;
      if (primaryActivity && receipt.send === 'prepared') mismatch();
      return receipt.send === 'dispatched' && !sharedReply && !replies.foreignActive() && !ended && !receipt.terminal && !receipt.canceled;
    },
    /** Ambiguous results end the send. Independent results can only update cumulative query usage. */
    accept(message: NativeRecord, child: boolean, autonomous: boolean): boolean | ClaudeCodeControlFrameRoute {
      const receipt = observer.receipt();
      if (receipt.send === 'refused' || receipt.cleanup === 'confirmed') return false;
      if (receipt.terminal) ended = true;
      const { requestId, sessionId } = receipt.ids;
      const initialization = message.type === 'system' && message.subtype === 'init';
      const state = initialization || (message.type === 'system' && message.subtype === 'status');
      const result = message.type === 'result';
      const identity = requestId && !child ? promptIdentity(message, requestId) : 'missing';
      // Recorded init and status snapshots name consumed prompts in the list.
      // Use the same list precedence as ingress before acknowledging a batch.
      const echo = echoesPrompt(message) || (state && identity !== 'missing');
      const mixed = identity === 'mixed' && (!state || (!!requestId && claudeCodeUserMessageIds(message).includes(requestId)));
      // Autonomous and restarted turns can fold in a queued prompt between tool rounds.
      const resumed = !child && typeof message.resume_reason === 'string' && message.resume_reason.length > 0;
      const sharedPrompt = mixed || (autonomous && identity === 'match')
        || (resumed && (identity === 'match' || (!autonomous && identity === 'missing')));
      // A merged first reply can confirm consumption even if the process exits before the result.
      // Its output, model and start marker cannot be attributed solely to this Task.
      const sameSession = message.session_id === nativeSessionId;
      if (sharedPrompt && requestId && !ended && echo
        && (sameSession || (resumed && message.session_id === undefined))) {
        replies.merge(message);
        sharedReply = true;
        pendingModels.clear();
        mismatch();
        return sameSession && identity !== 'missing' ? { kind: 'delivery', requestId } : false;
      }
      // Claude stamps the first reply. Later blocks, deltas and tool activity
      // belong to the same merged turn even when they carry no prompt IDs.
      if (sharedReply && !result) return false;
      // A sessionless stamp can disqualify a reply without establishing ownership or delivery.
      const replyIdentity = identity === 'mixed' ? 'foreign'
        : message.session_id === undefined && identity === 'match' ? 'missing' : identity;
      if (!child && requestId && !ended && (sameSession || message.session_id === undefined)
        && echo && replies.foreignReply(message, replyIdentity)) {
        if (!autonomous) mismatch();
        pendingModels.clear();
        return false;
      }
      // A later single-ID or anonymous result cannot undo the first reply's batch.
      // A separately identified prompt and child results still have their own owners.
      const continuation = sharedReply && !child && (identity !== 'foreign' || replies.namesBatchMember(message))
        && (!autonomous || message.session_id === undefined || message.session_id === nativeSessionId);
      const shared = result && (sharedPrompt || continuation);
      if (child || (autonomous && !shared)) {
        // An autonomous turn's result can be its first frame with an origin.
        // A later prompt echo cannot claim unbound replies from that turn.
        if (!child && result && message.session_id === nativeSessionId) return independentResult(message);
        const id = message.agent_id;
        if (child && !ended && sessionId && message.session_id === sessionId && publicId(id)
          && id !== sessionId && children.size < limit && !children.has(id)) {
          children.add(id);
          observer.child(id);
        }
        return !state && !result && message.type !== 'conversation_reset';
      }
      // Routing settles the first accepted result in stream order. A later UUID
      // echo cannot supply missing details or change that result's outcome.
      if (result && ended) {
        if (!receipt.invalidation) observer.invalidate(controlReason('ambiguous', 'observe'));
        return false;
      }
      if (message.type === 'conversation_reset') {
        mismatch();
        return false;
      }
      if (message.session_id !== undefined && message.session_id !== nativeSessionId) {
        pendingModels.clear();
        mismatch();
        if (result) throw new ClaudeCodeProviderError('claude_code_session_mismatch', 'Claude Code returned a result for a different session.');
        return false;
      }
      if (initialization) {
        // A missing field supplies no evidence. A contradictory source defeats the route confirmed at startup.
        const source = receipt.runtime?.route === 'api-key' ? 'ANTHROPIC_API_KEY' : 'none';
        if ((Object.hasOwn(message, 'apiKeySource') && message.apiKeySource !== source)
          || (Object.hasOwn(message, 'claude_code_version') && message.claude_code_version !== control.executableVersion)
          || (Object.hasOwn(message, 'cwd') && message.cwd !== control.workingDirectory)) mismatch();
      }
      if (!requestId) {
        if (receipt.send !== 'prepared') return false;
        // Latch this at intake. Suppressing a prior result also keeps it out of
        // the session's result count, so the reservation must see the mismatch.
        if (priorTurn(message)) {
          mismatch();
          return false;
        }
        if (state && 'permissionMode' in message) {
          // With no explicit mode or handshake report, the first primary report
          // establishes the inherited mode. A later restoration cannot erase drift.
          const expected = selection.permissionMode ?? core.state.initialPermissionMode;
          const observed = message.permissionMode;
          if (!isClaudeCodeControlMode(observed) || claudeCodeModeConflict(selection, observed)
            || (expected !== undefined && observed !== expected)) mismatch('permissionMode');
          else core.state.initialPermissionMode ??= observed;
        }
        if (initialization && 'model' in message && message.model !== expectedModel) mismatch('model');
        // Only before dispatch does the SDK's “next message” still mean our pending prompt.
        if (initialization && selection.effort !== undefined && Object.hasOwn(message, 'effort')
          && message.effort !== selection.effort) mismatch('effort');
        if (initialization && conflictsWithClaudeCodeFastMode(selection.fastMode, message.fast_mode_state)) mismatch('fastMode');
        return true;
      }
      // A started command can precede its first prompt echo. Queuing alone
      // does not mean Claude has consumed the input.
      const commandStart = message.type === 'command_lifecycle' && message.state === 'started';
      if (commandStart && !ended && typeof message.command_uuid === 'string' && message.command_uuid
        && message.command_uuid !== requestId) {
        replies.foreignStart(message.command_uuid);
        pendingModels.clear();
        if (identity !== 'missing') mismatch();
        return false;
      }
      // An earlier start cannot identify an anonymous result while another
      // prompt is outstanding. This can be the only result the CLI sends.
      const unmarked = result && identity === 'missing'
        && (!core.active || core.active.nativeStart === 'unmarked' || replies.foreignActive());
      const malformed = result && identity === 'foreign' && !claudeCodeUserMessageIds(message).some(id => id.trim());
      if (shared || unmarked || malformed) {
        endResult();
        observer.invalidate(controlReason('ambiguous', 'observe'));
        return { kind: 'ambiguous' };
      }
      if (identity === 'foreign' || identity === 'mixed') {
        mismatch();
        // Even without an origin, a result naming other prompts can report this query's totals.
        if (result && message.session_id === nativeSessionId) return independentResult(message);
        pendingModels.clear();
        return false;
      }
      const reply = ended ? undefined : replyModel(message, requestId, selection.model);
      if (message.session_id !== nativeSessionId || !publicId(nativeSessionId)) {
        if (result) endResult();
        if (state || result) observer.invalidate(controlReason('incomplete', 'observe'));
        // An exact prompt echo makes the contradiction relevant. Without the
        // session ID it cannot bind the session or establish which model ran.
        if ((reply && (identity === 'match' || reply.source === noFallback) && reply.value !== expectedModel)
          || (message.type === 'system' && message.subtype === 'model_refusal_fallback' && message.scope !== 'local')) {
          observer.invalidate(controlReason('incomplete', 'observe', 'model'));
        }
        return !state;
      }
      if (!sessionId) {
        if (ended) return false;
        observer.bind({ sessionId: nativeSessionId });
      }
      if (identity === 'match' || (commandStart && message.command_uuid === requestId)) correlated = true;
      if (correlated && !ended && pendingModels.size) {
        for (const value of pendingModels.values()) {
          if (safe(value)) observer.used('activeModel', 'assistant', value);
          else observer.conflict('activeModel', 'assistant');
        }
        pendingModels.clear();
      }
      if (initialization || correlated) started = true;
      if (message.type === 'system') system(message, requestId);
      if (reply) model(reply.source, reply.value);
      if (result) {
        endResult();
        // Ordered, anonymous results can settle the v1 turn. Only a primary UUID echo links evidence to this send.
        if (!correlated) {
          observer.invalidate(controlReason('incomplete', 'observe'));
          return true;
        }
        report('terminalSubtype', 'result', message.subtype);
        if ('terminal_reason' in message) report('terminalReason', 'result', message.terminal_reason);
        if ('fast_mode_state' in message) report('fastModeState', 'result', message.fast_mode_state);
      }
      return true;
    },
  };
}
