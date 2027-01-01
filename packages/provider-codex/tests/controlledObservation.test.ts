// ------------------------------------------------------------------------------------------------
//                controlledObservation.test.ts - Correlation on the same wire reader as Codex v1
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { parseCodexControlReceipt } from '../src/controlReceipt.js';
import type { CodexJsonObject } from '../src/node/protocol.js';
import { controls as scriptedControls, pair as approvedPair, settings } from './support/controlledPeer.js';
import { waitUntil } from './support/providerExecutionReader.js';
import { controlledObservation as fixture, observationThread, report } from './support/selectionTurn.js';

const { threadId, turnId, sandbox, active, opening } = observationThread;
const local = { environmentId: 'local', cwd: '/fixture', runtimeWorkspaceRoots: ['/fixture'] };
const pair = { model: 'chosen', modelProvider: 'openai', effort: 'low' };

test('requests and live updates can disprove turn ownership without becoming turn boundaries', () => {
  for (const [method, id, rejected] of [
    ['item/fileChange/requestApproval', 'foreign-turn', true],
    ['item/tool/requestUserInput', 'foreign-turn', true],
    ['item/tool/call', 'foreign-turn', true],
    ['item/tool/call', null, true],
    ['item/tool/call', '[redacted]', true],
    ['item/tool/call', turnId, false],
    ['item/permissions/requestApproval', null, true],
    ['item/commandExecution/requestApproval', '[redacted]', true],
    ['mcpServer/elicitation/request', 'foreign-turn', true],
    ['mcpServer/elicitation/request', null, false],
    ['item/commandExecution/requestApproval', turnId, false],
    ['future/request', 'foreign-turn', false],
    ['currentTime/read', 'foreign-turn', false],
    ['model/rerouted', 'foreign-turn', true],
    ['model/rerouted', turnId, false],
  ] as const) {
    const run = fixture();
    run.dispatch();
    if (method === 'model/rerouted') run.watch.received({ method, params: { threadId, turnId: id,
      fromModel: 'chosen', toModel: 'other', reason: 'capacity' } });
    else run.watch.received({ id: 'prompt', method, params: { threadId, turnId: id } });
    run.reply();
    assert.equal(run.invalidated(), rejected, method);
    run.boundary('turn/completed');
    const { receipt } = run.finish();
    assert.doesNotMatch(JSON.stringify(receipt), /foreign-turn|\[redacted\]/u);
  }
});

// ------------------------------------------------------------------------------------------------
//                Opening and ownership
// ------------------------------------------------------------------------------------------------

test('a contradictory setting before the opening reply stays latched only on its own thread', () => {
  const changes: CodexJsonObject[] = [
    { model: 'replaced' }, { serviceTier: null }, { approvalPolicy: 'never' }, { approvalsReviewer: 'auto_review' },
    { collaborationMode: { settings: { model: null } } },
    { sandboxPolicy: { ...sandbox, networkAccess: true } }, { activePermissionProfile: { id: ':workspace' } },
  ];
  for (const change of changes) {
    const { watch, update, invalidated } = fixture();
    update(change);
    update({ ...pair, sandboxPolicy: sandbox, serviceTier: 'priority' });
    assert.equal(invalidated(), false);
    watch.received({ id: 'opening', result: opening });
    assert.equal(invalidated(), true);
  }
  const ok = fixture();
  ok.update({ model: 'replaced' }, 'child');
  ok.update({ effort: 'high', serviceTier: 'priority', collaborationMode: { mode: 'plan' } });
  ok.update({ collaborationMode: { settings: { reasoning_effort: 'medium' } } });
  ok.dispatch();
  assert.equal(ok.invalidated(), false);
});

