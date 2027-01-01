// ------------------------------------------------------------------------------------------------
//                controlRunReceipt.test.ts - Cursor Local callback and single-send receipt boundaries
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { ControlError, controlReason, createControlReceipt } from '@agen-ai/provider-kit';

import { cursorControlSchema, parseCursorControlReceipt } from '../src/controlReceipt.js';
import {
  cursorControlFields, type CursorControlField, type CursorControlMenu, type CursorControlSelection,
} from '../src/controlTypes.js';
import { prepareCursorControls } from '../src/node/controlPreparation.js';

const model = { id: 'tern' };
const runOptions = {
  maxSteps: true, maxOutputTokens: true, toolApproval: true, mcpElicitation: true,
  abortOnCancel: true, structuredOutputModels: [model.id],
};
const menu: CursorControlMenu = {
  version: 1, fields: cursorControlFields, tools: [], settingSources: [], sandboxEnabled: [false],
  models: [model.id, 'other'].map(id => ({ id, displayName: id, aliases: [id + '-alias'], parameters: [], variants: [] })),
  modes: ['agent', 'plan'], exclusions: [], runOptions,
};
const sessionId = parseAgentSessionId('approved');
const callbacks = { toolApproval: 'host', mcpElicitation: 'host' } as const;
const preferences = { ...callbacks, maxSteps: 8, maxOutputTokens: 900, abortOnCancel: true } as const;
const selection = {
  model, settingSources: [], enableAgentRetries: false, ...preferences, mode: 'plan',
} as const satisfies CursorControlSelection;

function prepare(choice: unknown, catalog = menu, structuredOutput?: 'session' | 'turn', requireBeforeInput: CursorControlField[] = []) {
  return prepareCursorControls({ selection: choice as CursorControlSelection, menu: catalog, sessionId, structuredOutput, requireBeforeInput });
}

function unsupported(field: CursorControlField) {
  return (error: unknown) => error instanceof ControlError && error.reason.field === field
    && error.reason.phase === 'prepare' && error.reason.code === 'unsupported';
}

const { provider, fields, schemaRevision } = cursorControlSchema;
// The shared engine produces well-formed counterexamples independently of Cursor chronology.
const generic = { provider, fields, schemaRevision };
const proposal = { proposalRevision: 'proposal', launchId: 'launch', runtime: { route: 'api_key', version: 'fixture' } };
const create = [
  { field: 'model', destination: 'AgentOptions.model', value: model },
  { field: 'settingSources', destination: 'AgentOptions.local.settingSources', value: [] },
  { field: 'enableAgentRetries', destination: 'AgentOptions.local.enableAgentRetries', value: false },
  { field: 'toolApproval', destination: 'AgentOptions.local.onToolApproval', value: 'host' },
  { field: 'mcpElicitation', destination: 'AgentOptions.local.onMcpElicitation', value: 'host' },
] as const;
const send = [
  { field: 'mode', destination: 'agent.send.mode', value: 'plan' },
  { field: 'maxSteps', destination: 'agent.send.limits.maxSteps', value: 8 },
  { field: 'maxOutputTokens', destination: 'agent.send.limits.maxOutputTokens', value: 900 },
  { field: 'structuredOutput', destination: 'agent.send.outputSchema', value: true },
  { field: 'abortOnCancel', destination: 'agent.send.signal', value: true },
] as const;

function open(schema = cursorControlSchema, writes: readonly (typeof create)[number][] = create) {
  const observer = createControlReceipt(schema, { ...proposal, selection: prepare(selection, menu, 'turn').fields });
  for (const { field, destination, value } of writes) observer.sent(field, destination, value);
  observer.bind({ sessionId: 'local-agent' });
  return observer;
}

