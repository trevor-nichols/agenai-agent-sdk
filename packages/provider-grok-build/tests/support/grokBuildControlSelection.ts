// ------------------------------------------------------------------------------------------------
//                grokBuildControlSelection.ts - Scripted ACP peer for Grok model and effort selection
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import test, { type TestContext } from 'node:test';

import { createAcpClient } from '@agen-ai/acp-transport';
import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, createControlReceipt } from '@agen-ai/provider-kit';

import { grokBuildControlSchema, parseGrokBuildControlReceipt } from '../../src/controlReceipt.js';
import type { GrokBuildControlMenu, GrokBuildControlSelection } from '../../src/controlTypes.js';
import { createGrokBuildAcpExtensionRegistry } from '../../src/node/acpExtensions.js';
import { createGrokBuildOwnershipGate } from '../../src/node/controls/ownership.js';
import { reserveGrokBuild, type GrokBuildExecution } from '../../src/node/controls/runtime.js';
import { recordGrokBuildValue } from '../../src/node/nativeShape.js';

export const cwd = '/test/project';
export const primary = 'grok-code';
export const fast = 'grok-fast';
const levels = ['low', 'high'];
export const modelRows = [
  { modelId: primary, name: 'Grok Code', _meta: {
    supportsReasoningEffort: true, totalContextTokens: 100_000, reasoningEffort: 'low',
    reasoningEfforts: levels.map(value => ({ value, id: 'effort-' + value, default: value === 'low' })),
  } },
  { modelId: fast, name: 'Fast', _meta: { supportsReasoningEffort: false } },
];
const launch = {
  version: '2.0.0', build: 'abc', channel: 'stable', platform: 'test', command: 'grok',
  permissionModes: ['default'], launchOptions: [], toolIds: [], denyRules: [], check() {},
} as const;

export function options(model: string, effort: string) {
  return [
    { id: 'model', type: 'select', name: 'Model', options: modelRows.map(row => ({ value: row.modelId, name: row.name })), currentValue: model },
    ...(model === fast ? [] : [{
      id: 'reasoning_effort', type: 'select', name: 'Effort', currentValue: effort,
      options: levels.map(name => ({ name, value: 'effort-' + name })),
    }]),
  ];
}

function execution(selection: GrokBuildControlSelection): GrokBuildExecution {
  const value = selection.effort?.slice(7);
  const observer = createControlReceipt(grokBuildControlSchema, {
    runtime: { version: '2.0.0', route: 'harness-login' }, launchId: randomUUID(), proposalRevision: 'rev-1',
    requireBeforeInput: selection.effort ? ['model', 'effort'] : ['model'],
    selection: {
      ...selection, ...(value && { effortValue: value }),
      samplingModel: selection.model === fast ? 'fast-sample' : 'sample-' + (value ?? 'low'),
    },
  });
  return {
    observer, selection, check() {}, sessionId: parseAgentSessionId('test-session'),
    expiresAtMs: Date.now() + 30_000, reserveSend: observer.dispatch,
  };
}

export type Fault = 'shared' | 'ignore' | 'rollback' | 'superseded' | 'wrong-sampling' | 'missing-effort' | 'busy' | 'late-change' | 'stale-catalog'
  | 'refresh' | 'replacement' | 'missing-marker' | 'missing-default' | 'changed-turns' | 'lost-turns' | 'null-display' | 'account' | 'early-conflict'
  | 'transient-options';
export type Claims = Record<string, unknown>;
interface FixtureClaims {
  approvedThreshold?: number;
  reportedThreshold?: (model: string, effort: string, read: number) => unknown;
  opening?: Claims;
  idle?: Claims;
  envelope?: Claims;
  afterIdle?: Claims;
  catalog?: (id: string, list: Claims) => Claims;
  beforeList?: Claims;
  beforeCatalogReply?: readonly Claims[];
  firstRead?: Claims;
  crossing?: (index: number, model: string, effort: string) => Claims[];
}