test('optional native environment selections never expand the approved workspace before input', () => {
  for (const environments of [null, [], [local]]) {
    const run = fixture();
    run.update({ environments });
    run.dispatch({ ...opening, thread: { ...opening.thread, environments } });
    run.update({ environments });
    run.reply();
    run.boundary('turn/completed');
    const { receipt, reports } = run.finish();
    assert.equal(receipt.invalidation, undefined);
    assert.deepEqual(reports, []);
  }
  for (const environments of [
    {}, [null], [local, local], [{ ...local, environmentId: 'other' }],
    [{ environmentId: 'local', cwd: local.cwd }], [{ ...local, runtimeWorkspaceRoots: null }],
    [{ ...local, cwd: '/other' }], [local, { ...local, environmentId: 'other', runtimeWorkspaceRoots: ['/extra'] }],
  ]) {
    assert.throws(() => fixture().dispatch({ ...opening, thread: { ...opening.thread, environments } }),
      { reason: { code: 'mismatch', phase: 'open', field: 'access', action: 'stop' } });
    const run = fixture();
    run.update({ environments });
    run.update({ environments: [local] });
    run.watch.received({ id: 'opening', result: opening });
    assert.equal(run.invalidated(), true);
  }
});

test('an observed environment conflict survives a later correction without disclosing private values', () => {
  for (const changed of [{ ...local, environmentId: 'private-id' },
    { ...local, cwd: '/private' }, { ...local, runtimeWorkspaceRoots: ['/fixture', '/private'] }]) {
    const run = fixture();
    run.dispatch();
    run.reply();
    run.update({ environments: [changed], sandboxPolicy: sandbox });
    run.update({ environments: [local], sandboxPolicy: sandbox });
    run.boundary('turn/completed');
    const { receipt } = run.finish();
    assert.equal(receipt.invalidation?.field, 'access');
    assert.equal(receipt.fields.find((field) => field.field === 'access')?.outcome, 'mismatch');
    assert.equal(receipt.terminal, 'completed');
    assert.doesNotMatch(JSON.stringify(receipt), /private|\/fixture|runtimeWorkspaceRoots|environmentId/u);
  }
});

test('completion before receipt seals the window and preserves v1 and scoped turn fields', () => {
  const run = fixture();
  run.dispatch();
  run.update({
    ...pair, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandboxPolicy: sandbox, serviceTier: 'priority',
    collaborationMode: { mode: 'default', settings: { model: 'chosen', reasoning_effort: 'low', developer_instructions: 'private' } },
  });
  run.boundary('turn/completed');
  run.snapshot();
  run.update({ ...pair, effort: 'high' });
  run.reply();
  const { legacy, receipt, reports } = run.finish();
  assert.equal(run.invalidated(), false);
  assert.equal(receipt.invalidation, undefined);
  assert.equal(legacy.kind, 'reported');
  assert.equal(legacy.observed.reasoningEffort, 'low');
  assert.deepEqual(receipt.ids, { sessionId: threadId, requestId: 'request', turnId });
  assert.deepEqual(reports.map((report) => report.field), [
    'model', 'reasoningEffort', 'approvalPolicy', 'approvalsReviewer', 'access', 'serviceTier', 'collaboration',
  ]);
  assert.ok(reports.every((report) => report.source === 'thread/settings/updated' && report.timing === 'during_run'));
  for (const report of reports) assert.equal(receipt.fields.find((field) => field.field === report.field)?.outcome, 'matched');
  assert.doesNotMatch(JSON.stringify(receipt), /private|developer_instructions|networkAccess/u);
});

