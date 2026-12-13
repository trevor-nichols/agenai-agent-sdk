// ------------------------------------------------------------------------------------------------
//                plantedTurns.ts - Codex's recorded turns, played through the public driver, with a value planted in any field - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

import { parseAgentTurnId, type AgentEvent, type AgentRequest, type AgentRequestResolution, type AgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerNotification, CodexAppServerRequest } from '../../src/node/protocol.js';
import { CODEX_RECORDED_TURNS, type CodexRecordedTurn } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import { changedAt, plantValue, stringFields, type PlantPosition, type FieldPath, type PlantingInstance } from './displayPlanting.js';
import { readProviderOutputs, settleWithin } from './providerExecutionReader.js';

const EVENTS = JSON.parse(readFileSync(new URL('../../fixtures/runtime-events-v2.json', import.meta.url), 'utf8')) as {
  readonly notifications: readonly CodexAppServerNotification[];
  readonly requests: readonly CodexAppServerRequest[];
};
const completed = EVENTS.notifications.filter((message) => message.method === 'turn/completed');
const started = EVENTS.notifications.filter((message) => message.method === 'turn/started');

/** Every recorded turn: the two recorded sessions, and the schema-shaped traffic around each of its requests. */
export const PLANTING_TURNS: Readonly<Record<string, CodexRecordedTurn>> = {
  ...CODEX_RECORDED_TURNS,
  'runtime-events approval': {
    threadId: 'thread-1', turnId: 'turn-1',
    beforeApproval: EVENTS.notifications.filter((message) => message.method !== 'turn/completed'),
    approval: EVENTS.requests[0]!, afterApproval: completed,
  },
  'runtime-events question': { threadId: 'thread-1', turnId: 'turn-1', beforeApproval: started, approval: EVENTS.requests[1]!, afterApproval: completed },
};

export interface PlayedTurn {
  /** Everything the application received: the binding, every output, every request receipt, and the failure, if any. */
  readonly published: readonly unknown[];
  readonly events: readonly AgentEvent[];
  readonly requests: readonly AgentRequest[];
  readonly failure?: unknown;
}

export type RequestAnswer = (request: AgentRequest) => AgentRequestResolution;

export const CANCEL_REQUEST: RequestAnswer = (request) =>
  ({ requestKind: request.requestKind, requestId: request.requestId, disposition: 'canceled' }) as AgentRequestResolution;

/** What the application does with the session while the turn first waits for a request, before answering it. */
export type WhileWaiting = (session: AgentProviderSession, turnId: AgentTurnId) => Promise<unknown>;

/** Opens a session, plays the turn the prompt selects, answers each request, and closes the session. */
export async function playTurn(
  codex: PlantingInstance,
  prompt: string,
  answer: RequestAnswer = CANCEL_REQUEST,
  whileWaiting?: WhileWaiting,
  afterTurn?: (session: AgentProviderSession, events: readonly AgentEvent[]) => Promise<unknown>,
): Promise<PlayedTurn> {
  const published: unknown[] = [];
  const events: AgentEvent[] = [];
  const requests: AgentRequest[] = [];
  let answered = 0;
  const play = async () => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex, {
      sessionId: `codex-planting-${prompt.replace(/[^a-z0-9-]/gi, '-').slice(0, 40)}`,
      onBindingCreated: (binding) => { codex.callbacks.push(binding); },
    }));
    published.push(session.binding);
    try {
      const turnId = parseAgentTurnId('codex-planting-turn');
      const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: prompt }] });
      for (let waiting = true; waiting;) {
        waiting = false;
        for await (const output of readProviderOutputs(execution.outputs)) {
          published.push(output);
          if (output.kind !== 'event') continue;
          events.push(output.event);
          if (output.event.type === 'request.opened') requests.push(output.event.payload.request);
          if (output.event.type === 'turn.state_changed' && output.event.payload.state === 'waiting_for_request') waiting = true;
        }
        if (waiting && answered === 0 && whileWaiting) published.push(await whileWaiting(session, turnId).catch((failure: unknown) => failure));
        for (const request of waiting ? requests.slice(answered) : []) {
          answered += 1;
          published.push(await execution.resolveRequest({ resolution: answer(request) }));
        }
      }
      if (afterTurn) published.push(await afterTurn(session, events));
    } finally {
      await session.close({ reason: 'other' });
    }
  };
  try {
    await settleWithin(play(), `the turn for ${prompt} to end`, 30_000, codex.acknowledgements);
    return { published, events, requests };
  } catch (failure) {
    published.push(failure);
    return { published, events, requests, failure };
  }
}

