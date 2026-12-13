// ------------------------------------------------------------------------------------------------
//                consoleQuota.test.ts - OpenCode's own usage limits for its Console sign-in, through the driver (D29)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import type { AgentAccountQuotaSnapshot } from '@agen-ai/agent-protocol';
import type { AgentAccountQuotaPort } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, until } from './support/harness.js';
import { fetchGate } from './support/lifecycleScene.js';
import { PLANTED } from './support/planting.js';
import { alive } from './support/processes.js';

const PATH = process.env.PATH ?? '/usr/bin:/bin';
const ROUTE = 'GET /api/experimental/usage/limits';
const RESETS = Date.parse('2026-11-20T00:00:00.000Z');
const meter = (percent: number, limited = false) => ({ percent, limited, resetsAt: RESETS });
const LIMITS = {
  workspace: { id: 'wrk_1', name: 'Acme', usageURL: 'https://opencode.ai/workspace/wrk_1/usage' },
  go: { rolling: meter(24), weekly: meter(61), monthly: meter(12) },
  budgets: [{ id: 'bud_1', limit: 50, spent: 12.345, scope: 'combined', per: 'set', coverage: 'models', vendors: [], picked: true, shared: false,
    models: [{ providerID: 'anthropic', modelID: 'claude-opus-5', name: 'Claude Opus 5', spent: 12.345 }], resetsAt: RESETS }],
};

async function read(usageLimits: unknown, options: Readonly<{ unadvertised?: readonly string[]; env?: Record<string, string> }> = {}) {
  const harness = await createOpenCodeHarness({ events: [], usageLimits, ...(options.unadvertised ? { unadvertised: options.unadvertised } : {}) },
    { options: { now: () => new Date('2026-11-19T12:00:00.000Z') }, driverConfiguration: { env: { PATH, ...options.env }, credentials: 'harness-login' } });
  try {
    const quota: AgentAccountQuotaPort = harness.instance.accountQuota;
    assert.equal(quota.kind, 'query_and_observe');
    if (quota.kind !== 'query_and_observe') throw new Error('unreachable');
    const snapshot: AgentAccountQuotaSnapshot = await quota.query({ signal: new AbortController().signal });
    return { snapshot, asked: harness.requests().filter((entry) => entry.kind === 'request' && entry.path === '/api/experimental/usage/limits').length };
  } finally {
    await harness.dispose();
  }
}

test('a harness login reads its Console workspace\'s Go allowance and budgets from OpenCode itself', async () => {
  const { snapshot } = await read(LIMITS);
  assert.ok(snapshot.state === 'available');
  const reset = { at: '2026-11-20T00:00:00.000Z', precision: 'reported', observedAt: '2026-11-19T12:00:00.000Z' };
  assert.deepEqual({ ...snapshot, sourceId: undefined }, {
    schemaVersion: 1, sourceId: undefined, observedAt: '2026-11-19T12:00:00.000Z', state: 'available', completeness: 'complete', accountLabel: 'Acme',
    windows: [
      ...[['rolling', 'Rolling included quota', { kind: 'rolling' }, 24], ['weekly', 'Weekly included quota', { kind: 'fixed', durationSeconds: 604_800 }, 61],
        ['monthly', 'Monthly included quota', { kind: 'billing_cycle', unit: 'month' }, 12]].map(([windowId, label, period, usedPercent]) => ({
        poolId: 'opencode-go-account', windowId, label, allowanceKind: 'included', applicability: { kind: 'account' }, period,
        measurement: { kind: 'percentage', usedPercent }, observedAt: '2026-11-19T12:00:00.000Z', reset })),
      { poolId: 'opencode-console-budget', windowId: 'budget:bud_1', label: 'Console budget: Claude Opus 5', allowanceKind: 'extra',
        applicability: { kind: 'models', modelIds: ['anthropic/claude-opus-5'] }, period: { kind: 'unknown' },
        measurement: { kind: 'money', currency: 'USD', scale: 2, usedMinorUnits: 1235, limitMinorUnits: 5000, remainingMinorUnits: 3765, usedPercent: 24.69 },
        observedAt: '2026-11-19T12:00:00.000Z', reset },
    ],
    allowance: { included: 'allowed', extra: 'unknown', reserve: 'unknown' },
  });
});

