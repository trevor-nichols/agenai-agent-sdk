// ------------------------------------------------------------------------------------------------
//                displayPolicyIsolation.test.ts - Keep Cursor identifiers outside display policy
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentSessionId, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { CURSOR_DEFAULT_OPTION } from '../src/index.js';
import { createScriptedCursorSdk, type CursorFixture } from '../src/testing/index.js';
import { syntheticModels } from '../src/testing/fixtures/syntheticModels.js';
import { collect, events, fakeKey, nativeOptions, selected, sessionInput, turn } from './support.js';
import { withCredentialRoute } from './support/credentialRoutes.js';
import { recordings } from './support/recordings.js';
import { leaf, visit } from './support/wire.js';

const policies: Readonly<Record<string, ProviderDisplayPolicy>> = {
  refuse: () => undefined,
  throw: () => { throw new Error('Fixture display policy refused text.'); },
};

function machineReferences(outputs: readonly AgentProviderOutput[]) {
  const identifiers = new Set<string>();
  function retain(fields: object | undefined) {
    for (const [key, value] of Object.entries(fields ?? {})) {
      if (typeof value === 'string' && !/^cursor-(?:child-step|unbound-task|provisional-ref)-[a-f\d]{32}(?::.*)?$/u.test(value)) {
        identifiers.add(JSON.stringify([key, value]));
      }
    }
  }
  for (const output of outputs) {
    if (output.kind === 'artifact') retain(output.providerRefs);
    if (output.kind !== 'event') continue;
    const { event, evidence } = output;
    retain(event.providerRefs);
    if (evidence?.source === 'cursor.native_identifiers' && evidence.data && typeof evidence.data === 'object') retain(evidence.data);
    if (event.type === 'item.started' || event.type === 'item.updated' || event.type === 'item.completed') {
      if (event.payload.itemKind === 'mcp_tool_call') retain(event.payload.details);
    }
    retain({ sessionId: event.sessionId, turnId: event.turnId });
  }
  return [...identifiers].sort();
}

async function replay(recording: CursorFixture, ordered: boolean, policy?: ProviderDisplayPolicy) {
  const sdk = createScriptedCursorSdk(recording, { ordered });
  const seen: Parameters<ProviderDisplayPolicy>[] = [];
  return withCredentialRoute('none', sdk, async ({ instance }) => {
    const catalog = await instance.configuration!.listConfiguration();
    const session = await instance.adapter.createSession(sessionInput);
    const outputs = await collect(session.startTurn(turn).outputs);
    const observed = events(outputs);
    const last = observed.at(-1);
    assert(last?.type === 'turn.completed');
    assert.equal(last.payload.outcome, recording.result.status === 'error' ? 'failed'
      : recording.result.status === 'cancelled' ? 'canceled' : 'completed');
    assert.deepEqual(sdk.calls.wire, recording.rows);
    return { catalog, binding: session.binding, references: machineReferences(outputs), observed, seen,
      ingress: sdk.calls.ingress, writes: { create: sdk.calls.create.map(nativeOptions), send: sdk.calls.send, effects: sdk.calls.effects } };
  }, policy === undefined ? {} : { displayPolicy(value, context) { seen.push([value, context]); return policy(value, context); } });
}

const catalogIdentifiers = (catalog: AgentConfigurationCatalog) => catalog.fields.map((field) => {
  assert(field.fieldKind === 'single_select');
  return { key: field.key, current: field.currentValue, options: field.options.map(({ optionId }) => optionId) };
});

