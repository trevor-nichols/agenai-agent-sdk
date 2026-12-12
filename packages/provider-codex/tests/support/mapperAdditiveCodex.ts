// ------------------------------------------------------------------------------------------------
//                mapperAdditiveCodex.ts - One Codex session across every native path, as any Codex version may shape it - Dependencies: driver, testing, providerExecutionReader
// ------------------------------------------------------------------------------------------------

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  parseAgentApprovalOptionId,
  parseAgentInstanceId,
  parseAgentOperationId,
  parseAgentOperationInvocationId,
  parseAgentProviderKey,
  parseAgentTurnId,
  type AgentEvent,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';

import { createCodexProviderDriver } from '../../src/node/index.js';
import { CODEX_COMPACT_CONTEXT_OPERATION_ID } from '../../src/node/interactionCatalog.js';
import type { CodexAppServerInboundMessage, CodexAppServerOutboundMessage, CodexJsonObject } from '../../src/node/protocol.js';
import {
  createCodexScriptResponder,
  createCodexScriptState,
  createScriptedCodexProcess,
  type CodexRecordedTurn,
  type ScriptedCodexProcess,
} from '../../src/testing/index.js';
import { CODEX_TEST_BINARY, codexSessionInput } from './codexHarness.js';
import { readEventsUntil, readOutputsEnd, settleWithin } from './providerExecutionReader.js';

// ------------------------------------------------------------------------------------------------
//                Fields A Newer Codex Adds
// ------------------------------------------------------------------------------------------------

export const NEWER_CODEX_FIELD = Object.freeze({ addedByNewerCodex: { since: '9.0.0' } });

/** Objects Codex nests in its messages whose fields the provider reads. */
const NATIVE_OBJECTS = ['item', 'turn', 'thread', 'error', 'account', 'run', 'tokenUsage'] as const;

const isObject = (value: unknown): value is CodexJsonObject =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function withAddedField(value: unknown): unknown {
  if (!isObject(value)) return value;
  const next: Record<string, unknown> = { ...value, ...NEWER_CODEX_FIELD };
  for (const key of NATIVE_OBJECTS) if (isObject(value[key])) next[key] = { ...value[key], ...NEWER_CODEX_FIELD };
  if (Array.isArray(value.data)) next.data = value.data.map((entry) => isObject(entry) ? { ...entry, ...NEWER_CODEX_FIELD } : entry);
  return next;
}

/** A notification kind this provider has never seen, outside any turn and inside one. */
function newerCodexNotification(after: CodexAppServerInboundMessage): readonly CodexAppServerInboundMessage[] {
  if ('result' in after && isObject(after.result) && typeof after.result.userAgent === 'string') {
    return [{ method: 'account/futureEntitlements/updated', params: { entitlements: ['future'] } }];
  }
  if (!('method' in after) || after.method !== 'turn/started') return [];
  return [{ method: 'turn/futureProgress', params: { ...after.params, progress: { completedSteps: 1 } } }];
}

/**
 * The message as a newer Codex sends it: an unknown field on the message, its params or result, and the
 * objects in them; followed, after `initialize` and `turn/started`, by a notification kind no provider knows.
 */
export function newerCodexMessages(message: CodexAppServerInboundMessage): readonly CodexAppServerInboundMessage[] {
  return [{
    ...message,
    ...NEWER_CODEX_FIELD,
    ...('params' in message ? { params: withAddedField(message.params) } : {}),
    ...('result' in message ? { result: withAddedField(message.result) } : {}),
    ...('error' in message ? { error: { ...message.error, ...NEWER_CODEX_FIELD } } : {}),
  } as CodexAppServerInboundMessage, ...newerCodexNotification(message)];
}

// ------------------------------------------------------------------------------------------------
//                The Session
// ------------------------------------------------------------------------------------------------

const THREAD = 'thread-additive';
const TURN = 'turn-additive';
const at = { threadId: THREAD, turnId: TURN };
const note = (method: string, params: CodexJsonObject) => ({ method, params: { ...at, ...params } }) as CodexAppServerInboundMessage;
const command = { type: 'commandExecution', id: 'command-1', command: 'pnpm test', cwd: '/workspace', status: 'inProgress', commandActions: [] };

/** Items, a retry Codex reports while it keeps working, and a command approval; the turn ends after a steer. */
const ADDITIVE_TURN: CodexRecordedTurn = {
  threadId: THREAD,
  turnId: TURN,
  beforeApproval: [
    note('turn/started', { turn: { id: TURN, items: [], status: 'inProgress' } }),
    note('item/started', { item: { type: 'agentMessage', id: 'message-1', text: '' } }),
    note('item/agentMessage/delta', { itemId: 'message-1', delta: 'Running the tests.' }),
    note('item/completed', { item: { type: 'agentMessage', id: 'message-1', text: 'Running the tests.' } }),
    note('error', { willRetry: true, error: { message: 'Codex is busy; retrying.', codexErrorInfo: 'serverOverloaded', additionalDetails: null } }),
    note('item/started', { item: command }),
  ],
  approval: { id: 'approval-1', method: 'item/commandExecution/requestApproval', params: {
    ...at, itemId: 'command-1', startedAtMs: 1_789_000_000_700, reason: 'Run the test suite?', command: 'pnpm test', cwd: '/workspace',
  } },
  afterApproval: [note('item/completed', { item: { ...command, status: 'completed', exitCode: 0, durationMs: 1_200 } })],
};

