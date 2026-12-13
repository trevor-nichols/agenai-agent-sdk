// ------------------------------------------------------------------------------------------------
//                teardown.ts - The one turn teardown, on every exit path (checklist 4, 5, 7)
// ------------------------------------------------------------------------------------------------
// In order: retire the turn's requests, flush text held at a credential boundary, complete every open
// item with the exit path's status, publish usage, settle steering, end a plan turn's mode (modes.ts),
// and publish `turn.completed` with Claude's conversation and the turn's history anchor. A step that
// throws never leaves the turn open: the turn still completes (as failed), ends and settles.

import { parseAgentProviderConversationId, parseAgentProviderHistoryAnchor } from '@agen-ai/agent-protocol';

import { CLAUDE_CODE_IDENTIFIER_REFUSED, claudeCodeOptionalId, claudeCodePublishedField } from '../credentials.js';
import { claudeCodeError } from '../errors.js';
import { claudeCodeProviderFitted, type ClaudeCodeFitted } from '../fit.js';
import { CLAUDE_CODE_KEYS_PENDING } from '../learning.js';
import { claudeCodeItemOutcome } from '../mapping/outcome.js';
import { claudeCodeUserMessageIds, nativeArray, nativeRecord, nativeString } from '../sdk/contracts.js';
import type { ClaudeCodeSessionCore } from './core.js';
import { claudeCodeModeNotRestored, claudeCodeModeRestoreCode } from './modes.js';
import { settleClaudeCodeHookStreams } from './router.js';
import { claudeCodeTurnOutcome, type ClaudeCodeTurnExit, type ClaudeCodeTurnState } from './turn.js';
import { emitClaudeCodeDiagnostic } from '../diagnostics.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** How long a turn's end waits on Claude's reply to a control the provider sent (an interrupt, a mode restore) before going on. */
export const CLAUDE_CODE_INTERRUPT_GRACE_MS = 10_000;

const MODE_NOT_RESTORED = Object.freeze({
  refused: 'Claude Code kept plan mode after the turn.',
  unanswered: 'Claude Code did not confirm that plan mode ended after the turn.',
  unsent: 'The session could no longer end plan mode after the turn.',
  unowned: 'Claude Code reported a mode the provider cannot read, so plan mode was not ended over it.',
});

/** `claude-fork-v2:<conversation>:<message>`: Claude's own fork resumes that conversation at that message. */
export function parseClaudeCodeForkAnchor(anchor: string): Readonly<{ conversationId?: string; messageUuid: string }> | undefined {
  const v2 = /^claude-fork-v2:([0-9a-f-]{36}):([0-9a-f-]{36})$/u.exec(anchor);
  if (v2) return { conversationId: v2[1]!, messageUuid: v2[2]! };
  const v1 = /^claude-fork-v1:([0-9a-f-]{36})$/u.exec(anchor);
  return v1 ? { messageUuid: v1[1]! } : undefined;
}

export async function endClaudeCodeTurn(core: ClaudeCodeSessionCore, turn: ClaudeCodeTurnState, exit: ClaudeCodeTurnExit): Promise<void> {
  if (turn.ended) return;
  turn.ended = true;
  let completed = false;
  try {
    await teardown(core, turn, exit, () => { completed = true; });
  } catch {
    if (!completed) {
      turn.outputs.event({ type: 'turn.completed', payload: { outcome: 'failed',
        error: claudeCodeError('claude_code_turn_teardown_failed', 'The provider could not finish the Claude Code turn.'),
        structuredOutput: turn.structuredOutput ? { kind: 'unavailable', reason: 'provider_error' } : { kind: 'not_requested' } } });
    }
  } finally {
    turn.outputs.end();
    if (core.active === turn) core.active = undefined;
    core.flow.changed();
    turn.settle(exit.kind);
  }
}