test('refusing display policies preserve every recording’s machine identifiers and native settlement', async (t) => {
  const counts: number[] = [];
  for (const recording of recordings) {
    const nativeIds = new Set(visit(recording, (value, path) => typeof value === 'string'
      && /^(?:id|.*_id|.*Id|.*Identifier|resume|toolName)$/u.test(String(path.at(-1))))
      .map((path) => leaf(recording, path)));
    let cases = 0;
    for (const ordered of [false, true]) {
      const control = await replay(recording, ordered);
      assert.equal(control.binding.conversationId, recording.agentId);
      for (const [refusal, policy] of Object.entries(policies)) {
        const actual = await replay(recording, ordered, policy);
        const probe = JSON.stringify({ origin: recording.origin, ordered, refusal });
        assert.deepEqual(actual.binding, control.binding, probe);
        assert.deepEqual(actual.references, control.references, probe);
        assert.deepEqual(actual.ingress, control.ingress, probe);
        assert.deepEqual(actual.writes, control.writes, probe);
        assert.deepEqual(catalogIdentifiers(actual.catalog), catalogIdentifiers(control.catalog), probe);
        const planStepIds = (source: typeof actual) => source.observed.flatMap((event) =>
          event.type === 'turn.plan.updated' ? [event.payload.steps.map(({ stepId }) => stepId)] : []);
        assert.deepEqual(planStepIds(actual), planStepIds(control), probe);
        assert(actual.catalog.fields.some((field) => field.fieldKind === 'single_select'
          && field.options.some(({ optionId, label }) => optionId === 'composer-fixture' && label === 'Cursor option')), probe);
        for (const [value, context] of actual.seen) {
          assert.equal(context.kind, 'display', probe);
          assert(!nativeIds.has(value), `${probe} passed native identifier ${value} to display policy`);
          assert(!['tool.name', 'tool.kind', 'mcp.server', 'mcp.tool', 'recording.mode', 'command.signal'].includes(context.field), probe);
        }
        for (const event of actual.observed) if (event.type === 'collaboration.updated') {
          assert.equal(event.payload.node.title, 'Cursor subagent', probe);
        }
        cases++;
      }
    }
    counts.push(cases);
    t.diagnostic(`${recording.origin}: ${cases} policy cases`);
  }
  assert.deepEqual(counts, [4, 4, 4, 4, 4, 4, 4, 4, 4, 4]);
});

test('refusing policies preserve nonportable MCP IDs and warn only for an exact private optional ID', async () => {
  const serverId = 'native-mcp-server-with-surrounding-whitespace ';
  const callId = 'native-mcp-call';
  const args = { providerIdentifier: serverId, toolName: fakeKey };
  const recording = { ...recordings[7]!, rows: [
    { source: 'delta' as const, payload: { type: 'tool-call-started', callId, toolCall: { type: 'mcp', args } } },
    { source: 'delta' as const, payload: { type: 'tool-call-completed', callId, toolCall: { type: 'mcp', args,
      result: { status: 'success', value: { content: [], isError: false } } } } },
  ] };
  let cases = 0;
  for (const policy of Object.values(policies)) for (const ordered of [false, true]) {
    const sdk = createScriptedCursorSdk(recording, { ordered });
    const seen: string[] = [];
    await withCredentialRoute('option', sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = await collect(session.startTurn(turn).outputs);
      const observed = events(output);
      const end = observed.at(-1);
      assert(end?.type === 'turn.completed' && end.payload.outcome === 'completed');
      const item = observed.find((event) => event.type === 'item.completed');
      assert(item?.type === 'item.completed' && item.payload.itemKind === 'mcp_tool_call');
      assert.equal(item.providerRefs?.itemId, callId);
      assert(machineReferences(output).includes(JSON.stringify(['mcpServerId', serverId])));
      assert(!JSON.stringify(output).includes(fakeKey));
      const warnings = observed.filter((event) => event.type === 'runtime.warning'
        && event.payload.code === 'cursor_optional_identifier_private');
      assert.equal(warnings.length, 1);
      assert(!seen.includes(serverId));
      assert.deepEqual(sdk.calls.wire, recording.rows);
      cases++;
    }, { displayPolicy(value, context) { seen.push(value); return policy(value, context); } });
  }
  assert.equal(cases, 4);
});

