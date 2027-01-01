// ------------------------------------------------------------------------------------------------
//                controls.test.ts - One approved Cursor Local run through the installed SDK
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { RateLimitError, type SDKSystemMessage } from '@cursor/sdk';

import { CURSOR_DEFAULT_SETTING_SOURCES, parseCursorControlReceipt, parseCursorRunSelection } from '../src/index.js';
import { fakeKey } from './support.js';
import { controlPeer, selection } from './support/controlPeer.js';
import { installedCursorRelease } from './support/releaseRecords.js';

const tools = [
  'shell', 'read', 'edit', 'grep', 'glob', 'ls', 'task', 'mcp', 'webSearch', 'delete', 'readLints',
  'webFetch', 'semSearch', 'updateTodos', 'readTodos', 'askQuestion', 'await', 'generateImage', 'applyAgentDiff',
] as const;

test('discovery snapshots a single scoped native menu and rejects impossible variants without creating an agent', async (t) => {
  const app = await controlPeer(t);
  const input = await app.choose();
  const { menu } = input.discovery;
  assert.equal(app.lists.length, 1);
  assert.equal(app.lists[0]?.teamId, 42);
  assert.equal(app.lists[0]?.apiKey, fakeKey);
  const model = menu.models.find((entry) => entry.id === 'tern-2');
  assert.equal(model?.variants?.length, 3);
  assert.ok(Object.isFrozen(model?.variants));
  assert.ok(Object.isFrozen(model?.variants?.[0]?.params));
  assert.doesNotMatch(JSON.stringify(menu), /CURSOR_FIXTURE_KEY|private-account-revision/u);
  for (const candidate of [
    { id: 'auto' }, { id: 'missing' }, selection('true', 'extended').model,
    selection('false', 'extended').model, { ...selection('false', 'extended').model, maxMode: false },
    { ...selection().model, maxMode: true }, { ...selection().model, maxMode: 'false' },
    { id: 'tern-2', params: [{ id: 'fast', value: 'true' }, { id: 'fast', value: 'false' }] },
  ]) {
    const rejected = app.provider.prepare({ ...input, selection: JSON.parse(JSON.stringify({ model: candidate })) });
    assert.equal(rejected.kind, 'rejected', JSON.stringify(candidate));
    assert.equal(rejected.receipt.send, 'refused');
  }
  assert.equal(app.creates.length, 0);
  assert.equal(app.sends.length, 0);
});

test('a concrete model remains eligible without an Auto alias', async (t) => {
  const app = await controlPeer(t);
  app.catalog.shift();
  app.catalog[0] = { ...app.catalog[0]!, aliases: ['tern', 'tern'] };
  app.catalog.unshift({ id: 'tern-1', displayName: 'Tern 1', aliases: ['tern'] });
  const { receipt } = await app.execute(selection('true'), ['model']);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(app.sends.length, 1);
  assert.deepEqual(app.evidence.executor, selection('true').model);
});

