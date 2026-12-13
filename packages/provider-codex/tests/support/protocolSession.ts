// ------------------------------------------------------------------------------------------------
//                protocolSession.ts - A scripted session Codex and turn helpers - Dependencies: testing
// ------------------------------------------------------------------------------------------------

import { parseAgentTurnId, type AgentEvent, type AgentTurnInputPart } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerOutboundMessage, CodexJsonObject, CodexJsonRpcId } from '../../src/node/protocol.js';
import { CODEX_RECORDED_USER_AGENT, createScriptedCodexProcess, type ScriptedCodexProcess } from '../../src/testing/index.js';

export interface ProtocolSessionScript {
  readonly threadId: string;
  /** What Codex reports from `initialize`; default the recorded release. */
  readonly userAgent?: string;
  /** Codex's answer to the session's `turn`-th `turn/start`, whose request id is `id`. */
  readonly onTurnStart: (codex: ScriptedCodexProcess, id: CodexJsonRpcId, turn: number) => void;
  /** Every other message the provider writes, such as answers to Codex's requests. */
  readonly onMessage?: (codex: ScriptedCodexProcess, message: CodexAppServerOutboundMessage) => void;
}

/** A session's Codex answers the handshake, configuration and thread open before handing turns to the script. */
export function createProtocolSessionProcess(script: ProtocolSessionScript): ScriptedCodexProcess {
  let turns = 0;
  return createScriptedCodexProcess([], (message, codex) => {
    const request = 'method' in message && 'id' in message ? message : undefined;
    if (request?.method === 'initialize') {
      codex.push({ id: request.id, result: { userAgent: script.userAgent ?? CODEX_RECORDED_USER_AGENT } });
    } else if (request?.method === 'config/read') {
      codex.push({ id: request.id, result: { config: {} } });
    } else if (request?.method === 'configRequirements/read') {
      codex.push({ id: request.id, result: { requirements: null } });
    } else if (request?.method === 'thread/start' || request?.method === 'thread/resume') {
      codex.push({ id: request.id, result: { thread: { id: script.threadId } } });
    } else if (request?.method === 'turn/start') {
      turns += 1;
      script.onTurnStart(codex, request.id, turns);
    } else {
      script.onMessage?.(codex, message);
    }
  });
}

/** Codex accepts `turn/start` as `turnId` and reports the turn started. */
export function startNativeTurn(codex: ScriptedCodexProcess, id: CodexJsonRpcId, threadId: string, turnId: string): void {
  codex.push({ id, result: { turn: { id: turnId, status: 'inProgress' } } });
  codex.push({ method: 'turn/started', params: { threadId, turn: { id: turnId, items: [], status: 'inProgress' } } });
}

export function completeNativeTurn(codex: ScriptedCodexProcess, threadId: string, turnId: string): void {
  codex.push({ method: 'turn/completed', params: { threadId, turn: { id: turnId, items: [], status: 'completed' } } });
}

export function protocolTurn(turnId: string, parts: readonly AgentTurnInputPart[] = [{ type: 'text', text: 'Run the tests.' }]) {
  return { turnId: parseAgentTurnId(turnId), interactionMode: 'default' as const, parts: [...parts] };
}

export function canonicalEvents(outputs: readonly AgentProviderOutput[]): AgentEvent[] {
  return outputs.flatMap((output) => output.kind === 'event' ? [output.event] : []);
}

/** The params of every request the provider sent Codex with `method`, in order. */
export function sentParams(codex: ScriptedCodexProcess, method: string): CodexJsonObject[] {
  return codex.sentMessages.flatMap((message) => 'method' in message && message.method === method ? [message.params ?? {}] : []);
}

/** Streams deliver on later ticks; wait (bounded) until `done` holds. */
export async function waitUntil(done: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${what}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
