// ------------------------------------------------------------------------------------------------
//                turnStartScript.ts - Turns whose `turn/start` Codex answers its own way, with a subagent streaming across them - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexJsonObject, CodexJsonRpcId } from '../../src/node/protocol.js';
import type { ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { withPlantingInstance } from './displayPlanting.js';
import { providerOutputIterator, settleWithin } from './providerExecutionReader.js';
import { turnCompleted, turnStarted } from './subagentTurn.js';

type Inbound = CodexAppServerInboundMessage;

export const CHILD = 'thread-child-start';
const CHILD_TURN = 'turn-child-start';
const CHILD_MESSAGE = 'child-message-start';

/** What Codex writes for one `turn/start`: its receipt among the turn's messages, wherever Codex places it. */
export type TurnReply = (start: Readonly<{ id: CodexJsonRpcId; threadId: string; codex: ScriptedCodexProcess }>) => readonly Inbound[];

/** Codex writes `messages`, then its process exits. */
export const exitAfter = (codex: ScriptedCodexProcess, messages: readonly Inbound[]): Inbound[] => {
  for (const message of messages) codex.push(message);
  codex.exit(1);
  return [];
};

export const receipt = (id: CodexJsonRpcId, turnId: string): Inbound =>
  ({ id, result: { turn: { id: turnId, items: [], status: 'inProgress' } } }) as Inbound;
export const refusal = (id: CodexJsonRpcId): Inbound => ({ id, error: { code: -32600, message: 'Codex refused the turn.' } }) as Inbound;
export const childDelta = (delta: string): Inbound =>
  ({ method: 'item/agentMessage/delta', params: { threadId: CHILD, turnId: CHILD_TURN, itemId: CHILD_MESSAGE, delta } }) as Inbound;
export const childMessage = (method: 'item/started' | 'item/completed', text: string): Inbound =>
  ({ method, params: { threadId: CHILD, turnId: CHILD_TURN, item: { type: 'agentMessage', id: CHILD_MESSAGE, text, phase: 'commentary' } } }) as Inbound;
export const at = (threadId: string, turnId: string, method: string, params: CodexJsonObject = {}): Inbound =>
  ({ method, params: { threadId, turnId, ...params } }) as Inbound;

/** The parent's first turn: it spawns the subagent, whose message has begun streaming `opening` when the parent's turn ends. */
export const SPAWNING_TURN = (opening: string): TurnReply => ({ id, threadId }) => {
  const spawn = { type: 'collabAgentToolCall', id: 'spawn-start', tool: 'spawnAgent', senderThreadId: threadId, prompt: 'Keep going.' };
  return [
    receipt(id, 'turn-start-1'),
    turnStarted(threadId, 'turn-start-1'),
    at(threadId, 'turn-start-1', 'item/started', { item: { ...spawn, status: 'inProgress', receiverThreadIds: [], agentsStates: {} } }),
    { method: 'thread/started', params: { thread: {
      id: CHILD, parentThreadId: threadId, agentNickname: 'Ida', agentRole: 'worker',
      source: { subAgent: { thread_spawn: { parent_thread_id: threadId, depth: 1, agent_nickname: 'Ida', agent_role: 'worker' } } },
    } } } as Inbound,
    at(threadId, 'turn-start-1', 'item/completed', { item: {
      ...spawn, status: 'completed', receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: 'running', message: null } },
    } }),
    childMessage('item/started', ''),
    childDelta(opening),
    turnCompleted(threadId, 'turn-start-1'),
  ];
};

export interface StartedTurn {
  readonly outputs: readonly AgentProviderOutput[];
  readonly error?: unknown;
}

/** How the application stops reading a turn once it reads an event `at` accepts: its reader leaves, or it aborts the turn's signal. */
export type StopReading = Readonly<{ how: 'leave' | 'cancel'; at: (event: AgentEvent) => boolean }>;