export function fixture(t: TestContext, trial?: { menu: GrokBuildControlMenu; model: string; effort?: string; permissionMode?: 'default' }, fault?: Fault,
  claims?: FixtureClaims) {
  const sessionId = randomUUID();
  const run = trial && execution({ reservationId: sessionId, model: trial.model, ...(trial.effort && { effort: trial.effort }),
    ...(trial.permissionMode && { permissionMode: trial.permissionMode }) });
  const { control } = reserveGrokBuild({
    reservationId: sessionId, workingDirectory: cwd, route: 'harness-login', check() {},
    launch: claims?.approvedThreshold === undefined ? launch : { ...launch, autoCompactThresholdPercent: claims.approvedThreshold },
    account() { if (fault === 'account') throw new ControlError('stale', 'send'); },
    ...(run && trial && { execution: run, menu: trial.menu }),
  });
  const { pairs } = control;
  const gate = createGrokBuildOwnershipGate(control);
  let model = trial?.model ?? primary;
  let effort = trial ? trial.effort ?? 'effort-low' : 'effort-high';
  let reads = 0;
  const info = () => ({
    sessionId, cwd, turnIndex: 0, turns: 3, resolvedModelId: fault === 'null-display' ? null : 'display-alias',
    context: { toolCallCount: 0, ...(claims?.reportedThreshold && { autoCompactThresholdPercent: claims.reportedThreshold(model, effort, reads) }) },
    model: model === fast ? 'fast-sample' : fault === 'shared' ? 'sample-high' : 'sample-' + effort.slice(7),
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const writes: { method: string; params: Record<string, string> }[] = [];
  const client = createAcpClient({
    stdin, stdout, schemaProfile: 'v0.11.4', schemaChannel: 'unstable', extensions: createGrokBuildAcpExtensionRegistry(),
    notificationHandlers: {
      'session/update': ({ method, params }) => {
        const frame = recordGrokBuildValue(params);
        gate.notification(method, frame, recordGrokBuildValue(frame.update));
      },
      '_x.ai/session_notification': ({ method, params }) => pairs.update(method, params),
      '_x.ai/models/update': ({ method, params }) => pairs.update(method, params),
    },
  });
  t.after(() => client.dispose());
  stdin.on('data', data => {
    const { id, method, params } = JSON.parse(String(data));
    writes.push({ method, params });
    let result;
    if (method === '_x.ai/models/list') {
      const availableModels = structuredClone(fault === 'stale-catalog' ? modelRows.slice(0, 1) : modelRows);
      if (fault === 'missing-marker') availableModels[0]!._meta.reasoningEfforts![0]!.default = false;
      if (fault === 'missing-default') delete availableModels[0]!._meta.reasoningEffort;
      const list = { currentModelId: model, defaultModelId: primary, availableModels };
      result = claims?.catalog?.(sessionId, list) ?? { result: list };
    } else if (method === '_x.ai/auth/info') {
      assert.deepEqual(params, {});
      result = { methodId: 'cached_token', principalId: 'test' };
    } else if (method === '_x.ai/session/info') {
      reads++;
      result = { ...claims?.envelope, result: {
        ...info(), ...claims?.idle, ...(reads === 1 && claims?.firstRead),
        ...(fault === 'busy' && { turnIndex: 1 }), ...(fault === 'late-change' && { model: 'fallback' }),
        ...(fault === 'changed-turns' && { turns: 4 }), ...(fault === 'lost-turns' && { turns: undefined }),
      } };
    } else {
      assert.equal(method, 'session/set_config_option');
      assert.equal(params.sessionId, sessionId);
      assert.equal(typeof params.value, 'string');
      if (params.configId === 'model') {
        model = fault === 'rollback' && writes.some(entry => entry.params.value === 'effort-high') ? fast : params.value;
        effort = 'effort-low';
      } else if (fault !== 'ignore' || params.value !== 'effort-low') effort = params.value;
      else effort = 'effort-high';
      result = { configOptions: options(model, effort) };
    }
    const refresh = method === '_x.ai/models/list' && (fault === 'refresh' || fault === 'replacement');
    const lines: Claims[] = [{ jsonrpc: '2.0', id, result }, ...(method === '_x.ai/session/info' && claims?.afterIdle ? [{
      jsonrpc: '2.0', method: 'session/update',
      params: { sessionId, update: { sessionUpdate: 'session_info_update', ...claims.afterIdle } },
    }] : []), ...(refresh ? [{
      jsonrpc: '2.0', method: '_x.ai/models/update',
      params: { currentModelId: model, defaultModelId: primary, availableModels: fault === 'refresh' ? modelRows : modelRows.slice(0, 1) },
    }] : [])];
    if (method === '_x.ai/models/list' && claims?.beforeCatalogReply) {
      lines.unshift(...claims.beforeCatalogReply.map(update => ({
        jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId, update },
      })));
    }
    if (method === '_x.ai/models/list' && claims?.beforeList) {
      lines.unshift({ jsonrpc: '2.0', method: '_x.ai/models/update', params: claims.beforeList });
    }
    if (method === '_x.ai/session/info' && claims?.crossing) {
      for (const update of claims.crossing(reads, model, effort).reverse()) {
        const route = update.sessionUpdate === 'model_changed' ? '_x.ai/session_notification' : 'session/update';
        lines.unshift({ jsonrpc: '2.0', method: route, params: { sessionId, update } });
      }
    }
    if (method === 'session/set_config_option' && !claims?.crossing && (!fault || fault === 'superseded' || fault === 'early-conflict')) {
      const update = { sessionUpdate: 'model_changed', model_id: model,
        ...(model !== fast && { reasoning_effort: fault ? 'low' : effort.slice(7) }) };
      const frame = { jsonrpc: '2.0', method: '_x.ai/session_notification', params: { sessionId, update } };
      if (fault === 'superseded') lines.push(frame);
      else lines.unshift(frame);
    }
    if (method === 'session/set_config_option' && fault === 'transient-options') {
      lines.unshift({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'config_option_update', configOptions: options(model, effort).slice(0, 1),
      } } });
    }
    setImmediate(() => stdout.write(lines.map(line => JSON.stringify(line) + '\n').join('')));
  });
  async function open() {
    const observer = run?.observer;
    if (trial?.permissionMode) observer?.sent('permissionMode', 'launch.permissionMode', trial.permissionMode);
    observer?.sent('reservationId', 'session/new._meta.sessionId', sessionId);
    pairs.sent();
    control.pending();
    gate.acknowledged();
    pairs.created({ configOptions: fault === 'missing-effort' ? options(model, effort).slice(0, 1) : options(model, effort) });
    control.owned();
    observer?.bind({ sessionId });
    observer?.reported('reservationId', '_x.ai/session/info', sessionId);
    await pairs.open(client, { ...info(), ...claims?.opening, ...(fault === 'wrong-sampling' && { model: 'fallback' }) }, { timeoutMs: 2_000 });
  }
  return { sessionId, open, pairs, control, gate, writes, observer: run?.observer };
}