for (const scenario of [
  'before reply', 'after reply', 'both completions before reply', 'protected turn',
  'overflow before reply', 'overflow after reply', 'overflow foreign only', 'overflow candidates', 'overflow duplicate terminal',
] as const) {
  test(`only confirmed turn conflicts survive competing boundaries (${scenario})`, () => {
    const run = fixture(value => scenario === 'protected turn' && value === turnId);
    run.dispatch();
    const overflow = scenario.startsWith('overflow');
    if (scenario === 'overflow candidates' || scenario === 'overflow duplicate terminal') {
      for (let i = 0; i < AGENT_PROTOCOL_COLLECTION_MAX_LENGTH; i++) run.boundary('turn/completed', `foreign-turn-${i}`);
      run.boundary('turn/completed');
      run.reply();
      run.snapshot();
      if (scenario === 'overflow duplicate terminal') run.boundary('turn/completed');
    } else if (overflow) {
      if (scenario === 'overflow after reply') run.reply();
      // Each update contributes two details, model and effort.
      for (let i = 0; i <= AGENT_PROTOCOL_COLLECTION_MAX_LENGTH / 2; i++) run.update(pair);
      run.boundary('turn/started', 'foreign-turn');
      run.snapshot(scenario === 'overflow foreign only' ? 'foreign-turn' : turnId);
      if (scenario !== 'overflow after reply') run.reply();
      run.boundary('turn/completed');
    } else {
      run.boundary('turn/completed', 'foreign-turn');
      if (scenario === 'after reply' || scenario === 'protected turn') run.reply();
      run.snapshot();
      if (scenario === 'before reply') run.reply();
      run.boundary('turn/completed');
      if (scenario === 'both completions before reply') run.reply();
    }
    assert.equal(run.invalidated(), true);
    const { legacy, receipt, reports } = run.finish('invalidated');
    assert.deepEqual(legacy, { kind: 'unavailable', reason: 'ambiguous_turn' });
    assert.equal(receipt.invalidation?.code, overflow ? 'incomplete' : 'ambiguous');
    assert.equal(receipt.terminal, 'completed');
    assert.deepEqual(reports, []);
    const disclosed = !['overflow foreign only', 'overflow candidates', 'overflow duplicate terminal', 'protected turn'].includes(scenario);
    assert.deepEqual(receipt.ids, disclosed ? { sessionId: threadId, requestId: 'request', turnId } : { sessionId: threadId });
    assert.deepEqual(receipt.observations.filter(fact => fact.kind === 'conflict'), disclosed
      ? [{ kind: 'conflict', field: 'model', source: 'thread/started', timing: 'during_run' }] : []);
    assert.equal(receipt.fields.find(entry => entry.field === 'model')?.outcome, disclosed ? 'mismatch' : 'matched');
    assert.doesNotMatch(JSON.stringify(receipt), /private-model|foreign-turn/u);
  });
}

test('a mismatched start and reply never authorize provisional observations', () => {
  const run = fixture();
  run.dispatch();
  run.update(pair);
  run.boundary('turn/started', 'different');
  run.reply();
  assert.equal(run.invalidated(), true);
  run.boundary('turn/completed');
  const { legacy, receipt, reports } = run.finish();
  assert.equal(legacy.kind, 'unavailable');
  assert.equal(receipt.invalidation?.code, 'ambiguous');
  assert.equal(receipt.ids.turnId, undefined);
  assert.deepEqual(reports, []);
});

// ------------------------------------------------------------------------------------------------
//                Active reads, retries and contradictions
// ------------------------------------------------------------------------------------------------

test('only a correlated active read can fill gaps, without borrowing sticky permissions or tier', () => {
  for (const source of ['active', 'late', 'unrelated', 'history', 'idle', 'canceled', 'other-thread', 'started']) {
    const run = fixture();
    run.dispatch();
    run.reply();
    const controller = new AbortController();
    run.watch.beginRead('read', controller.signal);
    if (source === 'canceled') controller.abort();
    if (source === 'late') run.boundary('turn/completed');
    const thread = { ...active, environments: [local], sandboxPolicy: sandbox, serviceTier: 'priority', approvalsReviewer: 'user',
      ...(source !== 'active' && { turns: [{ id: 'previous', status: 'completed' }] }),
      ...(source !== 'active' && source !== 'history' && { model: 'different', reasoningEffort: 'high' }),
      ...(source === 'other-thread' && { id: 'sibling' }),
      ...(source === 'idle' && { status: { type: 'idle' } }) };
    if (source === 'started') run.watch.received({ method: 'thread/started', params: { thread } });
    else run.watch.received({ id: source === 'unrelated' ? 'unrequested' : 'read', result: { thread } });
    if (source !== 'late') run.boundary('turn/completed');
    const { reports, receipt } = run.finish();
    assert.equal(receipt.observations.some((fact) => fact.kind === 'conflict'), false, source);
    assert.deepEqual(reports.map((report) => report.field), source === 'active' ? ['model', 'reasoningEffort'] : [], source);
    assert.ok(reports.every((report) => report.source === 'thread/read'));
  }
});