test('concrete Fast and ordered params reach Local once with exact tools, team, options and Plan', async (t) => {
  const app = await controlPeer(t);
  const chosen = {
    ...selection('true'), mode: 'plan', tools, disallowedTools: ['webSearch', 'task'],
    settingSources: [], autoReview: false, sandboxEnabled: false, enableAgentRetries: false,
  } as const;
  const { launch, outputs, receipt } = await app.execute(chosen, ['model']);
  assert.equal(launch.interactionMode, 'plan');
  assert.deepEqual(launch.proposal.selection, chosen);
  assert.ok(Object.isFrozen(launch.proposal.selection.tools));
  assert.equal(receipt.runtime?.version, installedCursorRelease());
  assert.equal(receipt.runtime?.route, 'api_key');
  assert.ok(app.lists.length >= 3);
  for (const options of app.lists) {
    assert.equal(options?.apiKey, fakeKey);
    assert.equal(options?.teamId, 42);
  }
  const { providerCatalog, ...calls } = app.calls;
  assert.equal(providerCatalog, app.lists.length);
  assert.deepEqual(calls, { create: 1, send: 1, acquire: 1, execute: 1, stream: 1, wait: 1 });
  const [options] = app.creates;
  assert.ok(options?.local);
  assert.equal(options.teamId, 42);
  assert.equal(options.apiKey, fakeKey);
  assert.deepEqual(options.model, chosen.model);
  assert.deepEqual(options.tools, chosen.tools);
  assert.deepEqual(options.disallowedTools, chosen.disallowedTools);
  const { local } = options;
  assert.equal(local.cwd, app.workspace);
  assert.equal(local.store, app.store);
  assert.deepEqual(local.settingSources, []);
  assert.deepEqual(local.sandboxOptions, { enabled: false });
  assert.equal(local.autoReview, false);
  assert.equal(local.enableAgentRetries, false);
  assert.equal(Object.hasOwn(local, 'onMcpElicitation'), false);
  assert.equal(Object.hasOwn(local, 'onToolApproval'), false);
  assert.equal(app.sends[0]?.mode, 'plan');
  for (const key of ['model', 'limits', 'outputSchema']) assert.equal(Object.hasOwn(app.sends[0]!, key), false);
  assert.deepEqual(app.evidence.executor, chosen.model);
  const { handle, result } = app.evidence;
  assert.ok(handle && result);
  assert.equal(result.id, handle.id);
  assert.equal(result.requestId, handle.requestId);
  const terminal = outputs.flatMap((row) => row.kind === 'event' && row.event.type === 'turn.completed'
    ? [{ outcome: row.event.payload.outcome, evidence: parseCursorRunSelection(row.evidence) }] : []);
  assert.deepEqual(terminal, [{ outcome: 'completed', evidence: {
    kind: 'reported', source: 'handle_and_result', agentId: handle.agentId, runId: handle.id, requestId: handle.requestId, model: chosen.model,
  } }]);
  assert.deepEqual(receipt.ids, { sessionId: handle.agentId, runId: handle.id, requestId: handle.requestId });
  assert.equal(receipt.send, 'settled');
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.equal(receipt.fields.find((row) => row.field === 'model')?.outcome, 'matched');
  for (const field of ['tools', 'disallowedTools', 'autoReview', 'enableAgentRetries', 'sandboxEnabled', 'mode']) {
    assert.equal(receipt.fields.find((row) => row.field === field)?.outcome, 'unavailable', field);
  }
  assert.equal(receipt.observations.some((row) => row.kind === 'reported' && row.field === 'toolInventory'), false);
  assert.deepEqual(parseCursorControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
  assert.doesNotMatch(JSON.stringify([launch.configuration, receipt]), /CURSOR_FIXTURE_KEY|private-account-revision|Use native tools|cursor-selection-/u);
  assert.deepEqual(app.lifecycle, { close: 0, dispose: 1 });
});

test('omitted preferences inherit, explicit empty tools and sources remain empty on a parallel launch', async (t) => {
  const left = await controlPeer(t);
  const right = await controlPeer(t);
  const explicit = {
    model: { ...selection().model, maxMode: false }, tools: [], disallowedTools: [], settingSources: [],
    autoReview: true, enableAgentRetries: true,
  };
  const [inherited, requested] = await Promise.all([left.execute({ model: { id: 'tern-2' } }), right.execute(explicit)]);
  assert.deepEqual(left.evidence.requested, { id: 'tern-2' });
  assert.deepEqual(left.creates[0]?.local?.settingSources, CURSOR_DEFAULT_SETTING_SOURCES);
  for (const field of ['tools', 'disallowedTools']) assert.equal(Object.hasOwn(left.creates[0]!, field), false);
  for (const field of ['autoReview', 'sandboxOptions', 'enableAgentRetries']) assert.equal(Object.hasOwn(left.creates[0]!.local!, field), false);
  assert.equal(left.sends[0]?.mode, 'agent');
  assert.deepEqual(right.evidence.executor, explicit.model);
  assert.deepEqual(right.creates[0]?.tools, []);
  assert.deepEqual(right.creates[0]?.disallowedTools, []);
  assert.deepEqual(right.creates[0]?.local?.settingSources, []);
  assert.equal(right.creates[0]?.local?.autoReview, true);
  assert.equal(right.creates[0]?.local?.enableAgentRetries, true);
  assert.notEqual(inherited.receipt.ids.sessionId, requested.receipt.ids.sessionId);
  assert.notEqual(inherited.receipt.ids.runId, requested.receipt.ids.runId);
});

test('explicit Max and the extended combination preserve string false and ordered parameters', async (t) => {
  const app = await controlPeer(t);
  const model = { ...selection('false', 'extended').model, maxMode: true };
  const { receipt } = await app.execute({ model, settingSources: ['user', 'team'] });
  assert.deepEqual(app.evidence.requested, model);
  assert.deepEqual(app.evidence.executor, model);
  assert.deepEqual(app.creates[0]?.local?.settingSources, ['user', 'team']);
  assert.equal(receipt.terminal, 'completed');
});

test('unsupported destinations, unqualified sandbox and evidence demands fail before create', async (t) => {
  const app = await controlPeer(t);
  const input = await app.choose();
  for (const option of [
    { tools: ['unknown'] }, { tools: [false] }, { disallowedTools: ['web_search_tool_call'] },
    { sandboxEnabled: true }, { sandboxEnabled: 'false' }, { autoReview: null }, { mode: 'ask' },
    { settingSources: ['workspace'] }, { teamId: 17 }, { cursorTeamId: 17 }, { modelOverride: { id: 'tern-router' } },
    { limits: { maxSteps: 1 } }, { outputSchema: { type: 'object' } }, { subagentInherit: true },
    { onMcpElicitation: true }, { onToolApproval: true }, { resumeTurn: true },
  ]) {
    const invalid = JSON.parse(JSON.stringify({ ...selection(), ...option }));
    assert.equal(app.provider.prepare({ ...input, selection: invalid }).kind, 'rejected', JSON.stringify(option));
  }
  for (const field of ['tools', 'mode', 'autoReview', 'enableAgentRetries'] as const) {
    const choice = { ...selection(), tools: tools.slice(), mode: 'plan', autoReview: false, enableAgentRetries: true } as const;
    assert.equal(app.provider.prepare({ ...input, selection: choice, requireBeforeInput: [field] }).kind, 'rejected');
  }
  assert.equal(app.creates.length, 0);
});

test('a provisioned sandbox that fails initialization never retries with sandbox disabled', async (t) => {
  const app = await controlPeer(t, { sandboxReady: true });
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    assert.deepEqual((await app.choose()).discovery.menu.sandboxEnabled, [false]);
    return;
  }
  app.hooks.create = () => { throw new Error('private sandbox error'); };
  const { input, launch } = await app.approve({ ...selection(), sandboxEnabled: true });
  await assert.rejects(async () => app.adapter.createSession(input));
  assert.equal(app.creates.length, 1);
  assert.deepEqual(app.creates[0]!.local?.sandboxOptions, { enabled: true });
  assert.equal(app.sends.length, 0);
  assert.partialDeepStrictEqual(await app.owner.dispose(), { kind: 'cleanup_owed' });
  assert.equal(launch.receipt().cleanup, 'owed');
  delete app.resources.owner;
});

