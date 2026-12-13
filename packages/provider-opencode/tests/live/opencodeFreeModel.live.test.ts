// ------------------------------------------------------------------------------------------------
//                opencodeFreeModel.live.test.ts - OpenCode's own free model, with no credentials from us - Node test
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import {
  type AgentSessionBinding, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { OPENCODE_RECORDED_IDENTIFIERS, OPENCODE_RECORDED_VOCABULARY } from '../../src/node/nativeIdentifiers.generated.js';
import { openCodeIdentifierSchema } from '../../src/node/nativeIdentifiers.js';
import { openCodeSelectedConfiguration } from '../support/harness.js';
import { assertLiveDependentOptions } from '../support/liveDependentOptions.js';
import { openCodeDocumentEvents, openCodeDocumentRoutes, SURFACE_INVENTORY, surfaceInventoryProblems } from '../support/surface.js';
import { assertLiveTurn, baseEnvironment, enabled, liveTurn, openInstance, scratch, skipLiveRoute, startOwnServer, withCleanup } from './support.js';

/** OpenCode 2.2.5's free default model, which its own `opencode` provider serves with no sign-in. */
const FREE_MODEL = process.env.AGEN_AI_LIVE_SMOKE_OPENCODE_FREE_MODEL?.trim() || 'opencode/big-pickle';
/** Pinned free pair from the 2.2.5 recording: the first lists the variant, the second does not. */
const CARRIED = { first: 'opencode/nemotron-3.5-super-vl-free', second: 'opencode/flint-40b-free', variant: 'minimal' } as const;
const timeout = enabled?.timeoutMs ?? 300_000;
const skipReason = skipLiveRoute('harness-login');

type Authentication = { route?: string; connections?: readonly unknown[]; modelProvider?: { id: string; active: boolean } };

async function authenticationOf(t: TestContext, instance: Awaited<ReturnType<typeof openInstance>>['instance']) {
  assertLiveDependentOptions(t, await instance.configuration!.listConfiguration());
  const readiness = await instance.checkReadiness();
  const { checkedAt: _checkedAt, ...state } = await instance.authenticationState!.read();
  return { readiness, state, reported: (readiness.diagnostics as { data?: { authentication?: Authentication } }).data?.authentication };
}

function reasoningOf(result: Awaited<ReturnType<typeof liveTurn>>): number {
  return result.events.filter((event) => event.type === 'item.completed' && event.payload.itemKind === 'reasoning').length;
}

type NativeModelRow = { id?: unknown; providerID?: unknown; enabled?: unknown; settings?: { apiKey?: unknown }; cost?: unknown; variants?: unknown };

/** The variant IDs of a public, enabled, zero-cost `opencode` row in OpenCode's own listing; undefined when it is not one or its list is incomplete. */
function freeVariants(rows: readonly NativeModelRow[], ref: string): readonly string[] | undefined {
  const row = rows.find(({ providerID, id }) => `${String(providerID)}/${String(id)}` === ref);
  const zero = (tier: { input?: unknown; output?: unknown; cache?: { read?: unknown; write?: unknown } }) => tier.input === 0 && tier.output === 0
    && (tier.cache === undefined || (tier.cache.read === 0 && tier.cache.write === 0));
  const free = row?.providerID === 'opencode' && row.enabled === true && row.settings?.apiKey === 'public'
    && Array.isArray(row.cost) && row.cost.length > 0 && row.cost.every(zero);
  const variants = Array.isArray(row?.variants) && row.variants.every((variant) => typeof variant?.id === 'string')
    ? (row.variants as { id: string }[]).map(({ id }) => id) : undefined;
  return free ? variants : undefined;
}

test('spawn, free model chosen by the session: a tool call, an approval, reasoning and usage, with no credentials', { skip: skipReason, timeout }, async (t) => {
  const place = scratch('free-spawn');
  writeFileSync(join(place.workspace, 'opencode.json'), JSON.stringify({ $schema: 'https://opencode.ai/config.json', permission: { edit: 'ask' } }));
  writeFileSync(join(place.workspace, 'notes.txt'), 'status: alpha\n');
  // PATH, HOME and TMPDIR only: no provider variable, no saved account, no providerEnv.
  const opened = await openInstance({ credentials: 'harness-login', homePath: place.home, env: baseEnvironment(place.home) });
  await withCleanup(async () => {
    const { readiness, state, reported } = await authenticationOf(t, opened.instance);
    t.diagnostic(`opencode ${readiness.version}; readiness ${readiness.status}; state ${state.status}/${state.method}`);
    assert.equal(readiness.status, 'ready');
    assert.deepEqual([reported?.route, reported?.connections, reported?.modelProvider], ['harness_login', [], { id: 'opencode', active: true }]);
    assert.deepEqual(state, { status: 'authenticated', method: 'harness_login' });
    const session = await opened.createSession(place.workspace, FREE_MODEL);
    const edit = await liveTurn(session, 'Read notes.txt, then use your edit tool to change "alpha" to "beta" in it. Reply DONE.');
    const kinds = assertLiveTurn(edit);
    t.diagnostic(`model ${FREE_MODEL}; items ${kinds.join(',')}; approvals ${edit.events.filter((event) => event.type === 'request.opened').length}; reasoning items ${reasoningOf(edit)}`);
    assert.ok(kinds.includes('file_change'), 'OpenCode\'s edit became a file change');
    assert.ok(edit.events.some((event) => event.type === 'request.opened'), 'OpenCode asked before editing');
    assert.match(readFileSync(join(place.workspace, 'notes.txt'), 'utf8'), /beta/u);
  }, () => opened.dispose(), () => place.remove());
});

test('attach, free model chosen by OpenCode\'s own configuration: the application\'s keyless server answers a turn', { skip: skipReason, timeout }, async (t) => {
  const place = scratch('free-attach');
  mkdirSync(join(place.home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(place.home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: FREE_MODEL }));
  writeFileSync(join(place.workspace, 'README.md'), '# Free model smoke\n');
  const server = await startOwnServer({ cwd: place.workspace, env: baseEnvironment(place.home) });
  const opened = await openInstance({ server: { kind: 'attach', url: server.url, password: server.password } });
  await withCleanup(async () => {
    const { readiness, state, reported } = await authenticationOf(t, opened.instance);
    t.diagnostic(`opencode ${readiness.version}; readiness ${readiness.status}; state ${state.status}/${state.method}`);
    assert.equal(readiness.status, 'ready');
    assert.deepEqual(reported?.modelProvider, { id: 'opencode', active: true });
    const session = await opened.createSession(place.workspace, null);
    const turn = await liveTurn(session, 'List the files in this directory with your tools, then reply with their names.');
    const kinds = assertLiveTurn(turn);
    t.diagnostic(`items ${kinds.join(',')}; reasoning items ${reasoningOf(turn)}`);
    assert.ok(kinds.some((kind) => !['user_message', 'assistant_message', 'reasoning'].includes(kind)), 'OpenCode ran a tool');
  }, () => opened.dispose(), () => server.stop(), () => place.remove());
});

test('the installed OpenCode publishes no route or event type the native surface inventory does not classify, and no identifier the '
  + 'generated set lacks', { skip: skipReason, timeout }, async (t) => {
  const place = scratch('surface');
  const server = await startOwnServer({ cwd: place.workspace, env: baseEnvironment(place.home) });
  await withCleanup(async () => {
    const response = await fetch(`${server.url}/openapi.json`, { headers: { authorization: `Basic ${Buffer.from(`opencode:${server.password}`).toString('base64')}` } });
    assert.equal(response.status, 200);
    const document = await response.json();
    const routes = openCodeDocumentRoutes(document);
    const classified = new Set(Object.keys(SURFACE_INVENTORY.operations));
    t.diagnostic(`installed routes ${routes.length}; inventory ${classified.size}; no longer published ${[...classified].filter((route) => !routes.includes(route)).join(', ') || 'none'}`);
    const events = openCodeDocumentEvents(document);
    t.diagnostic(`installed event types ${events.length}; inventory ${Object.keys(SURFACE_INVENTORY.events).length}`);
    // The inventory test's own check, over what the installed OpenCode advertises.
    const undecided = surfaceInventoryProblems(SURFACE_INVENTORY, { documentRoutes: routes, documentEvents: events, recordedEvents: [], recordedRequests: [] },
      () => true).filter((problem) => problem.endsWith(': no disposition'));
    assert.deepEqual(undecided, [], 'a route or event type the installed OpenCode publishes needs a decision in the inventory');
    // The identifiers generated at build time decide before this document is read; the installed one may only add to them.
    const installed = openCodeIdentifierSchema(document);
    assert.ok(installed, 'the installed OpenCode\'s document declares components and paths');
    const unknown = (members: ReadonlySet<string>, generated: readonly string[]) => [...members].filter((name) => !generated.includes(name)).sort();
    t.diagnostic(`installed identifier members ${installed.members.size}; generated ${OPENCODE_RECORDED_IDENTIFIERS.length}`);
    assert.deepEqual({ identifiers: unknown(installed.members, OPENCODE_RECORDED_IDENTIFIERS), vocabulary: unknown(installed.vocabulary, OPENCODE_RECORDED_VOCABULARY) },
      { identifiers: [], vocabulary: [] }, 'the installed OpenCode declares members the generated set lacks: record its document and run pnpm generate:identifiers');
  }, () => server.stop(), () => place.remove());
});

test('free model: a branch through the first turn is OpenCode\'s own fork, and the last turn reverts, undoes and is kept', { skip: skipReason, timeout }, async (t) => {
  const place = scratch('free-fork');
  const opened = await openInstance({ credentials: 'harness-login', homePath: place.home, env: baseEnvironment(place.home) });
  await withCleanup(async () => {
    const configuration = openCodeSelectedConfiguration([{ key: 'model', optionId: FREE_MODEL }]);
    const bindings: AgentSessionBinding[] = [];
    const record = (binding: AgentSessionBinding) => { bindings.push(binding); };
    const session = await opened.instance.adapter.createSession({ sessionId: parseAgentSessionId('live-fork-root'), workingDirectory: place.workspace,
      configuration, onBindingCreated: record });
    const anchors: string[] = [];
    for (const prompt of ['Reply with the single word ONE. Do not use tools.', 'Reply with the single word TWO. Do not use tools.']) {
      const turn = await liveTurn(session, prompt);
      assertLiveTurn(turn);
      anchors.push(String(turn.events.at(-1)?.providerRefs?.historyAnchor));
    }
    const branching = opened.instance.adapter.branching;
    if (branching.kind !== 'through_turn') assert.fail('OpenCode branches through a turn');
    const root = bindings[0]!;
    const branched = await branching.branchSession({ sessionId: parseAgentSessionId('live-fork-branch'), workingDirectory: place.workspace,
      configuration, onBindingCreated: record,
      source: { sessionId: parseAgentSessionId('live-fork-root'), binding: root,
        throughTurn: { turnId: parseAgentTurnId('1'), historyAnchor: parseAgentProviderHistoryAnchor(anchors[0]!) } } });
    t.diagnostic(`fork ${bindings[1]?.conversationId} from ${root.conversationId}`);
    assert.equal(bindings.length, 2);
    assert.notEqual(bindings[1]?.conversationId, root.conversationId);
    assertLiveTurn(await liveTurn(branched, 'Reply with the single word THREE. Do not use tools.'));
    await branched.close({ reason: 'idle' });
    assert.ok(session.operations.kind === 'supported');
    const statuses: string[] = [];
    for (const operationId of ['revert-last-turn', 'undo-revert', 'revert-last-turn', 'keep-revert']) {
      const result = await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`live-${operationId}-${statuses.length}`),
        invocation: { invocationId: parseAgentOperationInvocationId(`live-${operationId}-${statuses.length}`), operationId: parseAgentOperationId(operationId),
          expectedRevision: 1, values: [] } });
      statuses.push(result.status === 'failed' ? `failed ${result.error?.code}` : result.status);
    }
    t.diagnostic(`revert ${statuses.join(', ')}`);
    assert.deepEqual(statuses, ['completed', 'completed', 'completed', 'completed']);
    await session.close({ reason: 'idle' });
  }, () => opened.dispose(), () => place.remove());
});