test('both refusing policies leave every catalog option selectable with the original Cursor values', async (t) => {
  const recording = recordings[0]!;
  const unnamedParameter = 'native-parameter-without-a-display-label';
  const unnamedOption = 'native-option-without-a-display-label';
  const unlistedModel = 'unlisted-current-native-model-id';
  const models = [...syntheticModels, { id: 'native-extra-model', displayName: 'Extra model',
    parameters: [{ id: unnamedParameter, values: [{ value: unnamedOption }] }] }];
  const choose = (key: string, optionId: string) => ({
    key, fieldRevision: 1, value: { fieldKind: 'single_select', optionId },
  } as const);
  const create = async (policy?: ProviderDisplayPolicy) => {
    const native = createScriptedCursorSdk(recording);
    const sdk = { ...native, Cursor: { ...native.Cursor, models: { async list() { return models; } } } };
    const seen: Parameters<ProviderDisplayPolicy>[] = [];
    return withCredentialRoute('none', sdk, async ({ instance }) => {
      const catalog = await instance.configuration!.listConfiguration();
      let cases = 0;
      if (policy) for (const field of catalog.fields) {
        assert(field.fieldKind === 'single_select');
        for (const { optionId } of field.options) {
          const selection = [choose(field.key, optionId)];
          const parameterId: string | undefined = field.key.startsWith('model-param.') ? field.key.slice('model-param.'.length) : undefined;
          const hasParam: boolean = parameterId !== undefined && optionId !== CURSOR_DEFAULT_OPTION;
          const model: string | undefined = hasParam ? models.find(({ parameters }) => parameters?.some(({ id, values }) =>
            id === parameterId && values.some(({ value }) => value === optionId)))?.id : undefined;
          if (hasParam) {
            assert(model, optionId);
            selection.unshift(choose('model', model));
          }
          const session = await instance.adapter.createSession({ ...sessionInput,
            sessionId: parseAgentSessionId(`session:display-option:${cases}`),
            configuration: { ...selected, selections: selection } });
          assert.deepEqual(native.calls.create.at(-1)?.model, {
            id: model ?? (field.key === 'model' && optionId !== CURSOR_DEFAULT_OPTION ? optionId : 'auto'),
            ...(hasParam ? { params: [{ id: parameterId, value: optionId }] } : {}),
          });
          if (field.key === 'auto-review') assert.equal(native.calls.create.at(-1)?.local?.autoReview,
            optionId === CURSOR_DEFAULT_OPTION ? undefined : optionId === 'enabled');
          await session.close({ reason: 'idle' });
          cases++;
        }
      }
      const session = await instance.adapter.createSession({ ...sessionInput,
        configuration: { ...selected, selections: [choose('model', unlistedModel)] } });
      assert.equal(session.configuration.kind, 'selectable');
      const current = await session.configuration.listConfiguration();
      return { catalog, current, cases, seen };
    }, policy ? {
      displayPolicy(value, context) {
        seen.push([value, context]);
        return policy(value, context);
      },
    } : {});
  };
  const control = await create();
  const expected = catalogIdentifiers(control.catalog);
  assert.equal(expected.find(({ key }) => key === 'model')?.options.length, 12);
  for (const [refusal, policy] of Object.entries(policies)) {
    const actual = await create(policy);
    assert.deepEqual(catalogIdentifiers(actual.catalog), expected, refusal);
    assert.deepEqual(catalogIdentifiers(actual.current), catalogIdentifiers(control.current), refusal);
    for (const [value, context] of actual.seen) {
      assert.equal(context.kind, 'display');
      // An unnamed parameter value is its own label, so it reaches the policy as label input only.
      assert(![unnamedParameter, unlistedModel].includes(value) && (value !== unnamedOption || context.field === 'configuration.label'),
        `identifier reached policy: ${value}`);
    }
    const model = actual.current.fields.find(({ key }) => key === 'model');
    assert(model?.fieldKind === 'single_select');
    assert.deepEqual(model.options.find(({ optionId }) => optionId === unlistedModel),
      { optionId: unlistedModel, label: 'Cursor option' });
    for (const field of actual.catalog.fields) {
      if (field.key === 'auto-review') continue;
      assert(field.fieldKind === 'single_select');
      if (field.key !== 'model') assert.equal(field.label, 'Model parameter');
      assert(field.options.every(({ optionId, label }) => optionId === CURSOR_DEFAULT_OPTION || label === 'Cursor option'), field.key);
    }
    assert.equal(actual.cases, expected.reduce((sum, { options }) => sum + options.length, 0));
    t.diagnostic(`${refusal}: ${actual.cases} catalog options selected`);
  }
});