// OpenCode's own TUI applies a budget of any coverage but `all` to the models it lists (packages/tui/src/util/usage-limits.ts).
test('a limited Go meter is exhausted allowance; a coverage this provider does not know keeps the budget and the models OpenCode lists', async () => {
  const { snapshot } = await read({ ...LIMITS, go: { ...LIMITS.go, weekly: meter(100, true) }, budgets: [{ ...LIMITS.budgets[0], coverage: 'vendors' }] });
  assert.ok(snapshot.state === 'available');
  assert.equal(snapshot.allowance.included, 'exhausted');
  assert.deepEqual(snapshot.windows.map((window) => [window.windowId, window.applicability, window.measurement.kind]), [
    ['rolling', { kind: 'account' }, 'percentage'], ['weekly', { kind: 'account' }, 'percentage'], ['monthly', { kind: 'account' }, 'percentage'],
    ['budget:bud_1', { kind: 'models', modelIds: ['anthropic/claude-opus-5'] }, 'money']]);
});

// Console lists a budget's models per connection (`connectionID`), which OpenCode drops (packages/core/src/usage-limits.ts).
test('a model a budget lists once per connection is one model id', async () => {
  const [model] = LIMITS.budgets[0]!.models;
  const { snapshot } = await read({ ...LIMITS, budgets: [{ ...LIMITS.budgets[0], models: [model, { ...model, name: 'Claude Opus 5 (team)' }] }] });
  assert.ok(snapshot.state === 'available');
  assert.deepEqual(snapshot.windows.at(-1)?.applicability, { kind: 'models', modelIds: ['anthropic/claude-opus-5'] });
});

test('no Console sign-in is inapplicable; a refused sign-in needs authentication; an OpenCode without the route is never asked', async () => {
  assert.deepEqual([(await read(null)).snapshot.state, (await read({ status: 401 })).snapshot.state], ['inapplicable', 'authentication_required']);
  const unpublished = await read(LIMITS, { unadvertised: [ROUTE] });
  assert.deepEqual([unpublished.snapshot.state, unpublished.asked], ['inapplicable', 0]);
});

test('a read aborted while its OpenCode\'s credential reads still run returns at once, and that OpenCode stops long before their budget ends',
  { timeout: 30_000 }, async () => {
    const budgetMs = 10_000;
    // The read's own server holds its configuration read, so its credential learning waits out the budget unless aborted.
    const learning = fetchGate((pathname, method) => pathname === '/api/config' && method === 'GET');
    const harness = await createOpenCodeHarness({ events: [], usageLimits: LIMITS }, { options: { fetch: learning.fetch,
      limits: { requestTimeoutMs: budgetMs } }, driverConfiguration: { env: { PATH }, credentials: 'harness-login' } });
    const launched = () => harness.requests().flatMap((entry) => (entry.kind === 'launch' ? [entry.pid as number] : []));
    const asked = (path: string) => harness.requests().filter((entry) => entry.kind === 'request' && entry.path === path).length;
    try {
      const quota = harness.instance.accountQuota;
      if (quota.kind !== 'query_and_observe') assert.fail('quota is offered');
      const earlier = launched();
      learning.arm();
      const caller = new AbortController();
      const reading = Promise.resolve(quota.query({ signal: caller.signal })).then(() => 'returned', (error: unknown) => error);
      await learning.entered;
      // Its start ends once its events connect: from then on the read waits on the credential reads alone.
      await until(() => asked('/api/event') > 0, 'the read\'s OpenCode to connect its events');
      await delay(250);
      const servers = launched().filter((pid) => !earlier.includes(pid));
      const waited = asked('/api/experimental/usage/limits');
      const aborted = performance.now();
      caller.abort();
      const outcome = await reading;
      const returnedMs = performance.now() - aborted;
      await until(() => servers.every((pid) => !alive(pid)), 'the read\'s OpenCode to stop', 1_000);
      const stoppedMs = performance.now() - aborted;
      assert.deepEqual({ waited, outcome: outcome === caller.signal.reason, servers: servers.length, asked: asked('/api/experimental/usage/limits'),
        returned: returnedMs < budgetMs / 5, stopped: stoppedMs < budgetMs / 5 },
      { waited: 0, outcome: true, servers: 1, asked: 0, returned: true, stopped: true }, JSON.stringify({ returnedMs, stoppedMs }));
    } finally {
      learning.release();
      await harness.dispose();
    }
  });