test('invalid team IDs and expired proposals never start Local execution', async (t) => {
  for (const cursorTeamId of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(controlPeer(t, { cursorTeamId }), TypeError);
  }
  const app = await controlPeer(t);
  const input = await app.choose();
  const result = app.provider.prepare({ ...input, expiresAtMs: Date.now() - 1 });
  assert.equal(result.kind, 'rejected');
  assert.equal(result.reason.code, 'expired');
  assert.equal(app.creates.length, 0);
});

for (const which of ['catalog', 'rate limit', 'consent', 'copied approval', 'session', 'authority', 'during refresh'] as const) {
  test(`a changed approval or stale pre-create read never calls Agent.create (${which})`, async (t) => {
    const app = await controlPeer(t);
    const { input, launch } = await app.approve();
    if (which === 'catalog') app.catalog[1]!.variants!.pop();
    if (which === 'rate limit') app.hooks.list = () => { throw new RateLimitError('offline limit'); };
    if (which === 'consent') app.host.approval = null;
    if (which === 'copied approval') app.host.approval = { ...launch.approval };
    if (which === 'session') input.sessionId = parseAgentSessionId('other');
    if (which === 'authority') app.host.authority = 'rotated';
    if (which === 'during refresh') app.hooks.list = () => { app.host.authority = null; };
    await assert.rejects(async () => app.adapter.createSession(input));
    assert.equal(app.creates.length, 0);
    assert.equal(app.sends.length, 0);
  });
}

