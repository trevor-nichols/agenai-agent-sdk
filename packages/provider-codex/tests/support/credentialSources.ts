// ------------------------------------------------------------------------------------------------
//                credentialSources.ts - Codex streams reported by their pieces and by their items' copies, played against a baseline - Dependencies: credentialDifferential, displayScriptedTurns, plantedTurns
// ------------------------------------------------------------------------------------------------

import type { AgentRequestResolution } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonObject } from '../../src/node/protocol.js';
import type { CodexRecordedTurn } from '../../src/testing/index.js';
import { differences, replay } from './credentialDifferential.js';
import { AT, isDelta, piece, scriptedTurn, streams } from './displayScriptedTurns.js';
import { CANCEL_REQUEST, playTurn, type RequestAnswer } from './plantedTurns.js';
import { turnCompleted } from './subagentTurn.js';

export const KEY = 'source-held-synthetic-0123456789abcdef';
/** The baseline's `CODEX_ACCESS_TOKEN`, which no text holds. */
const UNRELATED = 'unrelated-env-ordinary-zyxwvutsrqponml';
export const [K1, K2, K3] = [KEY.slice(0, 13), KEY.slice(13, 26), KEY.slice(26)];

const ITEM = 'item-source';
const CHILD = 'thread-child-source';

// ------------------------------------------------------------------------------------------------
//                Routes
// ------------------------------------------------------------------------------------------------

/** What reports a stream's text: one of its pieces, or its item's copy of all of it at the start, while it runs, or at its outcome. */
export type Source = readonly ['piece' | Phase, string];
type Phase = 'start' | 'running' | 'final';

export interface Route {
  readonly at: (method: string, params: CodexJsonObject) => CodexAppServerInboundMessage;
  /** The item holding `text` whole on the route's stream. */
  readonly item: (text: string, phase: Phase) => CodexJsonObject;
  readonly piece: (text: string) => readonly [string, CodexJsonObject];
  /** Codex's messages before the item's: the spawn of the subagent that streams it. */
  readonly before?: readonly CodexAppServerInboundMessage[];
  /** Codex's request that opens the item before Codex starts it. */
  readonly approval?: CodexAppServerRequest;
}

/** A status the provider does not know: Codex's `item/completed` with it leaves the item open. */
const running = (phase: Phase): CodexJsonObject => (phase === 'running' ? { status: 'notYetKnown' } : {});
const message = (text: string) => ({ type: 'agentMessage', id: ITEM, text });
const messagePiece = (delta: string) => ['item/agentMessage/delta', { itemId: ITEM, delta }] as const;
const command = (text: string, phase: Phase): CodexJsonObject => ({
  type: 'commandExecution', id: ITEM, command: 'pnpm test', cwd: '/workspace', commandActions: [], aggregatedOutput: text,
  ...(phase === 'final' ? { status: 'completed', exitCode: 0 } : phase === 'start' ? { status: 'inProgress' } : running(phase)),
});
const outputPiece = (delta: string) => ['item/commandExecution/outputDelta', { itemId: ITEM, delta }] as const;
const child = (method: string, params: CodexJsonObject): CodexAppServerInboundMessage =>
  ({ method, params: { threadId: CHILD, turnId: 'turn-child-source', ...params } });
const SPAWN = piece('item/completed', { item: {
  type: 'collabAgentToolCall', id: 'spawn-source', tool: 'spawnAgent', status: 'completed', senderThreadId: AT.threadId,
  receiverThreadIds: [CHILD], agentsStates: { [CHILD]: { status: 'running' } }, prompt: 'Look around.',
} });

export const ROUTES: Readonly<Record<string, Route>> = {
  'assistant text': { at: piece, item: message, piece: messagePiece },
  'plan text': {
    at: piece, item: (text) => ({ type: 'plan', id: ITEM, text }), piece: (delta) => ['item/plan/delta', { itemId: ITEM, delta }],
  },
  'a reasoning summary part': {
    at: piece,
    item: (text) => ({ type: 'reasoning', id: ITEM, summary: [text], content: [] }),
    piece: (delta) => ['item/reasoning/summaryTextDelta', { itemId: ITEM, summaryIndex: 0, delta }],
  },
  'a reasoning content part': {
    at: piece,
    item: (text) => ({ type: 'reasoning', id: ITEM, summary: [], content: [text] }),
    piece: (delta) => ['item/reasoning/textDelta', { itemId: ITEM, contentIndex: 0, delta }],
  },
  "a command's output": { at: piece, item: command, piece: outputPiece },
  "a subagent's assistant text in the parent turn": { at: child, before: [SPAWN], item: message, piece: messagePiece },
  "the output of a command its approval opened": {
    at: piece, item: command, piece: outputPiece,
    approval: { id: 'approval-source', method: 'item/commandExecution/requestApproval', params: { ...AT, itemId: ITEM, reason: 'Run the tests?', availableDecisions: ['accept', 'decline'] } },
  },
};

/** The route's item reported by `sources`, in order, within one turn. */
export function sourcesTurn(route: Route, sources: readonly Source[]): CodexRecordedTurn {
  const messages = sources.map(([kind, text]) => {
    if (kind !== 'piece') {
      const item = route.item(text, kind);
      const method = kind === 'final' || (kind === 'running' && 'status' in item) ? 'item/completed' : 'item/started';
      return route.at(method, { item });
    }
    const [method, params] = route.piece(text);
    return route.at(method, params);
  });
  if (route.approval === undefined) return scriptedTurn([...route.before ?? [], ...messages]);
  return { ...scriptedTurn([...route.before ?? []], false), approval: route.approval, afterApproval: [...messages, turnCompleted(AT.threadId, AT.turnId)] };
}

// ------------------------------------------------------------------------------------------------
//                Baseline
// ------------------------------------------------------------------------------------------------

const ACCEPT: RequestAnswer = (request) => (request.requestKind === 'approval'
  ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId }
  : CANCEL_REQUEST(request)) as AgentRequestResolution;

/**
 * The turn with `KEY` configured, against the same turn with no credential its text holds configured: the
 * application must receive what the baseline received with the placeholder for `KEY`, apart from where streams
 * were cut. A text both runs duplicate passes that comparison, so the planted run's streams are returned too.
 */
export async function againstBaseline(turn: CodexRecordedTurn) {
  const play = (token: string) => replay({ env: { CODEX_ACCESS_TOKEN: token }, turnsByPrompt: { held: turn } },
    async (codex) => (await playTurn(codex, 'held', ACCEPT)).published);
  const [baseline, planted] = await Promise.all([play(UNRELATED), play(KEY)]);
  return {
    problems: differences({ run: baseline, value: KEY }, { run: planted, value: KEY }, { streams: true }).problems,
    deltas: planted.published.filter(isDelta).map((output) => output.event.payload.delta),
    streams: Object.values(streams(planted.published)),
    baselineStreams: Object.values(streams(baseline.published)),
    baselineFinals: finalText(baseline.published),
    finals: finalText(planted.published),
  };
}

function finalText(values: readonly unknown[]): string[] {
  return values.flatMap((value) => {
    const output = value as import('@agen-ai/agent-runtime').AgentProviderOutput;
    return output.kind === 'event' && output.event.type === 'item.completed'
      ? output.event.payload.finalContent?.map(({ text }) => text) ?? [] : [];
  });
}