test('after the provider\'s own sign-out, the next reading is a new source: two sign-ins never share one', async () => {
  const harness = await createOpenCodeHarness({ events: [], usageLimits: LIMITS },
    { driverConfiguration: { env: { PATH }, credentials: 'harness-login' } });
  try {
    const quota = harness.instance.accountQuota;
    const port = harness.instance.adapter.authentication;
    if (quota.kind !== 'query_and_observe' || port.kind !== 'supported' || !port.signOut) assert.fail('quota and sign-out are offered');
    const before = await quota.query({ signal: new AbortController().signal });
    assert.equal((await quota.query({ signal: new AbortController().signal })).sourceId, before.sourceId);
    await port.signOut();
    const after = await quota.query({ signal: new AbortController().signal });
    assert.deepEqual([after.state, after.sourceId === before.sourceId], ['available', false]);
  } finally {
    await harness.dispose();
  }
});

test('a credential inside the workspace or model names never reaches the application, and the budget id it sits in is OpenCode\'s own, verbatim',
  async () => {
    const { snapshot } = await read({ ...LIMITS, workspace: { ...LIMITS.workspace, name: `Acme ${PLANTED}` },
      budgets: [{ ...LIMITS.budgets[0], id: `bud_${PLANTED}`, models: [{ ...LIMITS.budgets[0]!.models[0], name: `Opus ${PLANTED}` }] }] },
    { env: { ANTHROPIC_API_KEY: PLANTED } });
    assert.ok(snapshot.state === 'available');
    assert.equal(JSON.stringify([snapshot.accountLabel, ...snapshot.windows.map((window) => window.label)]).includes(PLANTED), false);
    assert.match(snapshot.accountLabel ?? '', /^Acme \[REDACTED\]$/u);
    assert.ok(snapshot.windows.some((window) => window.windowId === `budget:bud_${PLANTED}`), 'an identifier passes verbatim');
  });

test('a workspace or budget name cut to the protocol\'s label bound is replaced first, so no credential\'s beginning survives the cut', async () => {
  const key = 'sk-ant-label-bound-0000-fake';
  const { snapshot } = await read({ ...LIMITS, workspace: { ...LIMITS.workspace, name: `${'w'.repeat(150)}${key}` },
    budgets: [{ ...LIMITS.budgets[0], models: [{ ...LIMITS.budgets[0]!.models[0], name: `${'m'.repeat(134)}${key}` }] }] },
  { env: { ANTHROPIC_API_KEY: key } });
  assert.ok(snapshot.state === 'available');
  assert.equal(snapshot.accountLabel, `${'w'.repeat(150)}[REDACTED]`);
  const budget = snapshot.windows.find((window) => window.poolId === 'opencode-console-budget');
  assert.equal(budget?.label, `Console budget: ${'m'.repeat(134)}[REDACTED]`);
  assert.equal(JSON.stringify(snapshot).includes(key.slice(0, 4)), false);
});
