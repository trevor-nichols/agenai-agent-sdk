// ------------------------------------------------------------------------------------------------
//                fitterReproductions.test.ts - Bounded fields through the driver are as long as D56 allows (checklist item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn, select } from './support/harness.js';

const SECRET = 'L7tv0x';
const CHILD = 'ses_fitted_title_child';
const native = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });
const harnessLogin = { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, credentials: 'harness-login' };

async function consoleLabels(usageLimits: unknown, declared: readonly string[]) {
  const harness = await createOpenCodeHarness({ events: [], usageLimits } as never, { options: { extraSecretValues: declared },
    driverConfiguration: harnessLogin });
  try {
    const quota: AgentAccountQuotaPort = harness.instance.accountQuota;
    if (quota.kind !== 'query_and_observe') throw new Error('unreachable');
    const snapshot = await quota.query({ signal: new AbortController().signal });
    assert.equal(snapshot.state, 'available');
    return snapshot.state === 'available' ? { account: snapshot.accountLabel, windows: snapshot.windows.map((window) => window.label) } : undefined;
  } finally {
    await harness.dispose();
  }
}

for (const declared of [[SECRET], []]) {
  const twin = declared.length === 0 ? ', and its twin with no credential' : '';
  test(`a subagent title whose bound falls past a diverged run of half a credential keeps that run${twin}`, { timeout: 60_000 }, async () => {
    const title = `${'o'.repeat(192)}L7tv0Q${'o'.repeat(194)}`;
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.created', data: { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title } } },
      { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
      { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } },
    ])] }, { options: { extraSecretValues: declared } });
    try {
      const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Delegate'));
      const titles = new Set(events.flatMap((event) => (event.type === 'collaboration.updated' ? [event.payload.node.title] : [])));
      assert.deepEqual([...titles], [`${'o'.repeat(192)}L7tv0Qoo`]);
    } finally {
      await harness.dispose();
    }
  });

  test(`a Console budget label whose room falls past a diverged run of half a credential keeps that run${twin}`, { timeout: 60_000 }, async () => {
    const name = `${'o'.repeat(135)}L7tv0Q${'o'.repeat(42)}`;
    const labels = await consoleLabels({ workspace: { id: 'wrk_1', name: 'Team', usageURL: 'https://opencode.ai/workspace/wrk_1/usage' },
      budgets: [{ id: 'bud_1', limit: 50, spent: 1, scope: 'combined', per: 'set', coverage: 'models', vendors: [], picked: true, shared: false,
        models: [{ providerID: 'anthropic', modelID: 'm1', name, spent: 1 }], resetsAt: Date.parse('2026-11-20T00:00:00.000Z') }] }, declared);
    assert.deepEqual(labels?.windows, [`Console budget: ${'o'.repeat(135)}L7tv0Qooo`]);
  });
}

test('a Console workspace name with leading whitespace is trimmed before it is measured', { timeout: 60_000 }, async () => {
  const labels = await consoleLabels({ workspace: { id: 'wrk_1', name: `   ${'m'.repeat(200)}`, usageURL: 'https://opencode.ai/workspace/wrk_1/usage' },
    budgets: [] }, []);
  assert.equal(labels?.account, 'm'.repeat(160));
});

test('an approved command\'s summary mirroring its stream keeps the placeholder whole: it ends before it', { timeout: 60_000 }, async () => {
  const ids = { id: 'call_fitted_summary', assistantMessageID: 'msg_fitted_summary' };
  const command = `${'c'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - SECRET.length)}${SECRET}`;
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    native('session.tool.input.started', { ...ids, name: 'bash' }), native('session.tool.called', { ...ids, input: { command }, executed: false }),
    native('permission.asked', { id: 'per_fitted_summary', action: 'bash', resources: ['*'], save: [],
      source: { type: 'tool', messageID: ids.assistantMessageID, id: ids.id }, metadata: {} }),
    native('permission.replied', { requestID: 'per_fitted_summary', reply: 'once' }, 'permission:per_fitted_summary'),
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: 'done' }], executed: true, metadata: {} }),
  ])] }, { options: { extraSecretValues: [SECRET] } });
  try {
    const events: readonly AgentEvent[] = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
    const summaries = events.flatMap((event) => (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed')
      && event.providerRefs?.itemId === ids.id && event.payload.itemKind === 'command_execution' ? [event.payload.details?.commandSummary ?? ''] : []);
    assert.ok(summaries.every((summary) => summary.length <= AGENT_PROTOCOL_SUMMARY_MAX_LENGTH && !/\[(?!REDACTED\])/u.test(summary)),
      JSON.stringify(summaries.map((summary) => `…${summary.slice(-12)}`)));
    assert.equal(summaries.at(-1), 'c'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - SECRET.length));
  } finally {
    await harness.dispose();
  }
});