for (const issue of ['missing model', 'different model'] as const) {
  test(`required agent.model readback prevents handoff and releases the reserved run (${issue})`, async (t) => {
    const app = await controlPeer(t);
    app.hooks.model = () => issue === 'missing model' ? undefined : { id: 'tern-router' };
    const { input, launch } = await app.approve(selection(), ['model']);
    await assert.rejects(async () => app.adapter.createSession(input));
    await app.owner.dispose();
    assert.equal(app.creates.length, 1);
    assert.equal(app.sends.length, 0);
    assert.equal(app.lifecycle.dispose, 1);
    await app.assertReleased();
    assert.equal(parseCursorControlReceipt(launch.receipt()).send, 'refused');
  });
}

for (const issue of ['catalog', 'rate limit', 'agent ID', 'agent model', 'consent', 'authority'] as const) {
  test(`final verification refuses changed native or host facts without a send (${issue})`, async (t) => {
    const app = await controlPeer(t, { direct: true });
    const { launch, session, submit } = await app.open();
    if (issue === 'catalog') app.catalog[1]!.variants!.pop();
    if (issue === 'rate limit') app.hooks.list = () => { throw new RateLimitError('offline limit'); };
    const outputs = await submit({
      onProviderExecutionStarted() {
        if (issue === 'agent ID') app.hooks.agentId = 'foreign-agent';
        if (issue === 'agent model') app.hooks.model = () => ({ id: 'tern-router' });
        if (issue === 'consent') app.host.approval = null;
        if (issue === 'authority') app.host.authority = 'new-revision';
      },
    });
    assert.deepEqual(outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [output.event.payload.outcome] : []), ['failed']);
    assert.equal(app.sends.length, 0);
    await session.close({ reason: 'other' });
    await app.owner.dispose();
    await app.assertReleased();
    assert.equal(parseCursorControlReceipt(launch.receipt()).send, 'refused');
  });
}

for (const code of ['ECONNRESET', 'EINVAL']) {
  test(`controlled send failure before a Run distinguishes uncertain delivery from a definitive error (${code})`, async t => {
    const app = await controlPeer(t, { direct: true });
    app.hooks.sendFailure = Object.assign(new Error('Offline send failure'), { code });
    const { outputs, receipt } = await app.execute();
    assert.equal(app.sends.length, 1);
    assert.deepEqual(outputs.flatMap(output => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [output.event.payload.outcome] : []), ['failed']);
    assert.equal(receipt.terminal, 'failed');
    assert.equal(receipt.cleanup, 'confirmed');
    assert.equal(receipt.ids.runId, undefined);
    assert.equal(receipt.ids.requestId, undefined);
    const delivery = receipt.observations.map(row => row.kind).filter(kind =>
      ['dispatch', 'uncertain', 'refuse', 'settle'].includes(kind));
    assert.deepEqual(delivery, code === 'ECONNRESET' ? ['dispatch', 'uncertain', 'settle'] : ['dispatch', 'settle']);
    assert.deepEqual(parseCursorControlReceipt(receipt), receipt);
    await app.assertReleased();
  });
}