test('thread/started requires an active turn on this thread and an agreeing reply', () => {
  for (const scenario of ['no turn', 'other thread', 'other turn', 'idle', 'unknown', 'workspace']) {
    const run = fixture();
    run.dispatch();
    const thread = {
      ...active, model: 'different', turns: [{ id: turnId, status: 'inProgress' }],
      ...(scenario === 'no turn' && { turns: [] }),
      ...(scenario === 'other thread' && { id: 'other' }),
      ...(scenario === 'other turn' && { turns: [{ id: 'other', status: 'inProgress' }] }),
      ...(scenario === 'idle' && { status: { type: 'idle' } }),
      ...(scenario === 'unknown' && { model: null, reasoningEffort: null }),
      ...(scenario === 'workspace' && { model: active.model, cwd: '/private' }),
    };
    run.watch.received({ method: 'thread/started', params: { thread } });
    run.reply();
    run.boundary('turn/completed');
    const { receipt, reports } = run.finish();
    assert.equal(run.invalidated(), scenario === 'workspace' || scenario === 'other turn', scenario);
    if (scenario === 'other turn') {
      assert.equal(receipt.invalidation?.code, 'ambiguous');
      assert.equal(receipt.ids.turnId, undefined);
    }
    assert.deepEqual(reports, [], scenario);
    assert.deepEqual(receipt.observations.filter(fact => fact.kind === 'conflict'), scenario === 'workspace'
      ? [{ kind: 'conflict', field: 'access', source: 'thread/started', timing: 'during_run' }] : [], scenario);
  }
});

test('a matching active snapshot cannot restore steering or extend evidence after idle', () => {
  const run = fixture();
  run.dispatch();
  run.reply();
  run.update(pair);
  assert.equal(run.watch.allowsSteer(turnId), true);
  run.watch.received({ method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } });
  const thread = { ...active, turns: [{ id: turnId, status: 'inProgress' }] };
  run.watch.received({ method: 'thread/started', params: { thread } });
  run.update({ ...pair, model: 'later' });
  assert.equal(run.watch.allowsSteer(turnId), false);
  run.boundary('turn/completed');
  assert.deepEqual(run.finish().reports.map(report => report.field), ['model', 'reasoningEffort']);
});