test('each native option needs its own positive menu entry and remains unavailable for required readback', () => {
  const { runOptions: _options, ...legacy } = menu;
  assert.deepEqual(prepare({ model }, legacy).fields, { model });
  for (const key of Object.keys(preferences) as (keyof typeof preferences)[]) {
    const choice = { model, [key]: preferences[key] };
    assert.deepEqual(prepare(choice).fields, choice);
    assert.throws(() => prepare(choice, legacy), unsupported(key));
    assert.throws(() => prepare(choice, { ...menu, runOptions: { ...runOptions, [key]: false } }), unsupported(key));
    assert.throws(() => prepare(choice, menu, undefined, [key]), unsupported(key));
  }
  for (const key of ['toolApproval', 'mcpElicitation', 'abortOnCancel'] as const) {
    for (const value of [false, null, 1, 'enabled', {}, key === 'abortOnCancel' ? 'host' : true]) {
      const choice = { model, [key]: value };
      assert.throws(() => prepare(choice), ControlError);
      assert.throws(() => createControlReceipt(cursorControlSchema, { ...proposal, selection: choice }), TypeError);
    }
  }
});

test('step and token limits honor independent integer bounds in preparation and replay', () => {
  for (const [key, maximum] of [['maxSteps', 4_294_967_295], ['maxOutputTokens', Number.MAX_SAFE_INTEGER]] as const) {
    for (const value of [1, maximum]) {
      const choice = { model, [key]: value };
      const observer = createControlReceipt(cursorControlSchema, { ...proposal, selection: prepare(choice).fields });
      const receipt = parseCursorControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
      assert.equal(receipt.fields.find(row => row.field === key)?.selected, value);
    }
    for (const value of [null, false, -1, -0, 0, 1.01, '1', Infinity, NaN, maximum + 1]) {
      const choice = { model, [key]: value };
      assert.throws(() => prepare(choice), ControlError);
      assert.throws(() => createControlReceipt(cursorControlSchema, { ...proposal, selection: choice }), TypeError);
    }
  }
});

test('only a private turn request for an eligible canonical model supplies the output marker', () => {
  const plain = prepare(selection);
  const structured = prepare(selection, menu, 'turn');
  assert.deepEqual(plain.fields, selection);
  assert.deepEqual(structured.fields, { ...selection, structuredOutput: true });
  assert.deepEqual(plain.catalog, structured.catalog);
  assert.equal(structured.interactionMode, 'plan');
  assert.throws(() => prepare(selection, menu, 'session'), unsupported('structuredOutput'));
  assert.throws(() => prepare(selection, menu, 'turn', ['structuredOutput']), unsupported('structuredOutput'));
  assert.throws(() => prepare({ model: { id: 'other' } }, menu, 'turn'), unsupported('structuredOutput'));
  const { runOptions: _options, ...legacy } = menu;
  assert.throws(() => prepare({ model }, legacy, 'turn'), unsupported('structuredOutput'));
  for (const structuredOutputModels of [[], ['other'], ['tern-alias'], ['TERN']]) {
    const catalog = { ...menu, runOptions: { ...runOptions, structuredOutputModels } };
    assert.throws(() => prepare(selection, catalog, 'turn'), unsupported('structuredOutput'));
  }
  for (const key of ['structuredOutput', 'outputSchema', 'output', 'limits', 'signal', 'onToolApproval', 'onMcpElicitation']) {
    for (const value of [true, { private: 'sentinel' }]) assert.throws(() => prepare({ model, [key]: value }), ControlError);
  }
});