/** Codex finishes the steered turn once it accepted the steer. */
function steeredTurnCompletion(message: CodexAppServerOutboundMessage): readonly CodexAppServerInboundMessage[] {
  if (!('method' in message) || message.method !== 'turn/steer') return [];
  const { threadId, expectedTurnId } = message.params ?? {};
  return [{ method: 'turn/completed', params: { threadId: threadId!, turn: { id: expectedTurnId!, items: [], status: 'completed' } } }];
}

export interface CodexSessionOutcome {
  readonly events: readonly AgentEvent[];
  readonly steering: unknown;
  readonly receipt: unknown;
  readonly compaction: unknown;
  /** The provider's replies to Codex's requests, exactly as written. */
  readonly replies: readonly CodexAppServerOutboundMessage[];
  /** Every method the provider called, in each process's order. */
  readonly calls: readonly (readonly string[])[];
}

/**
 * Through the public driver, an instance signed in with an API key opens a session with an extra skill
 * root, runs a turn that retries, asks for an approval and is steered while it waits, then compacts.
 * Every message Codex writes, in every process, passes through `shape` first.
 */
export async function runCodexSession(
  shape: (message: CodexAppServerInboundMessage) => readonly CodexAppServerInboundMessage[],
): Promise<CodexSessionOutcome> {
  const workingDirectory = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-additive-')));
  const skillRoot = await realpath(await mkdtemp(join(tmpdir(), 'codex-provider-additive-skills-')));
  const processes: ScriptedCodexProcess[] = [];
  const probeState = createCodexScriptState();
  const sessionState = createCodexScriptState();
  const driver = createCodexProviderDriver({
    now: () => new Date('2026-11-19T12:00:00.000Z'),
    additionalSkillRoots: async () => [skillRoot],
    spawn(_command, _args, options) {
      const probe = options.purpose === 'probe';
      const respond = createCodexScriptResponder(probe ? {} : { turns: [ADDITIVE_TURN] }, probe ? probeState : sessionState);
      const codex = createScriptedCodexProcess([], (message, process) => {
        for (const answer of [...respond(message), ...steeredTurnCompletion(message)]) {
          // The approval preview preserves Codex's cwd, so give both replays the same native path.
          const native = 'method' in answer && answer.method === 'item/commandExecution/requestApproval'
            ? { ...answer, params: { ...answer.params, cwd: '/opt/codex-test/pkg' } } : answer;
          for (const sent of shape(native)) process.push(sent);
        }
      });
      processes.push(codex);
      return codex.process;
    },
  });
  const instanceId = parseAgentInstanceId('codex-additive');
  const registry = await createAgentProviderRegistry({ drivers: [driver], definitions: [{
    providerKey: parseAgentProviderKey('codex'),
    instanceId,
    driverConfiguration: {
      binaryPath: CODEX_TEST_BINARY, catalogWorkingDirectory: workingDirectory, credentials: { apiKey: 'sk-synthetic-additive-0000' },
    },
  }] });
  try {
    const session = await registry.requireInstance(instanceId).adapter.createSession(codexSessionInput({ workingDirectory }));
    const turnId = parseAgentTurnId('codex-additive-turn');
    const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Run the tests.' }] });
    const events = await readEventsUntil(execution.outputs, (event) => event.type === 'request.opened', 'the approval');
    const opened = events.at(-1);
    if (opened?.type !== 'request.opened' || session.steering.kind !== 'supported') throw new Error('Codex never asked, or cannot be steered.');
    const receipt = await settleWithin(execution.resolveRequest({ resolution: {
      requestKind: 'approval', requestId: opened.payload.request.requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId('accept'),
    } }), 'the approval receipt');
    events.push(...await readEventsUntil(execution.outputs, (event) => event.type === 'item.completed', 'the approved command'));
    const steering = await settleWithin(session.steering.steerTurn({ turnId, parts: [{ type: 'text', text: 'Only the unit tests.' }] }), 'the steering receipt');
    events.push(...await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the turn to complete'));
    await readOutputsEnd(execution.outputs);
    if (session.operations.kind !== 'supported') throw new Error('Codex operations are required.');
    const compacted: AgentEvent[] = [];
    const compaction = await settleWithin(session.operations.invokeOperation({
      invocation: {
        invocationId: parseAgentOperationInvocationId('codex-additive-compaction'),
        operationId: parseAgentOperationId(CODEX_COMPACT_CONTEXT_OPERATION_ID), expectedRevision: 1, values: [],
      },
      observationTurnId: parseAgentTurnId('codex-additive-compaction'),
      onOutput: (output) => { if (output.kind === 'event' && output.event.type !== 'usage.observed') compacted.push(output.event); },
    }), 'the compaction');
    await session.close({ reason: 'other' });
    return {
      events: [...events, ...compacted],
      steering,
      receipt,
      compaction,
      replies: processes.flatMap((codex) => codex.sentMessages.filter((message) => !('method' in message))),
      calls: processes.map((codex) => codex.sentMessages.flatMap((message) => 'method' in message ? [message.method] : [])),
    };
  } finally {
    await registry.dispose();
    await rm(workingDirectory, { recursive: true, force: true });
    await rm(skillRoot, { recursive: true, force: true });
  }
}