for (const [source, scope] of [
  ['thread/started', 'current'], ['thread/started', 'current after idle'], ['thread/started', 'history after idle'],
  ['thread/read', 'history'], ['thread/read', 'current after idle'], ['thread/read', 'history after idle'],
] as const) {
  for (const field of ['model', 'reasoningEffort', 'neither'] as const) {
    test(`an active ${source} snapshot can only contradict controls (${field}, ${scope})`, async (t) => {
      const end = Promise.withResolvers<void>();
      const named = scope.startsWith('current');
      let thread: CodexJsonObject;
      const { peer, execute } = await scriptedControls(t, {
        turn: ({ threadId, turnId }) => {
          thread = {
            id: threadId, status: { type: 'active', activeFlags: [] }, modelProvider: 'openai',
            model: field === 'model' ? 'private-model' : approvedPair.model,
            reasoningEffort: field === 'reasoningEffort' ? 'medium' : approvedPair.reasoningEffort,
            turns: named ? [{ id: turnId, status: 'inProgress', items: [] }]
              : [{ id: 'previous', status: 'completed', items: [] }],
          };
          const idle = { method: 'thread/status/changed', params: { threadId, status: { type: 'idle' } } };
          const before = scope.endsWith('after idle') ? [idle] : [];
          if (source === 'thread/read') return { terminalAfter: end.promise, afterReceipt: before };
          const frames = [...before, { method: source, params: { thread } }];
          return field === 'reasoningEffort' ? { beforeReceipt: frames } : { afterReceipt: frames };
        },
        reads: { 'thread/read': () => ({ result: { thread } }) },
      });
      const result = execute();
      if (source === 'thread/read') {
        try {
          await waitUntil(() => peer.receipts(source).length === 1, 'the active metadata reply');
        } finally {
          end.resolve();
        }
      }
      const { outputs, receipt } = await result;
      assert.deepEqual(peer.writes('thread/read').map(({ params }) => params),
        source === 'thread/read' ? [{ threadId: receipt.ids.sessionId, includeTurns: false }] : []);
      const legacy = report(outputs);
      assert.equal(legacy.kind, 'unavailable');
      assert.equal(legacy.reason, 'missing_settings');
      const replay = parseCodexControlReceipt(JSON.parse(JSON.stringify(receipt)));
      const conflict = scope === 'history after idle' ? 'neither' : field;
      assert.deepEqual(replay.observations.filter(fact => 'source' in fact && fact.source === source),
        conflict === 'neither' ? [] : [{ kind: 'conflict', field, source, timing: 'during_run' }]);
      assert.doesNotMatch(JSON.stringify(replay), /private-model/u);
      assert.equal(replay.fields.find(entry => entry.field === 'model')?.outcome, conflict === 'model' ? 'mismatch' : 'matched');
      assert.equal(replay.fields.find(entry => entry.field === 'reasoningEffort')?.outcome,
        conflict === 'reasoningEffort' ? 'mismatch' : 'unavailable');
      assert.equal(replay.invalidation?.code, conflict === 'neither' ? undefined : 'mismatch');
      assert.equal(legacy.admission, named && conflict !== 'neither' ? 'invalidated' : 'checked_before_send');
    });
  }
}

test('a correlated active read can disprove the workspace, but never confirm access', () => {
  const changes: CodexJsonObject[] = [
    { cwd: '/private' }, { runtimeWorkspaceRoots: ['/fixture', '/private'] },
    { environments: [{ ...local, environmentId: 'private-id' }] },
    { environments: [{ ...local, cwd: '/private' }] },
    { environments: [{ ...local, runtimeWorkspaceRoots: ['/private'] }] },
  ];
  for (const change of changes) {
    const run = fixture();
    run.dispatch();
    run.reply();
    run.watch.beginRead('read', new AbortController().signal);
    const thread = { ...active, cwd: '/fixture', environments: [local], sandboxPolicy: sandbox, ...change };
    run.watch.received({ id: 'read', result: { thread } });
    run.update({ ...pair, environments: [local], sandboxPolicy: sandbox });
    run.boundary('turn/completed');
    const { receipt, reports } = run.finish();
    assert.equal(receipt.terminal, 'completed');
    assert.equal(receipt.invalidation?.field, 'access');
    assert.equal(receipt.fields.find((field) => field.field === 'access')?.outcome, 'mismatch');
    assert.deepEqual(receipt.observations.filter((entry) => entry.kind === 'conflict'),
      [{ kind: 'conflict', field: 'access', source: 'thread/read', timing: 'during_run' }]);
    assert.deepEqual(reports.filter((entry) => entry.field === 'access').map((entry) => entry.source),
      ['thread/settings/updated']);
    assert.doesNotMatch(JSON.stringify(receipt), /private|\/fixture|runtimeWorkspaceRoots|environmentId/u);
  }
});

