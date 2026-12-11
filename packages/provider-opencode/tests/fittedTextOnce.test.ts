// ------------------------------------------------------------------------------------------------
//                fittedTextOnce.test.ts - A fitted field is never judged again: later checks replace whole credentials only (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn, select }
  from './support/harness.js';

const PATH = process.env.PATH ?? '/usr/bin:/bin';
/** `L7tv0Q` is a run of five of the credential's six characters that diverges at `Q`: ordinary text, under D56. */
const CREDENTIAL = 'L7tv0x';
const DIVERGED = 'L7tv0Q';

test('an input summary cut right after a diverged run publishes that cut, within its bound, never the run as a credential', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([])] }, { options: { extraSecretValues: [CREDENTIAL] } });
  try {
    // No summary of its own: the provider summarizes the input's text, cut to 2,000 characters.
    const { summary: _summary, ...input } = openCodeTurn(`${'o'.repeat(1_995)}${DIVERGED}${'o'.repeat(100)}`);
    const { events } = await collectOpenCodeTurn(await harness.createSession(), input);
    const message = events.find((event) => event.type === 'turn.started')?.payload.message;
    assert.equal(message, `${'o'.repeat(1_995)}L7tv0`);
  } finally {
    await harness.dispose();
  }
});

async function budgetLabel(name: string): Promise<string | undefined> {
  const harness = await createOpenCodeHarness({ events: [], usageLimits: { budgets: [{ id: 'bud_1', limit: 50, spent: 1, scope: 'combined', per: 'set',
    coverage: 'models', vendors: [], picked: true, shared: false, models: [{ providerID: 'anthropic', modelID: 'claude', name, spent: 1 }] }] } },
  { options: { extraSecretValues: [CREDENTIAL], now: () => new Date('2026-11-19T12:00:00.000Z') },
    driverConfiguration: { env: { PATH }, credentials: 'harness-login' } });
  try {
    const quota = harness.instance.accountQuota;
    if (quota.kind !== 'query_and_observe') throw new Error('unreachable');
    const snapshot: AgentAccountQuotaSnapshot = await quota.query({ signal: new AbortController().signal });
    assert.equal(snapshot.state, 'available', 'the snapshot is published, never withheld');
    return snapshot.state === 'available' ? snapshot.windows.find((window) => window.poolId === 'opencode-console-budget')?.label : undefined;
  } finally {
    await harness.dispose();
  }
}

test('a Console model name cut right after a diverged run keeps its label valid and as fitted', { timeout: 30_000 }, async () => {
  assert.equal(await budgetLabel(`${'o'.repeat(139)}${DIVERGED}${'o'.repeat(20)}`), `Console budget: ${'o'.repeat(139)}L7tv0`);
});

test('a Console model name whose trailing space the fitter trimmed is not judged again as a pending credential', { timeout: 30_000 }, async () => {
  assert.equal(await budgetLabel('Claude L7tv0 '), 'Console budget: Claude L7tv0');
});

test('a Console model name with a tab or newline is published on one line', { timeout: 30_000 }, async () => {
  assert.equal(await budgetLabel('Claude\tOpus\n5'), 'Console budget: Claude Opus 5');
});

const native = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });

test('an approval\'s subject title is its tool\'s title cut by the one fitter, a placeholder never split, and marked when cut', { timeout: 30_000 }, async () => {
  const call = { id: 'call_long_title', assistantMessageID: 'msg_long_title' };
  // OpenCode names the tool; its item title is that name with the credential replaced, 125 characters, over the subject's 120.
  const name = `${'x'.repeat(115)}Q9zKp7wR`;
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    native('session.tool.input.started', { ...call, name }),
    native('session.tool.called', { ...call, input: {}, executed: false }),
    native('permission.asked', { id: 'per_long_title', action: 'mcp', resources: ['*'], source: { type: 'tool', messageID: call.assistantMessageID, id: call.id } }),
    native('permission.replied', { requestID: 'per_long_title', reply: 'once' }, 'permission:per_long_title'),
    native('session.tool.success', { ...call, content: [{ type: 'text', text: 'done' }], executed: false }),
  ])] }, { options: { extraSecretValues: ['Q9zKp7wR'] } });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Use it'), (request) => select(request, 'once'));
    const opened = events.find((event) => event.type === 'request.opened');
    assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'approval');
    assert.equal(opened.payload.request.subject.title, 'x'.repeat(115));
    const mark = events.find((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_permission_display_altered');
    assert.ok(mark?.type === 'runtime.warning' && mark.payload.message.includes('truncated: title'), 'the cut title is marked');
  } finally {
    await harness.dispose();
  }
});
