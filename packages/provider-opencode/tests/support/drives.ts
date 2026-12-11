// ------------------------------------------------------------------------------------------------
//                drives.ts - Each recording driven through the public driver, and what the application sees - Node test support
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId, type AgentRequest,
  type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession, AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';

import type { OpenCodeRecording } from '../../src/testing/index.js';
import { openCodeTurn } from './harness.js';

/** Everything a drive saw: the outputs in order, then what each answer and operation returned. */
export interface DriveRecord {
  readonly outputs: AgentProviderOutput[];
  readonly results: string[];
}

export type OpenSession = (selections?: readonly Readonly<{ key: string; optionId: string }>[]) => Promise<AgentProviderSession>;
export type Drive = (open: OpenSession, record: DriveRecord) => Promise<AgentProviderSession>;

/** Approvals get OpenCode's `once`; questions their first choice, yes, or `ok`. */
export function answerRequest(request: AgentRequest): AgentRequestResolution {
  if (request.requestKind === 'approval') return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never };
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map((field) =>
    field.kind === 'single_select' ? { fieldId: field.fieldId, kind: 'single_select' as const, value: field.options[0]!.value }
      : field.kind === 'boolean' ? { fieldId: field.fieldId, kind: 'boolean' as const, value: true }
        : { fieldId: field.fieldId, kind: 'text' as const, value: 'ok' }) };
}

type OnOutput = (output: AgentProviderOutput, interrupt: () => Promise<string>) => Promise<boolean>;

/** One turn to its end, answering what it opens unless `onOutput` handles the output itself. */
async function turn(session: AgentProviderSession, input: AgentProviderStartTurnInput, record: DriveRecord, onOutput?: OnOutput): Promise<void> {
  const execution = session.startTurn(input);
  const interrupt = async () => session.interruption.kind !== 'supported' ? 'unsupported'
    : (await session.interruption.interruptTurn({ turnId: execution.turnId, reason: 'user_requested' })).status;
  for await (const output of execution.outputs) {
    record.outputs.push(output);
    if (await onOutput?.(output, interrupt)) continue;
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    const result = await execution.resolveRequest({ resolution: answerRequest(output.event.payload.request) });
    record.results.push(`answer ${result.status}`);
  }
}

async function select(session: AgentProviderSession, key: string, optionId: string): Promise<void> {
  assert.equal(session.configuration.kind, 'selectable');
  if (session.configuration.kind !== 'selectable') return;
  assert.equal((await session.configuration.applyConfigurationSelection({ selection: {
    key, expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId } } })).status, 'completed');
}

const oneTurn = (mode: 'default' | 'plan' = 'default'): Drive => async (open, record) => {
  const session = await open();
  await turn(session, openCodeTurn('Work', '1', mode), record);
  return session;
};

/** Each recording driven as its own tests drive it. */
export const DRIVES: Readonly<Record<OpenCodeRecording, Drive>> = {
  'native-turn': oneTurn(),
  'todos-mcp-question-subagent': oneTurn(),
  'plan-agent': oneTurn('plan'),
  'image-and-skill': async (open, record) => {
    const session = await open();
    for (const id of ['1', '2']) await turn(session, openCodeTurn('Work', id), record);
    return session;
  },
  'model-variant': async (open, record) => {
    const session = await open([{ key: 'model', optionId: 'openai/gpt-6.2-sol' }, { key: 'variant', optionId: 'low' }]);
    await turn(session, openCodeTurn('Say hi', '1'), record);
    await select(session, 'variant', 'opencode-default');
    await turn(session, openCodeTurn('Reply with OK', '2'), record);
    return session;
  },
  'execution-failures': async (open, record) => {
    const session = await open([{ key: 'agent', optionId: 'no-such-agent' }]);
    await turn(session, openCodeTurn('Say hi', '1'), record);
    await select(session, 'agent', 'build');
    await turn(session, openCodeTurn('Say hi', '2'), record);
    return session;
  },
  'nested-subagents-interrupt': async (open, record) => {
    const session = await open();
    let asks = 0;
    // The recording was interrupted at OpenCode's third permission ask, whether that ask opened or was refused.
    await turn(session, openCodeTurn('Delegate'), record, async (output, interrupt) => {
      if (output.kind !== 'event') return false;
      const { event } = output;
      const asked = (event.type === 'request.opened' && event.payload.request.requestKind === 'approval')
        || (event.type === 'runtime.warning' && event.payload.code === 'opencode_request_unreadable');
      if (!asked || (asks += 1) < 3) return false;
      record.results.push(`interrupt ${await interrupt()}`);
      return true;
    });
    return session;
  },
  compaction: async (open, record) => {
    const session = await open();
    assert.equal(session.operations.kind, 'supported');
    if (session.operations.kind !== 'supported') return session;
    const result = await session.operations.invokeOperation({
      invocation: { invocationId: parseAgentOperationInvocationId('compact-1'), operationId: parseAgentOperationId('compact-session'), expectedRevision: 1, values: [] },
      observationTurnId: parseAgentTurnId('compact-observation'), onOutput: (output) => { record.outputs.push(output); },
    });
    record.results.push(`operation ${result.status}`);
    return session;
  },
};