test('revision 2 separates Local callback delivery and one atomic send from effective behavior', () => {
  const observer = open();
  observer.dispatch(send);
  observer.bind({ runId: 'primary', requestId: 'request' });
  observer.reported('model', 'Run.model', model);
  observer.settle('completed');
  observer.cleanup('confirmed');
  const receipt = parseCursorControlReceipt(JSON.parse(JSON.stringify(observer.receipt())));
  assert.deepEqual(receipt, observer.receipt());
  assert.equal(receipt.schemaRevision, 2);
  assert.equal(receipt.fields.length, 15);
  assert.deepEqual(receipt.observations.filter(fact => fact.kind === 'sent'),
    [...create, ...send].map(write => ({ kind: 'sent', timing: 'before_input', ...write })));
  for (const { field, value } of [...create.slice(1), ...send]) {
    const row = receipt.fields.find(entry => entry.field === field)!;
    assert.deepEqual([row.selected, row.scope, row.earliest, row.outcome],
      [value, create.some(entry => entry.field === field) ? 'session' : 'run', 'unavailable', 'unavailable']);
  }
  const { schemaRevision: _revision, ...untagged } = receipt;
  assert.throws(() => parseCursorControlReceipt(untagged), TypeError);
  assert.throws(() => parseCursorControlReceipt({ ...receipt, schemaRevision: 3 }), TypeError);
});

test('creation snapshots remain readable while agent binding requires every ordered callback registration', () => {
  const creating = createControlReceipt(cursorControlSchema, { ...proposal, selection: prepare(selection).fields });
  for (const { field, destination, value } of create) {
    creating.sent(field, destination, value);
    assert.deepEqual(parseCursorControlReceipt(creating.receipt()), creating.receipt());
  }
  for (const writes of [
    create.slice(0, -1), create.toSpliced(3, 1), create.toSpliced(3, 2, create[4], create[3]),
    create.toSpliced(2, 2, create[3], create[2]),
  ]) {
    const observer = open(generic, writes);
    observer.refuse(controlReason('denied', 'send'));
    assert.throws(() => parseCursorControlReceipt(observer.receipt()), TypeError);
  }
  const observer = open();
  observer.refuse(controlReason('stale', 'send'));
  observer.cleanup('confirmed');
  const receipt = parseCursorControlReceipt(observer.receipt());
  assert.deepEqual(receipt.observations.filter(event => event.kind === 'sent').map(event => event.field),
    create.map(write => write.field));
});

test('every send prefix is private and missing, reordered or interrupted batches cannot dispatch', () => {
  const draft = open(generic);
  for (const { field, destination, value } of send) {
    draft.sent(field, destination, value);
    assert.throws(() => parseCursorControlReceipt(draft.receipt()), TypeError);
  }
  for (const writes of [
    ...send.map((_, index) => send.toSpliced(index, 1)),
    ...send.slice(1).map((write, index) => send.toSpliced(index, 2, write, send[index]!)),
  ]) {
    const live = open();
    const before = live.receipt();
    assert.throws(() => live.dispatch(writes));
    assert.deepEqual(live.receipt(), before);
    const forged = open(generic);
    forged.dispatch(writes);
    assert.throws(() => parseCursorControlReceipt(forged.receipt()), TypeError);
  }
  const interrupted = open(generic);
  interrupted.sent(send[0].field, send[0].destination, send[0].value);
  interrupted.reported('model', 'agent.model', model);
  interrupted.dispatch(send.slice(1));
  assert.throws(() => parseCursorControlReceipt(interrupted.receipt()), TypeError);
});

test('portable evidence rejects private callback and output payloads, forged destinations and false readback', () => {
  const observer = open();
  observer.dispatch(send);
  const receipt = observer.receipt();
  for (const { field } of [...create.slice(3), ...send.slice(1)]) {
    for (const change of [{ value: { private: 'sentinel' } }, { destination: 'agent.send.private' }, { value: undefined }]) {
      const observations = receipt.observations.map(event => event.kind === 'sent' && event.field === field
        ? { ...event, ...change } : event);
      assert.throws(() => parseCursorControlReceipt({ ...receipt, observations }), TypeError);
    }
    const forged = receipt.fields.map(row => row.field === field ? { ...row, reason: 'confirmed', outcome: 'matched' } : row);
    assert.throws(() => parseCursorControlReceipt({ ...receipt, fields: forged }), TypeError);
    assert.throws(() => observer.reported(field, 'Run.model', true), TypeError);
  }
});