test('only one claim opens a Local agent and only its first turn can send', async (t) => {
  const app = await controlPeer(t);
  const { input } = await app.approve();
  const claims = await Promise.allSettled([0, 1].map(async () => app.adapter.createSession(input)));
  const sessions = claims.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  assert.equal(sessions.length, 1);
  const session = sessions[0]!;
  assert.equal(app.adapter.resumption.kind, 'unsupported');
  assert.equal(app.adapter.branching.kind, 'unsupported');
  assert.equal(session.steering.kind, 'unsupported');
  assert.equal(session.operations.kind, 'unsupported');
  if (session.configuration.kind === 'selectable') {
    const catalog = await session.configuration.listConfiguration();
    assert.ok(catalog.fields.every((field) => !field.mutable));
  }
  const first = { turnId: parseAgentTurnId('first'), interactionMode: 'default', parts: [{ type: 'text', text: 'Offline' }] } as const;
  await Array.fromAsync(session.startTurn(first).outputs);
  await assert.rejects(async () => Array.fromAsync(session.startTurn({ ...first, turnId: parseAgentTurnId('second') }).outputs));
  await session.close({ reason: 'idle' });
  await assert.rejects(async () => app.adapter.createSession(input));
  assert.equal(app.creates.length, 1);
  assert.equal(app.sends.length, 1);
});

test('controlled direct startTurn snapshots member text before returning to the caller', async (t) => {
  const app = await controlPeer(t, { direct: true });
  const { session, launch } = await app.open();
  const callbacks: string[] = [];
  const part = { type: 'text' as const, text: ' First line. ' };
  const input = {
    turnId: parseAgentTurnId('original-turn'), interactionMode: launch.interactionMode,
    parts: [part, { type: 'text' as const, text: 'Second line.' }],
    onProviderExecutionStarted() { callbacks.push('original'); },
  };
  try {
    const execution = session.startTurn(input);
    part.text = 'Changed after admission.';
    input.parts.pop();
    input.turnId = parseAgentTurnId('replacement-turn');
    input.onProviderExecutionStarted = () => { callbacks.push('replacement'); };
    const outputs = await Array.fromAsync(execution.outputs);
    assert.deepEqual(app.messages, [{ text: ' First line. \nSecond line.' }]);
    assert.deepEqual(callbacks, ['original']);
    assert.deepEqual(outputs.flatMap(output => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [[output.event.turnId, output.event.payload.outcome]] : []), [['original-turn', 'completed']]);
  } finally {
    await session.close({ reason: 'other' });
    await app.owner.dispose();
  }
  assert.equal(parseCursorControlReceipt(launch.receipt()).cleanup, 'confirmed');
});

test('caller mutation cannot rewrite native filter or parameter choices after consent', async (t) => {
  const app = await controlPeer(t);
  const filters: ('task' | 'webFetch')[] = ['task'];
  const params = [{ id: 'fast', value: 'false' }, { id: 'context', value: 'standard' }];
  const { input } = await app.approve({ model: { id: 'tern-2', params }, disallowedTools: filters });
  filters.push('webFetch');
  params[0]!.value = 'true';
  const session = await app.adapter.createSession(input);
  assert.deepEqual(app.creates[0]?.model, selection().model);
  assert.deepEqual(app.creates[0]?.disallowedTools, ['task']);
  await session.close({ reason: 'idle' });
  await app.assertReleased();
});

