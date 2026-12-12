// ------------------------------------------------------------------------------------------------
//                cutPointPlay.ts - A recorded Codex turn cut after any native event and ended by any exit, through the public driver - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';

import { parseAgentTurnId, type AgentRequest, type AgentRequestId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, MaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import { placeRecordedTurn, type CodexRecordedTurn, type ScriptedCodexProcess } from '../../src/testing/index.js';
import { codexSessionInput } from './codexHarness.js';
import type { PlantingInstance } from './displayPlanting.js';
import { CANCEL_REQUEST } from './plantedTurns.js';
import { providerOutputIterator, settleWithin, waitUntil } from './providerExecutionReader.js';

/**
 * `crash`: Codex's process exits; `cancel`: the application aborts the turn's signal, which ends its reader there;
 * `interrupt`: the application interrupts and Codex ends the turn as interrupted; `close`: the application closes the
 * session; `end`: Codex completes the turn.
 */
export type ExitKind = 'crash' | 'cancel' | 'interrupt' | 'close' | 'end';
export const EXIT_KINDS: readonly ExitKind[] = ['crash', 'cancel', 'interrupt', 'close', 'end'];

type Inbound = CodexAppServerInboundMessage;
const STDOUT_FENCE = '\t \t\n';

const params = (message: Inbound): CodexJsonObject => ('params' in message ? message.params ?? {} : {}) as CodexJsonObject;
const methodOf = (message: Inbound) => ('method' in message ? message.method : undefined);

/** What Codex sends in a recorded turn, in its order, the request it waits on among them. */
export function nativeMessages(turn: CodexRecordedTurn): readonly Inbound[] {
  return [...turn.beforeApproval, ...(turn.approval ? [turn.approval as Inbound] : []), ...turn.afterApproval];
}

/** Whether `message` is the main thread's own turn boundary. */
export function isTurnBoundary(message: Inbound, method: 'turn/started' | 'turn/completed', threadId: string): boolean {
  return methodOf(message) === method && params(message).threadId === threadId;
}

export interface CutScript {
  /** Settles once the scripted process delivered the cut to the stdout reader. */
  readonly delivered: Promise<void>;
  /** The messages Codex wrote for the turn, placed in the session: the recording up to the cut, then the exit's. */
  readonly native: () => readonly Inbound[];
  readonly threadId: () => string;
  readonly react: (message: CodexAppServerOutboundMessage, codex: ScriptedCodexProcess) => readonly Inbound[] | undefined;
}

/**
 * Codex playing `turn` to its `cut`-th message: everything before its request at once, the rest after the
 * application's answer. Its own exits follow the cut: the process ends (`crash`), or it completes the turn
 * (`end`); its answer to an interrupt ends the turn as interrupted. Codex starts a turn before it ends one.
 */
export function cutScript(turn: CodexRecordedTurn, cut: number, exit: ExitKind): CutScript {
  const approvalAt = turn.approval ? turn.beforeApproval.length : -1;
  let placed: readonly Inbound[] = [];
  let threadId = '';
  let sent = 0;
  const written: Inbound[] = [];
  let deliver!: () => void;
  const delivered = new Promise<void>((resolve) => { deliver = resolve; });
  const write = (codex: ScriptedCodexProcess, message: Inbound) => { written.push(message); codex.push(message); };
  const boundary = (status: string): Inbound[] => {
    if (written.some((message) => isTurnBoundary(message, 'turn/completed', threadId))) return [];
    const turnOf = (state: string) => ({ threadId, turn: { id: turn.turnId, items: [], status: state, error: null } });
    return [
      ...written.some((message) => isTurnBoundary(message, 'turn/started', threadId)) ? [] : [{ method: 'turn/started', params: turnOf('inProgress') } as Inbound],
      { method: 'turn/completed', params: turnOf(status) } as Inbound,
    ];
  };
  const until = (codex: ScriptedCodexProcess, end: number) => {
    for (; sent < end; sent += 1) write(codex, placed[sent]!);
    if (sent < cut) return;
    if (exit === 'end') for (const message of boundary('completed')) write(codex, message);
    if (exit === 'crash') codex.exit(1);
    if (exit !== 'end' && exit !== 'crash') {
      // The test peer can defer stdout until after writing a reply. A blank line fences those actual writes.
      const stdout = codex.process.stdout;
      const fence = (chunk: Buffer | string) => {
        if (chunk.toString() !== STDOUT_FENCE) return;
        stdout.off('data', fence);
        deliver();
      };
      stdout.on('data', fence);
      codex.writeStdout(STDOUT_FENCE);
      return;
    }
    deliver();
  };
  return {
    delivered,
    native: () => written,
    threadId: () => threadId,
    react(message, codex) {
      if ('method' in message && 'id' in message) {
        const request = (message.params ?? {}) as CodexJsonObject;
        if (message.method === 'turn/start') {
          threadId = String(request.threadId);
          placed = nativeMessages(placeRecordedTurn(turn, { threadId, workingDirectory: String(request.cwd) }));
          codex.push({ id: message.id, result: { turn: { id: turn.turnId, items: [], status: 'inProgress' } } } as Inbound);
          until(codex, approvalAt >= 0 && cut > approvalAt ? approvalAt + 1 : cut);
          return [];
        }
        if (message.method === 'turn/interrupt') {
          const ending = boundary('interrupted');
          written.push(...ending);
          return [{ id: message.id, result: {} } as Inbound, ...ending];
        }
        return undefined;
      }
      if (!('method' in message) && approvalAt >= 0 && sent === approvalAt + 1 && message.id === turn.approval!.id) {
        until(codex, cut);
        return [];
      }
      return undefined;
    },
  };
}

// ------------------------------------------------------------------------------------------------
//                The Application's Side
// ------------------------------------------------------------------------------------------------

export interface CutRun {
  /** Everything the turn published, in order, and what its outputs ended with: nothing, or an error. */
  readonly outputs: readonly AgentProviderOutput[];
  readonly error?: unknown;
  readonly native: readonly Inbound[];
  readonly threadId: string;
  readonly answered?: AgentRequestId;
  /** After a cancel, how many outputs the reader received once its signal was aborted. */
  readonly afterCancel?: number;
}

const opened = (outputs: readonly AgentProviderOutput[]): AgentRequest | undefined => outputs.flatMap((output) =>
  output.kind === 'event' && output.event.type === 'request.opened' ? [output.event.payload.request] : []).at(-1);

/**
 * Opens a session and plays the turn `script` sends: the application reads everything, answers the request
 * when the cut lies past it, and then exits as `exit` says; Codex's own exits need nothing from it.
 */
export async function playCut(codex: PlantingInstance<MaterializedAgentProviderInstance>, script: CutScript, turn: CodexRecordedTurn, cut: number, exit: ExitKind, index: number): Promise<CutRun> {
  const { sessionId, configuration, workingDirectory } = codexSessionInput(codex, { sessionId: `codex-cut-${index}` });
  const session = await codex.instance.adapter.createSession({
    sessionId, configuration, workingDirectory, onBindingCreated: () => undefined,
  });
  const turnId = parseAgentTurnId(`codex-cut-turn-${index}`);
  const cancel = new AbortController();
  const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Cut here.' }], signal: cancel.signal });
  const outputs: AgentProviderOutput[] = [];
  const iterator = providerOutputIterator(execution.outputs);
  const reading = (async () => {
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) outputs.push(next.value);
    return undefined;
  })().then((value) => ({ value }), (error: unknown) => ({ error }));
  let answered: AgentRequestId | undefined;
  try {
    if (turn.approval && cut > turn.beforeApproval.length + 1) {
      await waitUntil(() => opened(outputs) !== undefined, `the request before cut ${cut}`);
      const request = opened(outputs)!;
      const receipt = await execution.resolveRequest({ resolution: CANCEL_REQUEST(request) });
      if (receipt.status === 'delivered') answered = request.requestId;
    }
    await settleWithin(script.delivered, `Codex to deliver the turn up to cut ${cut}`);
    // What Codex sends once the application stopped reading (its end of the turn the cancel interrupts) reaches nobody.
    const received = [...script.native()];
    if (exit === 'interrupt' && !received.some((message) => isTurnBoundary(message, 'turn/completed', script.threadId()))) {
      assert.equal(session.interruption.kind, 'supported');
      const interrupted = await settleWithin(session.interruption.interruptTurn({ turnId, reason: 'user_requested' }), 'the explicit interrupt receipt');
      assert.equal(interrupted.status, 'accepted');
    }
    if (exit === 'cancel') cancel.abort('user_canceled');
    const atCancel = outputs.length;
    if (exit === 'close') await settleWithin(session.close({ reason: 'other' }), 'the session to close');
    const ended = await settleWithin(reading, `the outputs to end after cut ${cut} and ${exit}`);
    return {
      outputs, answered, ...('error' in ended ? { error: ended.error } : {}),
      native: exit === 'cancel' || exit === 'close' ? received : script.native(), threadId: script.threadId(),
      ...(exit === 'cancel' ? { afterCancel: outputs.length - atCancel } : {}),
    };
  } finally {
    await session.close({ reason: 'other' });
  }
}