async function teardown(core: ClaudeCodeSessionCore, turn: ClaudeCodeTurnState, exit: ClaudeCodeTurnExit, completed: () => void): Promise<void> {
  const { outputs } = turn;
  core.bridge.detach(turn.interrupted);
  turn.content.flush();
  for (const child of turn.children.values()) child.content.flush();
  for (const tool of turn.tools.values()) tool.settleText?.();
  settleClaudeCodeHookStreams(turn);
  // A field Claude added that the application's schema does not declare is left out, and named in a content-free diagnostic.
  const additive = (fieldPath: ClaudeCodeFitted) => emitClaudeCodeDiagnostic(core.input.diagnostics,
    { reasonCode: 'claude_code_additive_field', exitCode: null, signal: null, stderrBytes: 0, fieldPath: claudeCodePublishedField(fieldPath, undefined) });
  const decided = exit.kind === 'result' ? claudeCodeTurnOutcome(exit.result, turn, core.assistantError, additive) : undefined;
  core.assistantError = undefined;
  // Items Claude never reported ending: never success, and failed where Claude lists a permission denial.
  const ending = decided ? decided.outcome : exit.kind === 'closed' ? 'canceled' : 'failed';
  const denials = new Set(exit.kind === 'result' ? nativeArray(exit.result.permission_denials)
    .map((denial) => nativeString(nativeRecord(denial).tool_use_id)).flatMap((id) => (id ? [turn.tools.get(id)?.itemId] : [])) : []);
  outputs.settleOpenItems((itemId) => claudeCodeItemOutcome({ reported: false, denied: denials.has(itemId), ending }));
  try {
    // A turn canceled before its prompt was written used nothing.
    const observations = exit.kind === 'result' ? core.usage.observe(exit.result, { turnId: turn.turnId, interrupted: turn.interrupted })
      : turn.dispatched ? core.usage.interrupted(turn.turnId) : [];
    for (const observation of observations) outputs.event({ type: 'usage.observed', payload: observation });
  } catch {
    outputs.event({ type: 'runtime.warning', payload: { code: 'claude_code_usage_not_reported',
      message: claudeCodeProviderFitted('Claude Code reported usage the Agent Protocol cannot carry; this turn publishes none.') } });
  }
  await core.steering.turnEnded(turn.ordinal, new Set(exit.kind === 'result' ? claudeCodeUserMessageIds(exit.result) : []), core.closing);
  // A plan turn's end writes the member's intent back (modes.ts); a refused or unanswered restore never fails the turn. A turn close
  // ended after its prompt without Claude settling it may still run, so nothing is written back into it: Claude Code is ended next.
  if (exit.kind === 'closed' && turn.dispatched) core.modes.abandon(turn);
  const restored = await core.modes.release(turn, turn.writeOwner);
  // Attempts still pending, or a run that started during the turn (a reload's read found a new key): its output may hold that key.
  if (!turn.keysWarned && (core.input.keysPending?.() || (core.input.keysStarted?.() ?? 0) !== (turn.keysStarted ?? 0))) {
    outputs.event(CLAUDE_CODE_KEYS_PENDING);
  }
  if (claudeCodeModeNotRestored(restored)) {
    outputs.event({ type: 'runtime.warning', payload: { code: claudeCodeModeRestoreCode(restored)!, message: claudeCodeProviderFitted(MODE_NOT_RESTORED[restored]) } });
  }
  const conversation = core.state.sessionId;
  const chain = core.lastChainUuid;
  const refs: Record<string, unknown> = {};
  // Claude's ids are handed back verbatim for resume and fork; one equal to a protected value is left out, with the anchor holding it.
  const refused = [conversation, chain].some((id) => id && claudeCodeOptionalId(id) === undefined);
  if (refused) outputs.event(CLAUDE_CODE_IDENTIFIER_REFUSED);
  if (UUID.test(conversation) && claudeCodeOptionalId(conversation)) refs.conversationId = parseAgentProviderConversationId(conversation);
  if (!refused && chain && UUID.test(chain) && UUID.test(conversation)) {
    const anchor = `claude-fork-v2:${conversation}:${chain}`;
    core.anchors.set(turn.turnId, anchor);
    refs.historyAnchor = parseAgentProviderHistoryAnchor(anchor);
  }
  const incomplete = turn.structuredOutput ? { kind: 'unavailable', reason: 'incomplete' } : { kind: 'not_requested' };
  let payload: Record<string, unknown>;
  if (decided) payload = { outcome: decided.outcome, structuredOutput: decided.structuredOutput, ...(decided.error ? { error: decided.error } : {}) };
  else if (exit.kind === 'failed') payload = { outcome: 'failed', error: exit.error,
    structuredOutput: turn.structuredOutput ? { kind: 'unavailable', reason: 'provider_error' } : { kind: 'not_requested' } };
  else payload = { outcome: 'canceled', structuredOutput: incomplete, reason: 'The Claude Code session closed.' };
  outputs.event({ type: 'turn.completed', payload, ...(Object.keys(refs).length ? { providerRefs: refs as never } : {}) });
  completed();
}
