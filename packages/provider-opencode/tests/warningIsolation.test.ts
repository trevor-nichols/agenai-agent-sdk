// ------------------------------------------------------------------------------------------------
//                warningIsolation.test.ts - A warning the provider cannot publish never holds back OpenCode's events
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const FIXED = 'OpenCode\'s provider could not publish this warning as written.';
const CHILD = 'ses_warning_isolated01';
const child = (type: string, data: Readonly<Record<string, unknown>> = {}): OpenCodeRecordedEvent => ({ event: { type, data: { sessionID: CHILD, ...data } } });

async function collect(outputs: AsyncIterable<AgentProviderOutput>) {
  const seen: AgentProviderOutput[] = [];
  let failure: string | undefined;
  try {
    for await (const output of outputs) seen.push(output);
  } catch (error) {
    failure = error instanceof Error ? error.name : String(error);
  }
  return { events: seen.flatMap((output) => (output.kind === 'event' ? [output.event] : [])), failure };
}

test('a credential-learned warning the display policy refuses is published in its fixed form, and OpenCode\'s checkpoint and both exits still are', { timeout: 60_000 }, async () => {
  const secret = 'L7tv0xQ9';
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-warning-isolated-')));
  const policy: ProviderDisplayPolicy = (value) => {
    if (value.includes('which the protocol keeps as first published')) throw new Error('display policy failed');
    return value;
  };
  const late = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    child('session.created', { parentID: OPENCODE_TEST_SESSION, title: `Review ${secret}` }), child('session.execution.started'),
    { pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
    { event: { type: 'tui.toast.show', data: { variant: 'warning', title: 'Checkpoint', message: 'Saved' } } },
    child('session.execution.succeeded'),
  ])], lateIntegrations: [late], lateIntegrationsDelayMs: 400 } as never, {
    options: { displayPolicy: policy },
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
  });
  try {
    const { events, failure } = await collect((await harness.createSession()).startTurn(openCodeTurn('Delegate')).outputs);
    assert.equal(failure, undefined);
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
    const warnings = events.flatMap((event, index) => (event.type === 'runtime.warning'
      ? [{ index, code: event.payload.code, message: event.payload.message, providerRefs: event.providerRefs }] : []));
    const told = warnings.filter(({ code }) => code === 'opencode_credential_learned_after_identity');
    // Its prose withheld, it keeps OpenCode's references: no display policy is asked about one.
    assert.deepEqual(told.map(({ message, providerRefs }) => ({ message, providerRefs })), [
      { message: FIXED, providerRefs: { conversationId: OPENCODE_TEST_SESSION, turnId: '1' } },
      { message: FIXED, providerRefs: { conversationId: OPENCODE_TEST_SESSION, turnId: '1' } },
    ]);
    const checkpoint = warnings.find(({ code }) => code === 'opencode_toast_warning');
    assert.equal(checkpoint?.message, 'Checkpoint: Saved');
    const ended = events.findIndex((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed');
    assert.ok(ended >= 0, 'the subagent\'s exit is published');
    assert.ok(told.every(({ index }) => index < checkpoint.index) && checkpoint.index < ended, 'OpenCode\'s order is kept');
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a plan-truncated warning the display policy refuses is published in its fixed form after OpenCode\'s plan', { timeout: 30_000 }, async () => {
  const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_refused_plan', id: 'call_refused_plan' };
  const todos = Array.from({ length: 105 }, (_, index) => ({ content: `Step ${index}`, status: 'pending' }));
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'todowrite' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { todos }, executed: false } } },
    { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'Updated' }], metadata: { todos }, executed: false } } },
  ])] }, { options: { displayPolicy(value) {
    if (value.includes('todo list is longer than a plan can carry')) throw new Error('display policy failed');
    return value;
  } } });
  try {
    const { events, failure } = await collect((await harness.createSession()).startTurn(openCodeTurn('Plan a lot')).outputs);
    assert.equal(failure, undefined);
    const plan = events.findIndex((event) => event.type === 'turn.plan.updated');
    const warning = events.findIndex((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_plan_truncated');
    assert.ok(plan >= 0 && warning === plan + 1, 'the warning still follows the plan it describes');
    const shown = events[warning];
    assert.deepEqual(shown?.type === 'runtime.warning' ? { message: shown.payload.message, providerRefs: shown.providerRefs } : undefined,
      { message: FIXED, providerRefs: { conversationId: OPENCODE_TEST_SESSION, turnId: '1' } });
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
  } finally {
    await harness.dispose();
  }
});