test('a failed executor release cannot be confirmed by a second no-op disposal', async (t) => {
  const app = await controlPeer(t, { direct: true });
  const { submit, session, launch } = await app.open();
  await submit();
  app.hooks.dispose = () => { throw new Error('private cleanup failure'); };
  assert.partialDeepStrictEqual(await session.close({ reason: 'other' }), { kind: 'cleanup_owed' });
  delete app.hooks.dispose;
  assert.partialDeepStrictEqual(await app.owner.dispose(), { kind: 'cleanup_owed' });
  // This fixture throws after the real release. Its public owner can never confirm the outcome.
  delete app.resources.owner;
  assert.equal(launch.receipt().terminal, 'completed');
  assert.equal(launch.receipt().cleanup, 'owed');
  assert.deepEqual(app.lifecycle, { close: 0, dispose: 1 });
  assert.equal(app.sends.length, 1);
});

test('a stop-only Local handle refuses input and cannot confirm release', async (t) => {
  const app = await controlPeer(t, { direct: true });
  app.hooks.closeOnly = true;
  const { input, launch } = await app.approve();
  await assert.rejects(async () => app.adapter.createSession(input));
  assert.partialDeepStrictEqual(await app.owner.dispose(), { kind: 'cleanup_owed' });
  delete app.resources.owner;
  assert.equal(launch.receipt().cleanup, 'owed');
  assert.equal(launch.receipt().send, 'refused');
  assert.equal(app.sends.length, 0);
  assert.deepEqual(app.lifecycle, { close: 1, dispose: 0 });
  await app.assertReleased();
});

for (const agentId of ['', 'bc-invalid']) {
  test(`a missing or nonlocal identity cannot establish reservation cleanup (${agentId || 'blank'})`, async (t) => {
    const app = await controlPeer(t, { direct: true });
    app.hooks.agentId = agentId;
    const { input, launch } = await app.approve();
    try {
      await assert.rejects(async () => app.adapter.createSession(input));
      assert.partialDeepStrictEqual(await app.owner.dispose(), { kind: 'cleanup_owed' });
      assert.equal(launch.receipt().cleanup, 'owed');
      assert.equal(app.lifecycle.dispose, 1);
      assert.equal(app.sends.length, 0);
    } finally { await app.cleanUnresolvedFixture(); }
  });
}

for (const reservations of ['multiple', 'paged', 'foreign', 'missing'] as const) {
  test(`uncertain first-run ownership stays owed without canceling any candidate (${reservations})`, async (t) => {
    const app = await controlPeer(t, { direct: true, missingList: reservations === 'missing' });
    if (reservations !== 'missing') app.hooks.reservations = reservations;
    const { launch, session } = await app.open();
    try {
      assert.partialDeepStrictEqual(await session.close({ reason: 'other' }), { kind: 'cleanup_owed' });
      assert.equal(launch.receipt().cleanup, 'owed');
      await assert.rejects(app.assertReleased(), assert.AssertionError);
      delete app.hooks.reservations;
      const cleanup = await app.owner.dispose();
      if (reservations === 'missing') assert.partialDeepStrictEqual(cleanup, { kind: 'cleanup_owed' });
      else {
        assert.equal(cleanup, undefined);
        await app.assertReleased();
        assert.equal(launch.receipt().cleanup, 'confirmed');
      }
      assert.equal(app.lifecycle.dispose, 1);
      assert.equal(app.sends.length, 0);
    } finally { await app.cleanUnresolvedFixture(); }
  });
}

test('a failed executor release still cancels an unclaimed first run', async (t) => {
  const app = await controlPeer(t, { direct: true });
  const { launch, session } = await app.open();
  app.hooks.dispose = () => { throw new Error('private cleanup failure'); };
  assert.partialDeepStrictEqual(await session.close({ reason: 'other' }), { kind: 'cleanup_owed' });
  await app.assertReleased();
  assert.partialDeepStrictEqual(await app.owner.dispose(), { kind: 'cleanup_owed' });
  delete app.resources.owner;
  assert.equal(launch.receipt().cleanup, 'owed');
  assert.equal(app.sends.length, 0);
});