test('a conflict survives a correction, retries and reroutes retain order, and child evidence stays separate', () => {
  const run = fixture();
  run.dispatch();
  run.watch.received({ method: 'thread/started', params: { thread: { ...active, id: 'child' } } });
  run.update(pair, 'child');
  run.update({ ...pair, effort: 'high' });
  run.watch.received({ method: 'error', params: { threadId, turnId, willRetry: true } });
  run.reply();
  for (const owner of ['child', threadId]) {
    run.watch.received({ method: 'model/rerouted', params: { threadId: owner, turnId,
      fromModel: 'chosen', toModel: 'other', reason: 'private' } });
  }
  run.update(pair);
  run.boundary('turn/completed');
  const { legacy, receipt, reports } = run.finish();
  assert.equal(legacy.kind, 'conflict');
  assert.equal(receipt.fields.find((entry) => entry.field === 'reasoningEffort')?.outcome, 'mismatch');
  assert.deepEqual(reports.map((entry) => entry.value), ['chosen', 'high', 'chosen', 'low']);
  assert.deepEqual(receipt.observations.filter((event) => event.timing === 'during_run').map((event) => event.kind),
    ['bind', 'child', 'reported', 'reported', 'retry', 'reroute', 'reported', 'reported', 'invalidate', 'settle']);
  assert.doesNotMatch(JSON.stringify(receipt), /private/u);
});

test('a private access contradiction invalidates even a successful turn without leaking roots', () => {
  const run = fixture();
  run.dispatch();
  run.reply();
  run.update({ sandboxPolicy: { ...sandbox, writableRoots: ['/private'] } });
  run.update({ sandboxPolicy: sandbox });
  run.boundary('turn/completed');
  const { receipt } = run.finish();
  assert.equal(receipt.invalidation?.field, 'access');
  assert.equal(receipt.fields.find((entry) => entry.field === 'access')?.outcome, 'mismatch');
  assert.equal(receipt.terminal, 'completed');
  assert.doesNotMatch(JSON.stringify(receipt), /private|writableRoots/u);
});

test('a later correction cannot erase either a private sandbox contradiction or a dropped tier', async (t) => {
  const { execute } = await scriptedControls(t, { turn: ({ threadId }) => ({
    afterReceipt: [
      settings(threadId, { sandboxPolicy: { type: 'readOnly', networkAccess: true }, serviceTier: null }),
      settings(threadId),
    ],
  }) });
  const { receipt } = await execute({
    ...approvedPair, access: { kind: 'sandbox', mode: 'read-only' }, serviceTier: { kind: 'listed', id: 'priority' },
  }, ['access', 'serviceTier']);
  const saved = parseCodexControlReceipt(JSON.parse(JSON.stringify(receipt)));
  assert.equal(saved.terminal, 'completed');
  assert.equal(saved.invalidation?.field, 'access');
  assert.deepEqual(saved.observations.filter((fact) => fact.kind === 'conflict'), [
    { kind: 'conflict', field: 'access', source: 'thread/settings/updated', timing: 'during_run' },
    { kind: 'conflict', field: 'serviceTier', source: 'thread/settings/updated', timing: 'during_run' },
  ]);
  for (const field of ['access', 'serviceTier']) {
    const row = saved.fields.find((entry) => entry.field === field);
    assert.equal(row?.required, true);
    assert.equal(row.outcome, 'mismatch');
    assert.equal(row.reason, 'conflict');
    assert.ok(saved.observations.some((fact) => fact.kind === 'reported' && fact.field === field
      && fact.source === 'thread/settings/updated'));
  }
  assert.doesNotMatch(JSON.stringify(saved), /sandboxPolicy|networkAccess/u);
});