/**
 * Plays one session whose `n`-th `turn/start` Codex answers with `replies[n]`; an interrupt for a turn the
 * application left is acknowledged and ends that turn as interrupted. Each turn is read to its end, or until
 * `stops[n]` stops reading it.
 */
export async function playStarts(replies: readonly TurnReply[], stops: readonly (StopReading | undefined)[] = [], options: {
  readonly duringModeList?: readonly Inbound[];
  readonly env?: Readonly<Record<string, string>>;
} = {}): Promise<StartedTurn[]> {
  let started = 0;
  let threadId = '';
  return withPlantingInstance({
    ...(options.env === undefined ? {} : { env: options.env }),
    react(message, codex) {
      if (!('method' in message && 'id' in message)) return undefined;
      const params = (message.params ?? {}) as CodexJsonObject;
      if (message.method === 'turn/start') {
        threadId = String(params.threadId);
        return replies[started++]!({ id: message.id, threadId, codex });
      }
      if (message.method === 'collaborationMode/list' && options.duringModeList) {
        return [...options.duringModeList, { id: message.id, result: {
          data: [
            { name: 'Plan', mode: 'plan', model: 'gpt-5.6-sol', reasoning_effort: null },
            { name: 'Default', mode: 'default', model: 'gpt-5.6-sol', reasoning_effort: null },
          ],
        } }];
      }
      if (message.method === 'turn/interrupt') {
        return [{ id: message.id, result: {} } as Inbound, {
          method: 'turn/completed', params: { threadId, turn: { id: String(params.turnId), items: [], status: 'interrupted', error: null } },
        } as Inbound];
      }
      return undefined;
    },
  }, async (codex) => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex, { sessionId: 'codex-turn-start' }));
    try {
      const turns: StartedTurn[] = [];
      for (let index = 0; index < replies.length; index += 1) {
        let execution;
        const cancel = new AbortController();
        try {
          execution = session.startTurn({
            turnId: parseAgentTurnId(`codex-turn-start-${index + 1}`), interactionMode: index === 1 && options.duringModeList ? 'plan' : 'default',
            parts: [{ type: 'text', text: 'Go on.' }],
            signal: cancel.signal,
          });
        } catch (error) {
          turns.push({ outputs: [], error });
          continue;
        }
        const outputs: AgentProviderOutput[] = [];
        const iterator = providerOutputIterator(execution.outputs);
        const stop = stops[index];
        const ended = await settleWithin((async () => {
          for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
            outputs.push(next.value);
            if (stop === undefined || next.value.kind !== 'event' || !stop.at(next.value.event)) continue;
            if (stop.how === 'cancel') {
              cancel.abort('user_canceled');
              continue;
            }
            await iterator.return?.();
            return;
          }
        })().then(() => ({}), (error: unknown) => ({ error })), `turn ${index + 1} to end`, 30_000);
        turns.push({ outputs, ...ended });
      }
      return turns;
    } finally {
      await session.close({ reason: 'other' });
    }
  });
}

export const eventsOf = (turn: StartedTurn): AgentEvent[] =>
  turn.outputs.flatMap((output) => (output.kind === 'event' ? [output.event] : []));

/** The subagent message's text as every turn published it, in order. */
export const childText = (turns: readonly StartedTurn[]) => turns.flatMap(eventsOf)
  .flatMap((event) => (event.type === 'content.delta' && event.providerRefs?.itemId === CHILD_MESSAGE ? [event.payload.delta] : [])).join('');

/** The published event types of one turn but its token usage, a delta with its text. */
export const shape = (turn: StartedTurn) => eventsOf(turn).filter(({ type }) => type !== 'usage.observed').map((event) => event.type === 'content.delta'
  ? `delta ${JSON.stringify(event.payload.delta)}`
  : event.type === 'item.completed' || event.type === 'item.started' ? `${event.type} ${event.providerRefs?.itemId} ${event.payload.status}` : event.type);