test('free model: a plan turn leaves OpenCode\'s session on the agent it held, after the turn and after close', { skip: skipReason, timeout }, async (t) => {
  const place = scratch('free-plan');
  mkdirSync(join(place.home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(place.home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: FREE_MODEL }));
  const server = await startOwnServer({ cwd: place.workspace, env: baseEnvironment(place.home) });
  const opened = await openInstance({ server: { kind: 'attach', url: server.url, password: server.password } });
  await withCleanup(async () => {
    const bindings: AgentSessionBinding[] = [];
    const session = await opened.instance.adapter.createSession({ sessionId: parseAgentSessionId('live-plan-restore'), workingDirectory: place.workspace,
      configuration: openCodeSelectedConfiguration([]), onBindingCreated: (binding) => { bindings.push(binding); } });
    assertLiveTurn(await liveTurn(session, 'Reply with the single word READY. Do not use tools.'));
    const agent = async () => ((await server.read(`/api/session/${bindings[0]!.conversationId}`, place.workspace)) as { data?: { agent?: string } }).data?.agent;
    const before = await agent();
    const execution = session.startTurn({ turnId: parseAgentTurnId('live-plan'), interactionMode: 'plan',
      parts: [{ type: 'text', text: 'Reply with the single word PLANNED. Do not use tools.' }] });
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') t.diagnostic('the plan turn asked; it ends unanswered');
    }
    const afterTurn = await agent();
    await session.close({ reason: 'idle' });
    const afterClose = await agent();
    t.diagnostic(`agent before ${before}; after the plan turn ${afterTurn}; after close ${afterClose}`);
    assert.notEqual(afterTurn, 'plan');
    assert.deepEqual([afterTurn, afterClose], [before ?? 'build', before ?? 'build']);
  }, () => opened.dispose(), () => server.stop(), () => place.remove());
});

