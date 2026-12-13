// ------------------------------------------------------------------------------------------------
//                mapperMatrixRun.ts - One session per matrix case: the changed turn, then known turns - Dependencies: matrixInstance
// ------------------------------------------------------------------------------------------------

import { parseAgentTurnId, type AgentEvent, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import { createAgentProviderEvidence, type AgentProviderEvidence } from '@agen-ai/agent-runtime';

import { sanitizeCodexSourcePayload } from '../../src/node/mapperPayloads.js';
import type { CodexAppServerInboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import { CODEX_RECORDED_TURNS, type CodexRecordedTurn } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import type { MatrixInstance } from './matrixInstance.js';
import { readProviderOutputs, settleWithin } from './providerExecutionReader.js';

const RECORDED = CODEX_RECORDED_TURNS['file-change-turn']!;
const fileChangeAt = RECORDED.beforeApproval.findIndex((message) => 'method' in message && message.method === 'item/started'
  && (message.params as { item?: { type?: unknown } }).item?.type === 'fileChange');

const continuationMessages = [...RECORDED.beforeApproval.slice(0, fileChangeAt), RECORDED.afterApproval.at(-1)!];
const continuationItemIds = new Set(continuationMessages.flatMap((message) => {
  const params = (message as { params?: { item?: { id?: unknown }; itemId?: unknown } }).params;
  return [params?.item?.id, params?.itemId].filter((id): id is string => typeof id === 'string');
}));

/** A known turn after the changed one: Codex's user message and streamed answer, then the turn's end, with item ids of its own. */
export const CONTINUATION: CodexRecordedTurn = {
  ...RECORDED,
  approval: undefined,
  beforeApproval: [],
  afterApproval: JSON.parse([...continuationItemIds].reduce(
    (text, id) => text.replaceAll(JSON.stringify(id), JSON.stringify(`${id}-continuation`)),
    JSON.stringify(continuationMessages),
  )) as CodexAppServerInboundMessage[],
};

export interface PlayedMatrixTurn {
  readonly events: readonly AgentEvent[];
  readonly evidence: readonly (AgentProviderEvidence | undefined)[];
  /** Every output and request receipt the application received, and what it saw of the turn's failure. */
  readonly published: readonly unknown[];
  readonly requests: readonly AgentRequest[];
  readonly failure?: unknown;
}

export interface MatrixRun {
  readonly turns: readonly PlayedMatrixTurn[];
  /** What the provider sent back for each Codex server request, by its JSON-RPC id. */
  readonly replies: ReadonlyMap<string, readonly unknown[]>;
  /** Every message the provider wrote to this session's Codex, with the case's own prompt left out. */
  readonly writes: readonly string[];
  /** Every message this session's Codex wrote. */
  readonly received: readonly CodexAppServerInboundMessage[];
  /** The bytes this session's Codex wrote to the provider, with the case's own prompt left out. */
  readonly wire: string;
}

/** An approval answered by its option at `choice`, rotating across the matrix; any other request canceled. */
export function chooseOption(choice: number) {
  return (request: AgentRequest): AgentRequestResolution => request.requestKind === 'approval'
    ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[choice % request.options.length]!.optionId }
    : { requestKind: request.requestKind, requestId: request.requestId, disposition: 'canceled' } as AgentRequestResolution;
}

/** What the application sees of a failed turn: the error's name, message and own fields. */
function failureSeen(failure: unknown): unknown {
  if (!(failure instanceof Error)) return failure;
  return { ...Object.fromEntries(Object.entries(failure)), name: failure.name, message: failure.message };
}

/** Plays each prompt's turn in one session, in order; a turn that fails is recorded and the next one still starts. */
export async function playMatrixCase(
  codex: MatrixInstance,
  prompts: readonly string[],
  answer: (request: AgentRequest) => AgentRequestResolution,
): Promise<MatrixRun> {
  const turns: PlayedMatrixTurn[] = [];
  const session = await codex.instance.adapter.createSession(codexSessionInput(codex, {
    sessionId: `codex-matrix-${prompts[0]!.replace(/[^a-z0-9-]/gi, '-').slice(-60)}`,
  }));
  try {
    for (const [index, prompt] of prompts.entries()) {
      const played = { events: [] as AgentEvent[], evidence: [] as (AgentProviderEvidence | undefined)[], published: [] as unknown[], requests: [] as AgentRequest[] };
      turns.push(played);
      try {
        await settleWithin(play(session, `codex-matrix-turn-${index}`, prompt, answer, played), `the matrix turn ${prompt} to end`, 30_000);
      } catch (failure) {
        turns[index] = { ...played, published: [...played.published, failureSeen(failure)], failure };
      }
    }
  } finally {
    await session.close({ reason: 'other' });
  }
  const process = sessionProcess(codex, prompts[0]!);
  const sent = process?.codex.sentMessages ?? [];
  const replies = new Map<string, unknown[]>();
  for (const message of sent) if ('id' in message && !('method' in message)) replies.set(String(message.id), [...replies.get(String(message.id)) ?? [], message]);
  const prompt = JSON.stringify(prompts[0]!).slice(1, -1);
  return {
    turns,
    replies,
    writes: sent.map((message) => JSON.stringify(message).replaceAll(prompt, '{{prompt}}')),
    received: process?.received ?? [],
    wire: (process?.wire ?? []).join('').replaceAll(prompt, '{{prompt}}'),
  };
}

async function play(
  session: Awaited<ReturnType<MatrixInstance['instance']['adapter']['createSession']>>,
  turnId: string,
  prompt: string,
  answer: (request: AgentRequest) => AgentRequestResolution,
  played: { events: AgentEvent[]; evidence: (AgentProviderEvidence | undefined)[]; published: unknown[]; requests: AgentRequest[] },
): Promise<void> {
  const execution = session.startTurn({ turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: prompt }] });
  let answered = 0;
  for (let waiting = true; waiting;) {
    waiting = false;
    for await (const output of readProviderOutputs(execution.outputs)) {
      played.published.push(output);
      if (output.kind !== 'event') continue;
      played.events.push(output.event);
      played.evidence.push(output.evidence);
      if (output.event.type === 'request.opened') played.requests.push(output.event.payload.request);
      if (output.event.type === 'turn.state_changed' && output.event.payload.state === 'waiting_for_request') waiting = true;
    }
    for (const request of waiting ? played.requests.slice(answered) : []) {
      answered += 1;
      played.published.push(await execution.resolveRequest({ resolution: answer(request) }));
    }
  }
}

function sessionProcess(codex: MatrixInstance, prompt: string) {
  const started = (message: unknown) => {
    const sent = message as { method?: string; params?: { input?: { text?: string }[] } };
    return sent.method === 'turn/start' && sent.params?.input?.some((part) => part.text === prompt) === true;
  };
  return codex.processes.find((candidate) => candidate.codex.sentMessages.some(started));
}

/** The evidence data an event of this message carries, to tell which published events the message produced. */
export function evidenceOf(message: CodexAppServerInboundMessage): string {
  const { method, params } = message as { method: string; params?: CodexJsonObject };
  return JSON.stringify(createAgentProviderEvidence({ category: 'provider_event', source: method, data: sanitizeCodexSourcePayload(method, params ?? {}) }).data);
}
