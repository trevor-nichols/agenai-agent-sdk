// ------------------------------------------------------------------------------------------------
//                verificationPeer.ts - Independent native observations and reply ordering - Dependencies: scripted Codex
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import assert from 'node:assert/strict';

import type { CodexAppServerProcessSpawner, CodexAppServerPurpose } from '../../src/node/processTransport.js';
import {
  codexRecord, isCodexAppServerRequest, isCodexAppServerResponse,
  type CodexAppServerInboundMessage, type CodexAppServerSuccessResponse, type CodexJsonObject,
} from '../../src/node/protocol.js';
import {
  CODEX_EFFECTIVE_CONFIGURATION, createCodexScriptResponder, createCodexScriptState, createScriptedCodexProcess, type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import type { CodexRecordedAnswer } from './recordedAppServer.js';

interface Call {
  readonly purpose: CodexAppServerPurpose;
  /** Process index within this purpose, from zero, and invocation of this method on it, from one. */
  readonly index: number;
  readonly count: number;
}

interface Turn {
  readonly beforeReceipt?: readonly CodexAppServerInboundMessage[];
  readonly receiptAfter?: Promise<void>;
  readonly afterReceipt?: readonly CodexAppServerInboundMessage[];
  readonly terminalAfter?: Promise<void>;
  readonly status?: 'completed' | 'interrupted' | 'failed';
}

type Read = (call: Call & { params: CodexJsonObject; codexHome?: string }) => Answer | undefined;
type Answer = CodexRecordedAnswer & {
  readonly before?: readonly CodexAppServerInboundMessage[];
  readonly after?: Promise<void>;
};

interface Schedule {
  /** History reads always go to the shared recording, even when active reads are held. */
  readonly reads?: Readonly<Record<string, Read | undefined>>;
  readonly opening?: CodexJsonObject;
  readonly openingAfter?: Promise<void>;
  readonly startedThread?: CodexJsonObject;
  readonly resumedThread?: CodexJsonObject;
  readonly beforeOpening?: (method: string, threadId: string) => readonly CodexAppServerInboundMessage[];
  /** Intentionally no access to the requested pair. */
  readonly turn?: (call: Call & { threadId: string; turnId: string }) => Turn;
}

interface PeerProcess {
  readonly purpose: CodexAppServerPurpose;
  readonly scripted: ScriptedCodexProcess;
  readonly received: readonly CodexAppServerInboundMessage[];
  readonly closed: () => boolean;
}

export function verificationAccount(userId: string | null, workspace: string | null) {
  return {
    account: { type: 'chatgpt', email: null, planType: 'plus', workspaceName: null }, userId, requiresOpenaiAuth: true,
    workspaceRouting: workspace === null ? null : {
      chatgptAccountId: workspace, backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT',
    },
  };
}

/** A complete two-page menu with a synthetic cursor. Unknown cursors must never restart it. */
export const verificationModels: Read = ({ params }) => {
  const models = CODEX_EFFECTIVE_CONFIGURATION.modelList.data;
  switch (params.cursor) {
    case undefined:
    case null: return { result: { data: models.slice(0, 1), nextCursor: 'next' } };
    case 'next': return { result: { data: models.slice(1), nextCursor: null } };
    default: return { error: { code: -32602, message: 'Invalid model cursor' } };
  }
};

/** Delay the native answer without blocking subsequent writes on the stdin pipe. */
function deliver(after: Promise<void> | undefined, send: () => void) {
  if (after) void after.then(send);
  else send();
}

function playTurn(
  threadId: string, turn: { id: string; status: string }, receipt: CodexAppServerSuccessResponse,
  plan: Turn = {}, send: (frame: CodexAppServerInboundMessage) => void,
) {
  turn.status = 'inProgress';
  for (const event of plan.beforeReceipt ?? []) send(event);
  deliver(plan.receiptAfter, () => {
    send(receipt);
    send({ method: 'turn/started', params: { threadId, turn: codexRecord(receipt.result).turn! } });
    for (const event of plan.afterReceipt ?? []) send(event);
    deliver(plan.terminalAfter, () => {
      if (turn.status !== 'inProgress') return; // A native interrupt already settled it.
      turn.status = plan.status ?? 'completed';
      send({ method: 'turn/completed', params: { threadId, turn: { ...turn, items: [] } } });
    });
  });
}

export function createVerificationPeer(schedule: Schedule = {}) {
  const state = createCodexScriptState();
  const processes: PeerProcess[] = [];
  function codex(purpose: CodexAppServerPurpose, cwd?: string, codexHome?: string) {
    const index = processes.filter((child) => child.purpose === purpose).length;
    const counts = new Map<string, number>();
    const received: CodexAppServerInboundMessage[] = [];
    const respond = createCodexScriptResponder({
      turns: [{ threadId: 'thread', turnId: 'native', beforeApproval: [], afterApproval: [] }],
    }, state);
    let closed = false;
    const scripted = createScriptedCodexProcess([], (message, child) => {
      const send = (frame: CodexAppServerInboundMessage) => {
        if (closed || child.killed()) return;
        received.push(frame);
        child.push(frame);
      };
      if (!isCodexAppServerRequest(message)) return;
      const { method, id, params = {} } = message;
      const count = (counts.get(method) ?? 0) + 1;
      counts.set(method, count);
      const call = { purpose, index, count };
      const history = method === 'thread/read' && params.includeTurns === true;
      const read = !history && schedule.reads && Object.hasOwn(schedule.reads, method) ? schedule.reads[method] : undefined;
      const override = read?.({ ...call, params, codexHome });
      if (override) {
        const { before, after, ...answer } = override;
        for (const frame of before ?? []) send(frame);
        deliver(after, () => send({ id, ...answer }));
        return;
      }

      const replies = respond(message);
      const first = replies[0];
      if (first && 'result' in first) {
        if (method === 'initialize' && codexHome) {
          send({ id, result: { ...codexRecord(first.result), codexHome } });
          return;
        }
        if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork' || method === 'thread/read') {
          const result = codexRecord(first.result);
          const metadata: CodexJsonObject = cwd ? { modelProvider: 'openai', cwd } : {};
          const thread = { ...codexRecord(result.thread), ...metadata,
            ...(method === 'thread/start' && schedule.startedThread),
            ...(method === 'thread/resume' && schedule.resumedThread) };
          const opening = method === 'thread/read' ? {} : { ...metadata, ...schedule.opening };
          if (method !== 'thread/read' && typeof thread.id === 'string') {
            for (const frame of schedule.beforeOpening?.(method, thread.id) ?? []) send(frame);
          }
          deliver(method === 'thread/start' ? schedule.openingAfter : undefined,
            () => send({ id, result: { ...result, thread, ...opening } }));
          return;
        }
        if (method === 'turn/start') {
          const threadId = String(params.threadId);
          const turn = state.threads.get(threadId)?.turns.at(-1);
          assert.ok(turn, 'Expected the native thread to own the recorded turn');
          playTurn(threadId, turn, first, schedule.turn?.({ ...call, threadId, turnId: turn.id }), send);
          return;
        }
      }
      for (const reply of replies) send(reply);
    });
    scripted.process.once('close', () => { closed = true; });
    processes.push({ purpose, scripted, received, closed: () => closed });
    return scripted;
  }

  const spawn: CodexAppServerProcessSpawner = (_command, _args, { purpose, cwd, env }) => codex(purpose, cwd, env?.CODEX_HOME).process;
  return {
    codex: (purpose: CodexAppServerPurpose) => codex(purpose), spawn, processes,
    writes: (method: string) => processes.flatMap(({ scripted }) =>
      scripted.sentMessages.filter(isCodexAppServerRequest).filter((request) => request.method === method)),
    receipts: (method: string) => processes.flatMap(({ scripted, received }) => {
      const requests = scripted.sentMessages.filter(isCodexAppServerRequest);
      return received.filter(isCodexAppServerResponse).filter((response) =>
        requests.some((request) => request.id === response.id && request.method === method));
    }),
    assertClosed() {
      for (const child of processes) assert.ok(child.closed(), `Unclosed ${child.purpose} process`);
    },
  };
}