test('free model: the prompt after a staged revert deletes the reverted turn from OpenCode\'s own history, leaving nothing to undo', { skip: skipReason, timeout }, async (t) => {
  const place = scratch('free-revert');
  mkdirSync(join(place.home, '.config', 'opencode'), { recursive: true });
  writeFileSync(join(place.home, '.config', 'opencode', 'opencode.json'), JSON.stringify({ model: FREE_MODEL }));
  const server = await startOwnServer({ cwd: place.workspace, env: baseEnvironment(place.home) });
  const opened = await openInstance({ server: { kind: 'attach', url: server.url, password: server.password } });
  await withCleanup(async () => {
    const bindings: AgentSessionBinding[] = [];
    const session = await opened.instance.adapter.createSession({ sessionId: parseAgentSessionId('live-revert-history'), workingDirectory: place.workspace,
      configuration: openCodeSelectedConfiguration([{ key: 'model', optionId: FREE_MODEL }]), onBindingCreated: (binding) => { bindings.push(binding); } });
    const prompts = async () => ((await server.read(`/api/session/${bindings[0]!.conversationId}/message?type=user&order=asc`, place.workspace)) as
      { data: { id: string }[] }).data.map((message) => message.id);
    const anchors: string[] = [];
    for (const word of ['ONE', 'TWO']) {
      const turn = await liveTurn(session, `Reply with the single word ${word}. Do not use tools.`);
      assertLiveTurn(turn);
      anchors.push(String(turn.events.at(-1)?.providerRefs?.historyAnchor));
    }
    assert.deepEqual(await prompts(), anchors, 'OpenCode holds both prompts, which are the turns\' history anchors');
    assert.ok(session.operations.kind === 'supported');
    const operate = async (operationId: string, index: number) => {
      if (session.operations.kind !== 'supported') throw new Error('OpenCode offers its revert');
      const result = await session.operations.invokeOperation({ observationTurnId: parseAgentTurnId(`live-history-${index}`),
        invocation: { invocationId: parseAgentOperationInvocationId(`live-history-${index}`), operationId: parseAgentOperationId(operationId),
          expectedRevision: 1, values: [] } });
      return result.status === 'failed' ? `failed ${result.error?.code}` : `${result.status} ${result.outputText ?? ''}`;
    };
    assert.match(await operate('revert-last-turn', 0), /^completed .*sending the next prompt, deletes them for good\.$/u);
    assertLiveTurn(await liveTurn(session, 'Reply with the single word THREE. Do not use tools.'));
    const after = await prompts();
    t.diagnostic(`prompts before ${anchors.length}; after the next prompt ${after.length}; second turn kept ${after.includes(anchors[1]!)}`);
    assert.equal(after[0], anchors[0], 'the first turn is kept');
    assert.ok(!after.includes(anchors[1]!), 'the next prompt deleted the reverted turn for good');
    assert.equal(after.length, 2, 'the first turn and the new prompt remain');
    assert.equal(await operate('undo-revert', 1), 'failed opencode_revert_nothing_staged', 'nothing is left to undo');
    assert.deepEqual(await prompts(), after, 'the refused undo changed nothing');
    await session.close({ reason: 'idle' });
  }, () => opened.dispose(), () => server.stop(), () => place.remove());
});

