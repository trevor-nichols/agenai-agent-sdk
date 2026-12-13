// ------------------------------------------------------------------------------------------------
//                toolOutcome.test.ts - A tool call's outcome from all of its native evidence, against a reference oracle (items 4 and 10)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { openCodeToolOutcome, type OpenCodeToolEvidence, type OpenCodeToolOutcome } from '../src/node/events/toolOutcome.js';
import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn, select } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';

// ------------------------------------------------------------------------------------------------
//                The Function Against Its Oracle
// ------------------------------------------------------------------------------------------------

const FUTURE = 'opencode_future_value';
const VALUES = {
  end: [undefined, 'success', 'failure'],
  errorType: [undefined, 'aborted', 'permission.rejected', 'tool.execution', FUTURE, 7],
  family: ['shell', 'subagent', 'other'],
  linked: [false, true],
  content: [undefined, [], { type: FUTURE }],
  shellStatus: [undefined, 'running', 'exited', 'timeout', 'killed', FUTURE],
  shellExit: [undefined, 0, 2, '0'],
  exit: [undefined, 0, 1, -1, Number.NaN, '0', null],
  signal: [undefined, 'SIGKILL', 9],
  timeout: [undefined, false, true, 'yes'],
  status: [undefined, 'completed', 'running', FUTURE, 3],
  rejected: [false, true],
  closedBy: [undefined, 'completed', 'failed', 'canceled'],
} as const;

/** Positive evidence of a native result is required, and a running shell must give its own outcome; a call OpenCode ran in a shell is a shell's. */
function oracle(evidence: Readonly<Record<keyof typeof VALUES, unknown>>): OpenCodeToolOutcome {
  const closing = evidence.closedBy !== undefined;
  if (evidence.end === 'failure') return evidence.errorType === 'aborted' ? 'canceled' : 'failed';
  if (evidence.end === undefined && !closing) return 'open';
  const shell = evidence.family === 'shell' || evidence.linked === true;
  const { exit, signal, timeout, status } = evidence;
  const [shellStatus, shellExit] = evidence.linked === true ? [evidence.shellStatus, evidence.shellExit] : [undefined, undefined];
  if (evidence.rejected || (shell && (
    (Number.isSafeInteger(exit) && exit !== 0) || typeof signal === 'string' || timeout === true
    || shellStatus === 'timeout' || shellStatus === 'killed' || (shellStatus === 'exited' && Number.isSafeInteger(shellExit) && shellExit !== 0)
  ))) return 'failed';
  if (evidence.end === undefined) return evidence.closedBy === 'canceled' ? 'canceled' : 'failed';
  const recognizedStatus = (evidence.family === 'other' && !shell) || [undefined, 'completed', 'running'].includes(status as string);
  const knownExit = shellStatus === 'exited' && shellExit === 0;
  const shellAllowsSuccess = !shell || ([undefined, 'running', 'exited'].includes(shellStatus as string)
    && (exit === undefined || exit === 0) && signal === undefined && (timeout === undefined || timeout === false)
    && (knownExit || (shellStatus === undefined && status !== 'running')));
  if (Array.isArray(evidence.content) && recognizedStatus && shellAllowsSuccess) return 'completed';
  return closing ? 'failed' : 'open';
}

function* product(keys: readonly (keyof typeof VALUES)[], partial: Record<string, unknown> = {}): Generator<Record<string, unknown>> {
  if (keys.length === 0) return yield partial;
  const [key, ...rest] = keys;
  for (const value of VALUES[key!]) {
    partial[key!] = value;
    yield* product(rest, partial);
  }
}

test('the outcome of every combination of native evidence, unknown and absent values included, is the reference oracle\'s', () => {
  let cases = 0;
  const differing: string[] = [];
  for (const values of product(Object.keys(VALUES) as (keyof typeof VALUES)[])) {
    const fields = Object.fromEntries(['exit', 'signal', 'timeout', 'status'].flatMap((key) => (values[key] === undefined ? [] : [[key, values[key]]])));
    const evidence = {
      family: values.family, rejected: values.rejected, content: values.content,
      ...(values.linked ? { shell: { status: values.shellStatus, exit: values.shellExit } } : {}),
      ...(values.end === undefined ? {} : { end: values.end }), ...(values.errorType === undefined ? {} : { errorType: values.errorType }),
      ...(Object.keys(fields).length > 0 ? { toolMetadata: fields } : {}), ...(values.closedBy === undefined ? {} : { closedBy: values.closedBy }),
    } as OpenCodeToolEvidence;
    cases += 1;
    const [actual, expected] = [openCodeToolOutcome(evidence), oracle(values as Record<keyof typeof VALUES, unknown>)];
    if (actual !== expected && differing.length < 10) differing.push(`${JSON.stringify(values)}: ${actual}, expected ${expected}`);
    if (actual === 'completed') assert.equal(values.end, 'success', 'success needs OpenCode\'s own success');
  }
  assert.deepEqual(differing, []);
  assert.equal(cases, Object.values(VALUES).reduce((total, list) => total * list.length, 1));
});

