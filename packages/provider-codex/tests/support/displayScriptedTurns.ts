// ------------------------------------------------------------------------------------------------
//                displayScriptedTurns.ts - Small scripted Codex turns for display tests, and readers of what they published - Dependencies: displayPlanting, subagentTurn, testing
// ------------------------------------------------------------------------------------------------

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, type CodexRecordedTurn } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import type { PlantedAnswer, PlantingInstance } from './displayPlanting.js';
import { readProviderOutputs, settleWithin } from './providerExecutionReader.js';
import { turnCompleted, turnStarted } from './subagentTurn.js';

export const AT = Object.freeze({ threadId: 'thread-display', turnId: 'turn-display' });

/** Codex's recorded configuration read, with `config` entries and the layers `origins` names of the test's own. */
export function configRead(config: (read: number) => object, origins: object = {}): PlantedAnswer {
  const base = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead as { config: object; origins?: object };
  let reads = 0;
  return (request) => ({ id: request.id, result: {
    ...base, config: { ...base.config, ...config(reads++) }, origins: { ...base.origins, ...origins },
  } }) as CodexAppServerInboundMessage;
}

export const agentMessage = (id: string, text: string) => ({ type: 'agentMessage', id, text });

/** One turn of the session's thread: `messages` between its start and its end. */
export function scriptedTurn(messages: readonly CodexAppServerInboundMessage[], end = true): CodexRecordedTurn {
  return {
    ...AT,
    beforeApproval: [turnStarted(AT.threadId, AT.turnId), ...messages, ...(end ? [turnCompleted(AT.threadId, AT.turnId)] : [])],
    afterApproval: [],
  };
}

/** An assistant message streamed in `pieces`, then completed with their whole text. */
export function messageTurn(pieces: readonly string[], itemId = 'message-display'): CodexRecordedTurn {
  return scriptedTurn([
    { method: 'item/started', params: { ...AT, item: agentMessage(itemId, '') } },
    ...pieces.map((delta): CodexAppServerInboundMessage => ({ method: 'item/agentMessage/delta', params: { ...AT, itemId, delta } })),
    { method: 'item/completed', params: { ...AT, item: agentMessage(itemId, pieces.join('')) } },
  ]);
}

export const piece = (method: string, params: CodexJsonObject): CodexAppServerInboundMessage => ({ method, params: { ...AT, ...params } });

/** Opens one session and plays the turn each prompt selects, one after another, `between` running between two; what each turn published. */
export async function playTurns(codex: PlantingInstance, prompts: readonly string[], between?: () => Promise<void>): Promise<unknown[][]> {
  const play = async () => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex, { sessionId: 'codex-display-turns' }));
    try {
      const turns: unknown[][] = [];
      for (const [index, prompt] of prompts.entries()) {
        if (index > 0) await between?.();
        const execution = session.startTurn({
          turnId: parseAgentTurnId(`codex-display-turn-${index + 1}`), interactionMode: 'default', parts: [{ type: 'text', text: prompt }],
        });
        const outputs: unknown[] = [];
        for await (const output of readProviderOutputs(execution.outputs)) outputs.push(output);
        turns.push(outputs);
      }
      return turns;
    } finally {
      await session.close({ reason: 'other' });
    }
  };
  return settleWithin(play(), `the turns ${prompts.join(', ')} to end`, 30_000);
}

// ------------------------------------------------------------------------------------------------
//                Readers
// ------------------------------------------------------------------------------------------------

type Delta = { kind: 'event'; event: { type: 'content.delta'; payload: { itemId: string; streamKind: string; delta: string } } };
export const isDelta = (output: unknown): output is Delta => (output as Partial<Delta> | null)?.event?.type === 'content.delta';

/** Each published stream's text, by item and stream kind, in the order the streams began. */
export function streams(published: readonly unknown[]): Record<string, string> {
  const texts: Record<string, string> = {};
  for (const { event: { payload } } of published.filter(isDelta)) {
    const key = `${payload.itemId} ${payload.streamKind}`;
    texts[key] = `${texts[key] ?? ''}${payload.delta}`;
  }
  return texts;
}

export function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(stringsIn);
}

/** Every distinct string outside the streams that holds `marker`: snapshots, titles, requests. */
export function snapshots(published: readonly unknown[], marker: string): string[] {
  return [...new Set(stringsIn(published.filter((output) => !isDelta(output))).filter((text) => text.includes(marker)))];
}

/** The published events' types, in order, with each delta's stream and text. */
export function sequence(published: readonly unknown[]): string[] {
  return published.flatMap((output) => {
    const event = (output as { event?: { type?: string; payload?: { itemId?: string; streamKind?: string; delta?: string } } } | null)?.event;
    if (event?.type === undefined) return [];
    return [isDelta(output) ? `delta ${event.payload!.itemId} ${event.payload!.streamKind} ${JSON.stringify(event.payload!.delta)}` : event.type];
  });
}