export async function discover(t: TestContext, fault?: Fault) {
  const probe = fixture(t, undefined, fault);
  await probe.open();
  return probe.pairs.menu();
}

export function testGrokBuildCatalog() {
  test('before the first catalog reply, discovery accepts both an effort ID and its native value', async t => {
    const expected = await discover(t);
    for (const reasoning_effort of ['high', 'effort-high']) {
      const update = { sessionUpdate: 'model_changed', model_id: primary, reasoning_effort };
      const probe = fixture(t, undefined, undefined, { beforeCatalogReply: [update] });
      await probe.open();
      assert.deepEqual(probe.pairs.menu(), expected);
    }
  });

  test('contradictory pre-catalog values stop discovery before any setter, even after a correction', async t => {
    const matching = { sessionUpdate: 'model_changed', model_id: primary, reasoning_effort: 'high' };
    const conflict = { ...matching, reasoning_effort: 'low' };
    for (const beforeCatalogReply of [[conflict], [conflict, matching], [{ ...matching, model_id: fast }]]) {
      const probe = fixture(t, undefined, undefined, { beforeCatalogReply });
      await assert.rejects(probe.open(), ControlError);
      assert.deepEqual(probe.writes.map(entry => entry.method), ['_x.ai/models/list']);
      assert.throws(probe.pairs.menu, ControlError);
    }
  });

  for (const shape of ['direct', 'envelope', 'result'] as const) {
    test(`incomplete ${shape} model catalog headers stop discovery and Trial opening before selection`, async t => {
      const trial = { menu: await discover(t), model: primary, effort: 'effort-high' };
      for (const session of [undefined, trial]) {
        for (const _meta of [{ partial: true }, { nextCursor: 'more' }, { header: { truncated: true } }]) {
          const probe = fixture(t, session, undefined, { catalog: (_, list) => {
            if (shape === 'direct') return { ...list, _meta };
            return shape === 'envelope' ? { _meta, result: list } : { result: { ...list, _meta } };
          } });
          await assert.rejects(probe.open(), (error: unknown) => error instanceof ControlError
            && error.reason.code === 'incomplete' && error.reason.phase === (session ? 'open' : 'discover'));
          assert.deepEqual(probe.writes.map(write => write.method), ['_x.ai/models/list']);
          if (!session) assert.throws(probe.pairs.menu, ControlError);
        }
      }
    });
  }

  test('complete model catalog headers leave unrelated option payloads opaque', async t => {
    const probe = fixture(t, undefined, undefined, { catalog: (_, list) => ({
      _meta: { partial: false }, result: { ...list, _meta: { nextCursor: null },
        availableModels: modelRows.map(row => ({ ...row, header: { truncated: true } })) },
    }) });
    await probe.open();
    assert.deepEqual(probe.pairs.menu(), await discover(t));
  });

  test('session-scoped catalog replies must agree with the opening before any probe or input', async t => {
    const trial = { menu: await discover(t), model: primary, effort: 'effort-high', permissionMode: 'default' } as const;
    for (const detail of [{ turnIndex: 42 }, { turns: 4 }, { cwd: '/foreign' }, { sessionId: randomUUID() },
      { currentModelId: fast }, { reasoningEffort: 'low' }, { permissionMode: 'auto' }]) {
      for (const session of 'permissionMode' in detail ? [trial] : [trial, undefined]) {
        const probe = fixture(t, session, undefined, { catalog: (sessionId, list) => ({
          result: { ...list, _meta: { 'x.ai/sessionDetail': { sessionId, ...detail } } },
        }) });
        await assert.rejects(probe.open(), ControlError, JSON.stringify(detail));
        assert.deepEqual(probe.writes.map(write => write.method), ['_x.ai/models/list']);
        if (!session) assert.throws(probe.pairs.menu, ControlError);
        else if ('reasoningEffort' in detail || 'currentModelId' in detail) {
          const receipt = parseGrokBuildControlReceipt(probe.observer!.receipt());
          assert.ok(receipt.observations.some(fact => fact.kind === 'conflict' && fact.source === '_x.ai/models/list'));
        }
      }
    }
    const envelope = fixture(t, trial, undefined, { catalog: (sessionId, result) => ({ sessionId, runningPromptId: 'busy', result }) });
    await assert.rejects(envelope.open(), ControlError);
    const match = fixture(t, trial, undefined, { catalog: (sessionId, list) => ({ ...list, sessionId, cwd, turns: 3, reasoningEffort: 'high' }) });
    await match.open();
    await match.pairs.verifyIdle();
  });
}