test('free models omit a carried variant on switch', { skip: skipReason, timeout }, async (t) => {
  const { first, second, variant } = CARRIED;
  const place = scratch('free-carried', { ownWorkspace: true });
  // Each resource is cleaned up once acquired, whichever acquisition after it fails.
  let server: Awaited<ReturnType<typeof startOwnServer>> | undefined;
  let opened: Awaited<ReturnType<typeof openInstance>> | undefined;
  let session: AgentProviderSession | undefined;
  await withCleanup(async () => {
    server = await startOwnServer({ cwd: place.workspace, env: baseEnvironment(place.home) });
    opened = await openInstance({ server: { kind: 'attach', url: server.url, password: server.password } });
    const listed = ((await server.read('/api/model', place.workspace)) as { data?: NativeModelRow[] }).data ?? [];
    const [firstMenu, secondMenu] = [freeVariants(listed, first), freeVariants(listed, second)];
    if (!firstMenu?.includes(variant) || !secondMenu || secondMenu.includes(variant)) {
      t.skip(`no free pair: ${first} listing ${variant} and ${second} not listing it, both free in OpenCode's listing`);
      return;
    }
    const { version } = await opened.instance.checkReadiness();
    t.diagnostic(`opencode ${version}; ${first} lists ${firstMenu.join(',')}; ${second} lists ${secondMenu.join(',')}`);
    session = await opened.instance.adapter.createSession({ sessionId: parseAgentSessionId('live-carried-variant'), workingDirectory: place.workspace,
      configuration: openCodeSelectedConfiguration([{ key: 'model', optionId: first }, { key: 'variant', optionId: variant }]),
      onBindingCreated: () => undefined });
    assertLiveTurn(await liveTurn(session, 'Reply with the single word ONE. Do not use tools.'));
    const control = session.configuration;
    if (control.kind !== 'selectable') assert.fail('OpenCode\'s session configuration is selectable');
    const catalog = await control.listConfiguration();
    const model = catalog.fields.find(({ key }) => key === 'model');
    assert.ok(model?.fieldKind === 'single_select');
    const selected = await control.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: catalog.revision,
      expectedFieldRevision: model.revision, value: { fieldKind: 'single_select', optionId: second } } });
    const warnings = (selected.outputs ?? []).flatMap((output) => output.kind === 'event' && output.event.type === 'runtime.warning'
      ? [output.event.payload.code] : []);
    t.diagnostic(`selection of ${second}: ${selected.status}; warnings ${warnings.join(',') || 'none'}`);
    assert.equal(selected.status, 'completed');
    assertLiveTurn(await liveTurn(session, 'Reply with the single word TWO. Do not use tools.'));
  }, () => session?.close({ reason: 'shutdown' }), () => opened?.dispose(), () => server?.stop(), () => place.remove());
});