// ------------------------------------------------------------------------------------------------
//                Through The Driver
// ------------------------------------------------------------------------------------------------

type Json = Readonly<Record<string, unknown>>;
const call = (id: string) => ({ sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_tool_outcome', id });
const shell = (id: string, end: OpenCodeRecordedEvent): readonly OpenCodeRecordedEvent[] => [
  { event: { type: 'session.tool.input.started', data: { ...call(id), name: 'shell' } } },
  { event: { type: 'session.tool.called', data: { ...call(id), input: { command: `run ${id}` }, executed: true } } },
  end,
];
const success = (id: string, metadata: Json) => ({ event: { type: 'session.tool.success', data: { ...call(id),
  content: [{ type: 'text', text: 'done' }], metadata: { truncated: false, ...metadata }, executed: true } } });

/** Each command item's status, and whether it ended before the turn did. */
function commands(events: readonly AgentEvent[]): Readonly<Record<string, string>> {
  const titles = new Map<string, string>();
  const ended: Record<string, string> = {};
  for (const [index, event] of events.entries()) {
    if (event.type === 'item.updated' && event.payload.itemKind === 'command_execution' && event.payload.details?.commandSummary) {
      titles.set(event.payload.itemId, event.payload.details.commandSummary.replace('run ', ''));
    }
    if (event.type !== 'item.completed' || event.payload.itemKind !== 'command_execution') continue;
    const closing = events.slice(index).some((later) => later.type === 'turn.completed') && !events.slice(index + 1).some((later) => later.type !== 'turn.completed');
    ended[titles.get(event.payload.itemId)!] = `${event.payload.status}${closing ? ' at the turn\'s end' : ''}`;
  }
  return ended;
}

test('a command\'s exit, signal and timeout fail it, an unknown result status leaves it to the turn\'s end, and a reject OpenCode took outranks its success', async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const body = [
    ...shell('call_exit_zero', success('call_exit_zero', { status: 'completed', exit: 0 })),
    ...shell('call_exit_two', success('call_exit_two', { status: 'completed', exit: 2 })),
    ...shell('call_killed', success('call_killed', { status: 'completed', signal: 'SIGKILL' })),
    ...shell('call_timed_out', success('call_timed_out', { status: 'completed', timeout: true, exit: 0 })),
    ...shell('call_background', success('call_background', { status: 'running', shellID: 'sh_outcome' })),
    ...shell('call_denied', { event: { type: 'session.tool.failed', data: { ...call('call_denied'),
      error: { type: 'permission.rejected', message: 'Not now' }, executed: false } } }),
    ...shell('call_future', success('call_future', { status: FUTURE, exit: 0 })),
    { event: { type: 'permission.asked', data: { id: 'per_outcome_reject', sessionID: OPENCODE_TEST_SESSION, action: 'shell', resources: ['run call_rejected'],
      save: [], source: { type: 'tool', messageID: 'msg_tool_outcome', id: 'call_rejected' } } } },
    { gate: 'permission:per_outcome_reject', event: { type: 'permission.replied', data: { sessionID: OPENCODE_TEST_SESSION,
      requestID: 'per_outcome_reject', reply: 'reject' } } },
    ...shell('call_rejected', success('call_rejected', { status: 'completed', exit: 0 })),
  ];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(body)] }, { options: { onDiagnostic: (entry) => { if (entry.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(entry); } } });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Run them'), (request) => select(request, 'reject'));
    assert.deepEqual(commands(events), {
      call_exit_zero: 'completed', call_exit_two: 'failed', call_killed: 'failed', call_timed_out: 'failed', call_background: 'failed',
      call_denied: 'failed', call_future: 'failed at the turn\'s end', call_rejected: 'failed',
    });
    assert.deepEqual(diagnostics.map((entry) => [entry.reasonCode, entry.valuePath]), [['opencode_value_unrecognized', 'session.tool.success:metadata.status']]);
  } finally {
    await harness.dispose();
  }
});