// ------------------------------------------------------------------------------------------------
//                Plantings
// ------------------------------------------------------------------------------------------------

type Segment = 'beforeApproval' | 'approval' | 'afterApproval';

export interface Planting {
  readonly name: string;
  readonly turn: CodexRecordedTurn;
  /** The value planted, whole or in two pieces. */
  readonly value: string;
}

function messagesOf(turn: CodexRecordedTurn): (readonly [Segment, number | undefined, CodexAppServerInboundMessage])[] {
  return [
    ...turn.beforeApproval.map((message, index) => ['beforeApproval', index, message] as const),
    ...(turn.approval ? [['approval', undefined, turn.approval as CodexAppServerInboundMessage] as const] : []),
    ...turn.afterApproval.map((message, index) => ['afterApproval', index, message] as const),
  ];
}

/** The turn with one message replaced by `replacement`; a planted start or end is followed by the recorded one, so the turn still starts and ends. */
function replaced(turn: CodexRecordedTurn, segment: Segment, index: number | undefined, replacement: readonly CodexAppServerInboundMessage[]): CodexRecordedTurn {
  if (segment === 'approval') return { ...turn, approval: replacement[0] as CodexAppServerRequest };
  const messages = [...turn[segment]];
  const original = messages[index!]!;
  const method = 'method' in original ? original.method : undefined;
  messages.splice(index!, 1, ...replacement, ...(method === 'turn/started' || method === 'turn/completed' ? [original] : []));
  return { ...turn, [segment]: messages };
}

/** Each string field of each recorded message with one of `values` planted in it whole, or split across two deltas of its stream. */
export function plantings(value: string, split: 'whole' | 'delta', position: PlantPosition): Planting[] {
  return Object.entries(PLANTING_TURNS).flatMap(([name, turn]) => messagesOf(turn).flatMap(([segment, index, message]) =>
    stringFields(message).flatMap((path: FieldPath) => {
      if (split === 'delta' && path.join('.') !== 'params.delta') return [];
      const label = `${name} ${segment}${index === undefined ? '' : `[${index}]`} ${'method' in message ? message.method : ''} ${path.join('.')}`;
      if (split === 'whole') {
        return [{ name: label, value, turn: replaced(turn, segment, index, [changedAt(message, path, (field) => plantValue(field, value, position))]) }];
      }
      const original = String((message as CodexAppServerNotification).params?.delta);
      const planted = plantValue(original, value, position);
      const offset = position === 'start' ? 0 : position === 'middle' ? Math.floor(original.length / 2) : original.length;
      const cut = offset + Math.floor(value.length / 3);
      const second = offset + Math.floor(2 * value.length / 3);
      return [{ name: label, value, turn: replaced(turn, segment, index, [
        changedAt(message, path, () => planted.slice(0, cut)),
        changedAt(message, path, () => planted.slice(cut, second)),
        changedAt(message, path, () => planted.slice(second)),
      ]) }];
    })));
}

export async function inBatches<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const configured = process.env.AGEN_AI_CODEX_PLANTING_BATCH_SIZE;
  if (configured !== undefined) {
    const limit = Number(configured);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid Codex planting batch size.');
    size = Math.min(size, limit);
  }
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) results.push(...await Promise.all(items.slice(start, start + size).map(run)));
  return results;
}