/** Runs a drive, failing instead of waiting out a turn that never ends; returns what it saw and its last session. */
export async function drive(name: OpenCodeRecording, open: OpenSession, limitMs = 20_000): Promise<Readonly<{
  record: DriveRecord;
  session: AgentProviderSession;
}>> {
  const record: DriveRecord = { outputs: [], results: [] };
  const timeout = new AbortController();
  try {
    const session = await Promise.race([DRIVES[name](open, record), delay(limitMs, undefined, { signal: timeout.signal })
      .then(() => assert.fail(`${name} did not finish within ${limitMs} ms`))]);
    return { record, session };
  } finally {
    timeout.abort();
  }
}

const short = (text: string) => `${text.length}:${text.slice(0, 32).replaceAll('\n', '⏎')}`;

/**
 * What the application saw, per stream. Requests (prompt and options, or their withdrawal), plans, warnings, collaboration
 * states, turn outcomes and what answers and operations returned keep their order; items, whose ends interleave with
 * request replies, are a sorted multiset of kind, status and text, file changes or compaction trigger.
 */
export interface Facts {
  readonly requests: readonly string[];
  readonly items: readonly string[];
  readonly plans: readonly string[];
  readonly warnings: readonly string[];
  readonly nodes: readonly string[];
  readonly outcomes: readonly string[];
}

export function facts(record: DriveRecord): Facts {
  const texts = new Map<string, string>();
  const lines: Record<keyof Facts, string[]> = { requests: [], items: [], plans: [], warnings: [], nodes: [], outcomes: [] };
  for (const output of record.outputs) {
    if (output.kind === 'artifact') lines.outcomes.push(`artifact ${output.candidate.descriptor.displayName}`);
    if (output.kind !== 'event') continue;
    const { event } = output;
    if (event.type === 'request.opened') {
      const request = event.payload.request;
      lines.requests.push(request.requestKind === 'approval' ? `approval ${request.prompt} [${request.options.map((option) => option.optionId).join(' ')}]`
        : `${request.requestKind} ${request.prompt} [${request.requestKind === 'elicitation' ? request.fields.map((field) => `${field.kind}:${field.label}`).join(' ') : ''}]`);
    } else if (event.type === 'request.unavailable') {
      lines.requests.push(`request ${event.payload.reason}`);
    } else if (event.type === 'content.delta') {
      texts.set(event.payload.itemId, (texts.get(event.payload.itemId) ?? '') + event.payload.delta);
    } else if (event.type === 'item.completed') {
      const item = event.payload;
      const detail = item.itemKind === 'context_compaction' ? ` ${item.details.trigger}`
        : item.itemKind === 'file_change' ? ` ${(item.details?.changes ?? []).map((change) => `${change.path}:${change.changeKind}`).join(' ')}`
          : texts.has(item.itemId) ? ` ${short(texts.get(item.itemId)!)}` : '';
      lines.items.push(`${item.itemKind} ${item.status}${detail}`);
    } else if (event.type === 'turn.plan.updated') {
      lines.plans.push(event.payload.steps.map((step) => `${step.status}${step.priority ? `/${step.priority}` : ''} ${short(step.text)}`).join(' | '));
    } else if (event.type === 'runtime.warning') {
      lines.warnings.push(event.payload.code);
    } else if (event.type === 'collaboration.updated') {
      lines.nodes.push(`${event.payload.node.title} ${event.payload.node.status}`);
    } else if (event.type === 'turn.completed') {
      lines.outcomes.push(`turn ${event.payload.outcome}`);
    }
  }
  return { ...lines, items: lines.items.sort(), outcomes: [...lines.outcomes, ...record.results] };
}