test('cleanup keeps the original disposal method when the handle later loses it', async (t) => {
  const app = await controlPeer(t);
  const { submit, session, launch } = await app.open();
  await submit();
  app.hooks.closeOnly = true;
  assert.equal(await session.close({ reason: 'idle' }), undefined);
  assert.equal(await app.owner.dispose(), undefined);
  assert.equal(launch.receipt().cleanup, 'confirmed');
  assert.deepEqual(app.lifecycle, { close: 0, dispose: 1 });
});

for (const issue of ['foreign agent', 'foreign run', 'foreign request', 'missing request', 'changed model'] as const) {
  test(`late evidence invalidates the receipt and preserves completion (${issue})`, async (t) => {
    const app = await controlPeer(t);
    app.hooks.run = (run) => ({
      id: run.id, agentId: issue === 'foreign agent' ? 'other-agent' : run.agentId,
      requestId: issue === 'missing request' ? undefined : run.requestId,
      model: run.model, cancel: () => run.cancel(), stream: () => run.stream(),
      async wait() {
        const result = await run.wait();
        if (issue === 'foreign run') return { ...result, id: 'other-run' };
        if (issue === 'foreign request') return { ...result, requestId: 'other-request' };
        if (issue === 'missing request') return { ...result, requestId: undefined };
        if (issue === 'changed model' && result.model) result.model.id = 'other-model';
        return result;
      },
    });
    const { receipt } = await app.execute();
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.invalidation?.phase, 'observe');
    assert.equal(receipt.invalidation?.code, issue === 'missing request' ? 'ambiguous' : 'mismatch');
    if (issue === 'changed model') {
      assert.equal(receipt.fields.find((row) => row.field === 'model')?.outcome, 'mismatch');
      const evidence = receipt.observations.flatMap((row) => row.kind === 'reported' && row.source === 'Run.model' ? [row.value] : []);
      assert.deepEqual(evidence, [selection().model]);
    } else {
      assert.equal(receipt.ids.runId, undefined);
      assert.equal(receipt.ids.requestId, undefined);
    }
    assert.equal(app.sends.length, 1);
    assert.deepEqual(parseCursorControlReceipt(receipt), receipt);
  });
}

for (const scenario of ['empty', 'partial', 'contradiction'] as const) {
  test(`primary system/init tools stay separate from the child and filter decisions (${scenario})`, async (t) => {
    const app = await controlPeer(t);
    app.hooks.run = (run) => ({
      id: run.id, agentId: run.agentId, requestId: run.requestId, model: run.model,
      cancel: () => run.cancel(), wait: () => run.wait(),
      async *stream() {
        const init: SDKSystemMessage = { type: 'system', subtype: 'init', agent_id: run.agentId!, run_id: run.id! };
        yield { ...init, agent_id: 'child', tools: ['task'] };
        yield { ...init, run_id: 'earlier', tools: ['shell'] };
        yield { ...init, tools: scenario === 'partial' ? ['webFetch', 'private-mcp-tool'] : [] };
        if (scenario === 'contradiction') yield { ...init, tools: ['webSearch'] };
        yield* run.stream();
      },
    });
    const { receipt } = await app.execute({ ...selection(), tools: [], disallowedTools: ['webSearch'] });
    const reported = receipt.observations.flatMap((row) => row.kind === 'reported' && row.field === 'toolInventory' ? [row.value] : []);
    assert.deepEqual(reported, scenario === 'partial' ? [{ names: ['webFetch'], partial: true }]
      : [{ names: [], partial: false }, ...(scenario === 'contradiction' ? [{ names: ['webSearch'], partial: false }] : [])]);
    assert.doesNotMatch(JSON.stringify(receipt), /private-mcp-tool/u);
    assert.equal(receipt.invalidation?.field, scenario === 'contradiction' ? 'toolInventory' : undefined);
    assert.equal(receipt.fields.find((row) => row.field === 'tools')?.outcome, 'unavailable');
    assert.deepEqual(parseCursorControlReceipt(receipt), receipt);
  });
}
