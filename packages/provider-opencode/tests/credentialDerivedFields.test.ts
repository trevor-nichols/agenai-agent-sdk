// ------------------------------------------------------------------------------------------------
//                credentialDerivedFields.test.ts - Fields derived from published text follow it, rechecked for whole values (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentEvent } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION,
  runOpenCodeTurn, select } from './support/harness.js';

const native = (type: string, data: Readonly<Record<string, unknown>>, gate?: string): OpenCodeRecordedEvent =>
  ({ ...(gate ? { gate } : {}), event: { type, data: { sessionID: OPENCODE_TEST_SESSION, ...data } } });

/** A command OpenCode asks permission for, so its approval publishes the command on the call's stream first. */
function approvedCommand(id: string, command: string, between: readonly OpenCodeRecordedEvent[] = []): OpenCodeRecordedEvent[] {
  const ids = { id, assistantMessageID: `msg_${id}` };
  return [native('session.tool.input.started', { ...ids, name: 'bash' }), native('session.tool.called', { ...ids, input: { command }, executed: false }),
    native('permission.asked', { id: `per_${id}`, action: 'bash', resources: ['*'], save: [], source: { type: 'tool', messageID: ids.assistantMessageID, id },
      metadata: {} }),
    native('permission.replied', { requestID: `per_${id}`, reply: 'once' }, `permission:per_${id}`), ...between,
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: 'done' }], executed: true, metadata: {} })];
}

/** Each command summary a call's snapshots carried, in order, and what its approval's preview stream (`unknown`) published. */
function command(events: readonly AgentEvent[], id: string) {
  const summaries = events.flatMap((event) => (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed')
    && event.providerRefs?.itemId === id && event.payload.itemKind === 'command_execution' && event.payload.details?.commandSummary !== undefined
    ? [event.payload.details.commandSummary] : []);
  const published = events.flatMap((event) => event.type === 'content.delta' && event.providerRefs?.itemId === id
    && event.payload.streamKind === 'unknown' ? [event.payload.delta] : []).join('');
  return { summaries: [...new Set(summaries)], published };
}

test('a summary is the command settled whole, cut between units, before and after the stream published it', { timeout: 60_000 }, async () => {
  // The summary's bound falls 25 characters into a run of the key that diverges after 30: ordinary, where it is cut too.
  const text = `${'c'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - 25)}${KEY.slice(0, 30)}Z tail`;
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(approvedCommand('call_derived_cut', text))] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
    const { summaries, published } = command(events, 'call_derived_cut');
    assert.ok(published.startsWith(text), 'the stream publishes the command as OpenCode wrote it');
    assert.deepEqual(summaries, [published.slice(0, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH)]);
  } finally {
    await harness.dispose();
  }
});

test('a display policy\'s projection is kept whole, checked again for whole credentials only', { timeout: 60_000 }, async () => {
  const cut: ProviderDisplayPolicy = (value, context) => (context.field === 'tool.title' ? value.slice(0, 30) : value);
  const name = `run_${KEY.slice(0, 30)}Z_tool`;
  const ids = { id: 'call_projected', assistantMessageID: 'msg_projected' };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([native('session.tool.input.started', { ...ids, name }),
    native('session.tool.called', { ...ids, input: {}, executed: true }),
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: 'done' }], executed: true, metadata: {} })])] },
  { options: { displayPolicy: cut } });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    const titles = new Set(events.flatMap((event) => (event.type === 'item.started' || event.type === 'item.completed')
      && event.providerRefs?.itemId === ids.id ? [event.payload.title] : []));
    assert.deepEqual([...titles], [name.slice(0, 30)]);
  } finally {
    await harness.dispose();
  }
});

test('a credential learned mid-turn reaches a field derived from text published before it was known', { timeout: 60_000 }, async () => {
  const secret = 'test-value-0000-late-derived-fake';
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-derived-')));
  const late = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(approvedCommand('call_derived_late', `curl -H ${secret} https://x`,
    [{ pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } }]))],
  lateIntegrations: [late], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
  });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
    const { summaries } = command(events, 'call_derived_late');
    assert.equal(summaries.at(-1), 'curl -H [REDACTED] https://x');
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('an approval\'s subject, cut from its tool\'s published title, has a credential learned mid-turn replaced', { timeout: 60_000 }, async () => {
  const secret = 'test-value-0000-late-subject-fake';
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-subject-')));
  const late = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
  const ids = { id: 'call_late_subject', assistantMessageID: 'msg_late_subject' };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    native('session.tool.input.started', { ...ids, name: `probe_${secret}` }),
    { pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
    native('permission.asked', { id: 'per_late_subject', action: 'external_directory', resources: ['/tmp/*'], save: [],
      source: { type: 'tool', messageID: ids.assistantMessageID, id: ids.id }, metadata: {} }),
    native('permission.replied', { requestID: 'per_late_subject', reply: 'once' }, 'permission:per_late_subject'),
    native('session.tool.success', { ...ids, content: [{ type: 'text', text: 'done' }], executed: true, metadata: {} }),
  ])], lateIntegrations: [late], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
  });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'), (request) => select(request, 'once'));
    const subjects = events.flatMap((event) => (event.type === 'request.opened' && event.payload.request.requestKind === 'approval'
      ? [event.payload.request.subject.title] : []));
    assert.deepEqual(subjects, ['probe_[REDACTED]']);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a subagent title published before its credential was known keeps its identity, the application is told, and the turn completes', { timeout: 60_000 }, async () => {
  const secret = 'test-value-0000-late-identity-fake';
  const child = 'ses_late_identity_child';
  const part = { sessionID: child, assistantMessageID: 'msg_late_identity', ordinal: 0 };
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-identity-')));
  const late = { id: 'latecomer', name: 'Latecomer', methods: [{ type: 'env', names: ['LATECOMER_API_KEY'] }], connections: [] };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    native('session.created', { sessionID: child, parentID: OPENCODE_TEST_SESSION, title: `Survey ${secret}` }),
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    { pauseMs: 300 } as never, { event: { type: 'integration.updated', data: { integrationID: 'latecomer' } } },
    { event: { type: 'session.text.started', data: part } },
    { event: { type: 'session.text.delta', data: { ...part, delta: `Found ${secret} in the logs.` } } },
    { event: { type: 'session.text.ended', data: { ...part, text: `Found ${secret} in the logs.` } } },
    { event: { type: 'session.execution.succeeded', data: { sessionID: child } } },
  ])], lateIntegrations: [late], lateIntegrationsDelayMs: 400 } as never, {
    driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), LATECOMER_API_KEY: secret } },
  });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    const last = events.at(-1);
    assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : undefined, 'completed');
    const nodes = events.flatMap((event) => (event.type === 'collaboration.updated' ? [event.payload.node] : []));
    assert.ok(nodes.length >= 2);
    assert.deepEqual([...new Set(nodes.map((node) => `${node.title}|${node.objective}`))], [`Survey ${secret}|Survey ${secret}`]);
    const warnings = events.flatMap((event) => (event.type === 'runtime.warning' && event.payload.code === 'opencode_credential_learned_after_identity'
      ? [event.payload.message] : []));
    assert.equal(warnings.length, 2);
    assert.ok(warnings.every((message) => !message.includes(secret) && message.includes(nodes[0]!.collaborationId)));
    const text = events.flatMap((event) => (event.type === 'content.delta' && event.providerRefs?.conversationId === child ? [event.payload.delta] : [])).join('');
    assert.equal(text, 'Found [REDACTED] in the logs.');
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});
