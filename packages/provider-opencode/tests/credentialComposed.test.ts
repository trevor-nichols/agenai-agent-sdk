// ------------------------------------------------------------------------------------------------
//                credentialComposed.test.ts - Native strings composed into one text each end where they end (item 6, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentRequest } from '@agen-ai/agent-protocol';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_KEY as KEY, openCodeTurn, select } from './support/harness.js';

const RUN = KEY.slice(0, 20);
const half = Math.ceil(KEY.length / 2);
const carriesHalf = (text: string) => Array.from({ length: KEY.length - half + 1 }, (_, start) => KEY.slice(start, start + half)).some((stretch) => text.includes(stretch));

test('a form hint composed around a native default and pattern replaces each where it ends, whatever the sentence adds after it', { timeout: 60_000 }, async () => {
  const events = readOpenCodeRecording('todos-mcp-question-subagent').map((entry) => {
    if (entry.event.type !== 'form.created') return entry;
    const form = entry.event.data.form as { fields: readonly unknown[] };
    return { ...entry, event: { ...entry.event, data: { ...entry.event.data, form: { ...form, fields: [...form.fields,
      { key: 'token', type: 'string', title: 'Token', default: RUN, pattern: `^${RUN}` }] } } } };
  });
  const harness = await createOpenCodeHarness({ events: [events] });
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Choose blue'));
    const asked: AgentRequest[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      const { request } = output.event.payload;
      asked.push(request);
      await execution.resolveRequest({ resolution: request.requestKind === 'approval' ? select(request, 'once')
        : { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } });
    }
    const form = asked.find((request) => request.requestKind === 'elicitation');
    const token = form?.requestKind === 'elicitation' ? form.fields.find((field) => field.label === 'Token') : undefined;
    assert.equal(token?.description, 'Must match pattern: ^[REDACTED]\nOpenCode\'s suggested answer: [REDACTED].');
    assert.ok(!carriesHalf(JSON.stringify(asked)), 'no request carries half the key');
  } finally {
    await harness.dispose();
  }
});

test('a Console budget label replaces each model\'s name where it ends before joining them', { timeout: 30_000 }, async () => {
  const resetsAt = Date.parse('2026-11-20T00:00:00.000Z');
  const usageLimits = { workspace: { id: 'wrk_1', name: 'Acme', usageURL: 'https://opencode.ai/workspace/wrk_1/usage' },
    go: { rolling: { percent: 1, limited: false, resetsAt }, weekly: { percent: 1, limited: false, resetsAt }, monthly: { percent: 1, limited: false, resetsAt } },
    budgets: [{ id: 'bud_1', limit: 50, spent: 1, scope: 'combined', per: 'set', coverage: 'models', vendors: [], picked: true, shared: false, resetsAt,
      models: [{ providerID: 'anthropic', modelID: 'claude-opus-5', name: `Claude ${RUN}`, spent: 1 },
        { providerID: 'anthropic', modelID: 'claude-sonnet-5', name: 'Sonnet', spent: 0 }] }] };
  const harness = await createOpenCodeHarness({ events: [], usageLimits }, { options: { now: () => new Date('2026-11-19T12:00:00.000Z'),
    extraSecretValues: [KEY] }, driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, credentials: 'harness-login' } });
  try {
    const quota = harness.instance.accountQuota;
    assert.ok(quota.kind === 'query_and_observe');
    const snapshot = await quota.query({ signal: new AbortController().signal });
    assert.ok('windows' in snapshot);
    const budget = snapshot.windows.find((window) => window.poolId === 'opencode-console-budget');
    assert.equal(budget?.label, 'Console budget: Claude [REDACTED], Sonnet');
  } finally {
    await harness.dispose();
  }
});