test('a primary interrupt and later invalidation do not replace a racing native completion', () => {
  const run = fixture();
  run.dispatch();
  run.reply();
  const interrupt = (id: string) => run.watch.sent({ method: 'turn/interrupt', params: { threadId, turnId: id } });
  interrupt('other');
  assert.equal(run.observer.receipt().canceled, false);
  interrupt(turnId);
  run.boundary('turn/completed');
  const { receipt } = run.finish('invalidated');
  assert.equal(receipt.canceled, true);
  assert.equal(receipt.invalidation?.code, 'stale');
  assert.equal(receipt.terminal, 'completed');
});

test('a protected model withholds every provisional value but preserves field conflicts', () => {
  const run = fixture((value) => value === 'protected-model');
  run.dispatch();
  run.reply();
  run.update({ ...pair, model: 'protected-model', serviceTier: null });
  run.update({ ...pair, serviceTier: 'priority' });
  run.boundary('turn/completed');
  const { receipt, reports } = run.finish();
  assert.equal(receipt.invalidation?.code, 'incomplete');
  assert.deepEqual(reports, []);
  assert.deepEqual(receipt.fields.filter((entry) => entry.outcome === 'mismatch').map((entry) => entry.field),
    ['model', 'serviceTier']);
  assert.doesNotMatch(JSON.stringify(receipt), /protected-model/u);
});

test('an active read with null effort contradicts an explicit choice even after a matching update', () => {
  const run = fixture();
  run.dispatch();
  run.reply();
  run.watch.beginRead('read', new AbortController().signal);
  run.watch.received({ id: 'read', result: { thread: { ...active, reasoningEffort: null } } });
  run.update(pair);
  run.boundary('turn/completed');
  const { receipt } = run.finish();
  assert.equal(receipt.fields.find((entry) => entry.field === 'reasoningEffort')?.outcome, 'mismatch');
  assert.deepEqual(receipt.observations.filter((fact) => fact.kind === 'conflict'),
    [{ kind: 'conflict', field: 'reasoningEffort', source: 'thread/read', timing: 'during_run' }]);
});

test('a silent thread and an overflowing thread both withhold effort confirmation', () => {
  for (const count of [0, 101]) {
    const run = fixture();
    run.dispatch();
    run.reply();
    for (let i = 0; i < count; i++) run.update(pair);
    if (count) run.update({ serviceTier: null });
    run.boundary('turn/completed');
    const { receipt, reports } = run.finish();
    assert.equal(receipt.fields.find((entry) => entry.field === 'reasoningEffort')?.outcome, 'unavailable');
    assert.equal(receipt.fields.find((entry) => entry.field === 'serviceTier')?.outcome, count ? 'mismatch' : 'matched');
    assert.equal(receipt.invalidation?.code, count === 0 ? undefined : 'incomplete');
    assert.deepEqual(reports, []);
  }
});

test('the scripted driver delivers one v1 terminal alongside a separately replayable contradictory receipt', async (t) => {
  const { peer, execute } = await scriptedControls(t, { turn: ({ threadId, turnId }) => ({
    beforeReceipt: [settings(threadId, { effort: 'medium' })],
    afterReceipt: [
      { method: 'model/rerouted', params: { threadId, turnId, fromModel: approvedPair.model, toModel: 'another', reason: 'capacity' } },
      settings(threadId),
    ],
  }) });
  const { receipt, outputs } = await execute(approvedPair);
  const legacy = report(outputs);
  assert.equal(legacy.kind, 'conflict');
  assert.equal(legacy.reason, 'settings_disagree');
  const [write] = peer.writes('turn/start');
  assert.equal(peer.writes('turn/start').length, 1);
  assert.deepEqual(receipt.ids, { sessionId: legacy.threadId, turnId: legacy.turnId, requestId: write?.id });
  assert.equal(receipt.fields.find((entry) => entry.field === 'reasoningEffort')?.outcome, 'mismatch');
  assert.deepEqual(receipt.observations.filter((event) => event.kind === 'reroute'),
    [{ kind: 'reroute', timing: 'during_run', from: approvedPair.model, to: 'another' }]);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.cleanup, 'confirmed');
  assert.deepEqual(parseCodexControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
});
