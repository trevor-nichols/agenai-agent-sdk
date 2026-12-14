// ------------------------------------------------------------------------------------------------
//                runSelectionCollector.test.ts - Reconcile bounded, turn-local Cursor observations
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT, createAgentProviderEvidence } from '@agen-ai/agent-runtime';
import { CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection } from '@agen-ai/provider-cursor';
import type { CursorRun } from '../src/node/options.js';
import { createCursorRunSelectionCollector } from '../src/node/runSelection.js';

type Reported = Extract<CursorRunSelection, { kind: 'reported' }>;
const agentId = 'agent-primary';
const runId = 'run-original';
const requestId = 'request-native';
const handle = { agentId, id: runId, requestId };
const result = { id: runId, requestId, status: 'finished' };
const init = { type: 'system', subtype: 'init', agent_id: agentId, run_id: runId };
const minimal = { id: 'tern-router' };
const fast = { id: 'fast', value: 'false' };
const context = { id: 'context', value: 'extended' };
const full = { ...minimal, params: [fast, context], maxMode: false };
const conflict = { kind: 'conflict', reason: 'model' };
const invalid = { kind: 'unavailable', reason: 'invalid' };
const limited = { kind: 'unavailable', reason: 'limit' };
const protectedReport = { kind: 'unavailable', reason: 'protected' };

function reported(source: Reported['source'], model: Reported['model']): Reported {
  return { kind: 'reported', agentId, runId, requestId, source, model };
}

function collect(run: unknown, settled: unknown, messages: readonly unknown[] = [], canPublish: (value: string) => boolean = () => true) {
  const collector = createCursorRunSelectionCollector(agentId);
  if (run !== undefined) collector.observeHandle(run);
  for (const message of messages) collector.observeInit(message);
  if (settled !== undefined) collector.observeResult(settled);
  const report = collector.report(canPublish);
  const attachment = createAgentProviderEvidence({ category: 'provider_event', source: CURSOR_RUN_SELECTION_SOURCE, data: report });
  assert.deepEqual(parseCursorRunSelection(JSON.parse(JSON.stringify(attachment))), report);
  if (report.kind === 'reported') {
    assert.ok(Object.isFrozen(report) && Object.isFrozen(report.model));
    if (report.model.params) {
      assert.ok(Object.isFrozen(report.model.params));
      for (const pair of report.model.params) assert.ok(Object.isFrozen(pair));
    }
  }
  return report;
}

function unexpected(): never {
  throw new Error('unexpected native access');
}

const legacy = { wait: unexpected, cancel: unexpected, steer: unexpected, stream: unexpected } satisfies CursorRun;
const selected = { ...result, model: full };

test('a repeated handle or result cannot replace the primary observation', () => {
  for (const duplicate of ['handle', 'result']) {
    const collector = createCursorRunSelectionCollector(agentId);
    collector.observeHandle(handle);
    collector.observeResult(selected);
    if (duplicate === 'handle') collector.observeHandle({ ...handle, id: 'queued' });
    else collector.observeResult({ ...result, model: minimal });
    assert.deepEqual(collector.report(() => true), invalid);
  }
});

test('an init after wait settlement can contradict the observed choice but cannot provide the choice', () => {
  const collector = createCursorRunSelectionCollector(agentId);
  collector.observeHandle(handle);
  collector.observeResult(selected);
  collector.observeInit({ ...init, model: { ...minimal, maxMode: true } });
  for (let index = 0; index < 500; index++) collector.observeInit({ ...init, model: full });
  assert.deepEqual(collector.report(() => true), conflict);
});

test('even a thrown value that cannot be inspected yields a reason-only report', () => {
  const error = Proxy.revocable({}, {});
  error.revoke();
  assert.deepEqual(collect({ ...handle, get agentId() { throw error.proxy; } }, selected), invalid);
  assert.deepEqual(collect(handle, selected, [], () => { throw error.proxy; }), protectedReport);
});

for (const [name, run, settled, reason] of [
  ['no handle', undefined, undefined, 'no_run'],
  ['no settled wait', handle, undefined, 'no_result'],
  ['legacy handle', legacy, selected, 'missing_identity'],
  ['missing bound agent', { id: runId }, selected, 'missing_identity'],
  ['missing handle ID', { agentId }, selected, 'missing_identity'],
  ['missing result ID', handle, { model: full }, 'missing_identity'],
  ['no native request ID', { agentId, id: runId }, { id: runId, model: full, modelCallId: requestId }, 'missing_identity'],
  ['init alone', handle, result, 'missing_model'],
] as const) test(`selection unavailable: ${name}`, () => {
  const messages = run ? [{ ...init, request_id: requestId, model: full }] : [];
  assert.deepEqual(collect(run, settled, messages), { kind: 'unavailable', reason });
});

for (const [reason, overrides] of [
  ['agent_id', { agentId: 'child', id: 'other-run', requestId: 'other-request' }],
  ['run_id', { id: 'other-run', requestId: 'other-request' }],
  ['request_id', { requestId: 'other-request' }],
] as const) test(`identity disagreement takes precedence: ${reason}`, () => {
  assert.deepEqual(collect({ ...handle, ...overrides, model: minimal }, selected), { kind: 'conflict', reason });
});

test('native selection preserves absence, explicit empty params and false, and either native request ID', () => {
  assert.deepEqual(collect({ ...handle, model: { ...minimal, params: undefined, maxMode: undefined } }, { id: runId }),
    reported('handle', minimal));
  const empty = { ...minimal, params: [], maxMode: false };
  assert.deepEqual(collect({ agentId, id: runId }, { ...result, model: empty }), reported('result', empty));
});

test('pair order does not affect agreement and the result determines publication order', () => {
  const forward = { ...full, maxMode: true };
  const reverse = { ...forward, params: [context, fast] };
  for (const [left, right] of [[forward, reverse], [reverse, forward]] as const) {
    assert.deepEqual(collect({ ...handle, model: left }, { ...result, model: right }), reported('handle_and_result', right));
  }
});

for (const [name, left, right] of [
  ['alias', { id: 'auto' }, minimal],
  ['omitted versus empty params', minimal, { ...minimal, params: [] }],
  ['omitted versus false maxMode', minimal, { ...minimal, maxMode: false }],
  ['changed maxMode', full, { ...full, maxMode: true }],
  ['missing pair', full, { ...full, params: [fast] }],
  ['renamed parameter', full, { ...full, params: [{ ...fast, id: 'Fast' }, context] }],
  ['different literal', full, { ...full, params: [{ ...fast, value: 'False' }, context] }],
  ['complementary fields', { ...minimal, params: [fast] }, { ...minimal, maxMode: false }],
] as const) test(`native model conflict: ${name}`, () => {
  assert.deepEqual(collect({ ...handle, model: left }, { ...result, model: right }), conflict);
  assert.deepEqual(collect({ ...handle, model: right }, { ...result, model: left }), conflict);
});

test('init compares overlapping claims without supplying missing fields on either native surface', () => {
  const messages = [init, { ...init, model: minimal }, { ...init, model: { ...full, params: [context, fast] } }];
  assert.deepEqual(collect(handle, selected, messages), reported('result', full));
  assert.deepEqual(collect({ ...handle, model: minimal }, result, messages), reported('handle', minimal));
});

for (const model of [{ id: 'auto' }, { ...minimal, params: [] }, { ...minimal, maxMode: true }]) {
  test(`contradictory matching init survives repeated matching messages: ${JSON.stringify(model)}`, () => {
    const matching = { ...init, model: full };
    const contrary = { ...init, model };
    assert.deepEqual(collect(handle, selected, [matching, matching, contrary, matching]), conflict);
    assert.deepEqual(collect(handle, selected, [contrary, matching, matching]), conflict);
  });
}

test('ignore child, queued, uncorrelated and unrelated messages before reading their model', () => {
  let reads = 0;
  const messages = [
    { agent_id: 'child' }, { run_id: 'queued' }, { agent_id: undefined }, { run_id: undefined },
    { type: 'assistant' }, { subtype: 'other' },
  ].map((fields) => ({ ...init, ...fields, get model() { reads++; return unexpected(); } }));
  assert.deepEqual(collect(handle, selected, messages), reported('result', full));
  assert.equal(reads, 0);
});

test('the SDK Run can expose prototype getters and unrelated outer fields must stay unread', () => {
  class Run {
    get id() { return runId; }
    get agentId() { return agentId; }
    get requestId() { return requestId; }
    get model() { return full; }
    get metadata() { return unexpected(); }
  }
  assert.deepEqual(collect(new Run(), { ...selected, get agentId() { return unexpected(); }, get usage() { return unexpected(); } },
    [{ ...init, model: full, get tools() { return unexpected(); } }]), reported('handle_and_result', full));
});

test('each observation snapshots shared native objects before they can change', () => {
  const collector = createCursorRunSelectionCollector(agentId);
  const model = structuredClone(full);
  const run = { ...handle, model };
  collector.observeHandle(run);
  run.id = 'replaced';
  model.params[0]!.value = 'true';
  collector.observeResult({ ...result, model });
  model.params[0]!.value = 'false';
  assert.deepEqual(collector.report(() => true), conflict);

  const second = createCursorRunSelectionCollector(agentId);
  second.observeHandle(handle);
  const message = structuredClone({ ...init, model });
  second.observeInit(message);
  message.model.maxMode = true;
  const settled = { ...result, model };
  second.observeResult(settled);
  settled.requestId = 'changed';
  model.params.pop();
  model.id = 'changed';
  assert.deepEqual(second.report(() => true), reported('result', full));
});

for (const [name, model] of [
  ['null', null], ['scalar', 'auto'], ['empty ID', { id: '' }], ['padded ID', { id: ' auto' }],
  ['unknown model field', { ...minimal, variant: 'future' }], ['nonboolean maxMode', { ...minimal, maxMode: 'false' }],
  ['nonarray params', { ...minimal, params: {} }], ['sparse params', { ...minimal, params: Array(1) }],
  ['malformed pair', { ...minimal, params: [null] }], ['duplicate ID', { ...minimal, params: [fast, fast] }],
  ['extra pair field', { ...minimal, params: [{ ...fast, variant: 'future' }] }],
  ['empty parameter ID', { ...minimal, params: [{ ...fast, id: '' }] }],
  ['empty value', { ...minimal, params: [{ ...fast, value: '' }] }],
  ['nonstring value', { ...minimal, params: [{ ...fast, value: false }] }],
  ['control in value', { ...minimal, params: [{ ...fast, value: 'fa\u0000lse' }] }],
  ['padded value', { ...minimal, params: [{ ...fast, value: 'false ' }] }],
  ['throwing getter', { ...minimal, get params() { return unexpected(); } }],
] as const) test(`malformed selection cannot fall back to the other surface: ${name}`, () => {
  assert.deepEqual(collect({ ...handle, model }, selected), invalid);
  assert.deepEqual(collect({ ...handle, model: full }, { ...result, model }), invalid);
});

test('the collector rejects accessor-backed parameters and entries without invoking them', () => {
  let reads = 0;
  const params = [fast];
  Object.defineProperty(params, '0', { enumerable: true, get() { reads++; return fast; } });
  class Params extends Array<typeof fast> {
    get 0() { reads++; return fast; }
  }
  for (const model of [{ ...minimal, params }, { ...minimal, get params() { reads++; return [fast]; } },
    { ...minimal, params: new Params(1) }]) {
    assert.deepEqual(collect({ ...handle, model }, selected), invalid);
    assert.deepEqual(collect(handle, { ...selected, model }), invalid);
    assert.deepEqual(collect(handle, selected, [{ ...init, model }]), invalid);
  }
  assert.equal(reads, 0);
});

test('invalid identities and throwing optional getters result in a reason alone', () => {
  for (const fields of [{ id: '' }, { requestId: 123 }, { agentId: 'a\nb' }]) {
    assert.deepEqual(collect({ ...handle, ...fields }, selected), invalid);
  }
  assert.deepEqual(collect({ ...handle, get model() { return unexpected(); } }, selected), invalid);
  assert.deepEqual(collect(handle, { ...selected, get requestId() { return unexpected(); } }), invalid);
  assert.deepEqual(collect(handle, selected, [{ ...init, get model() { return unexpected(); } }]), invalid);
});

test('check all candidate strings against late protection, including substrings and failing predicates', () => {
  for (const value of [agentId, runId, requestId, full.id, fast.id, fast.value, context.id, context.value]) {
    const collector = createCursorRunSelectionCollector(agentId);
    collector.observeHandle({ ...handle, model: full });
    collector.observeResult(selected);
    const learned = value.slice(1, -1);
    assert.deepEqual(collector.report((field) => !field.includes(learned)), protectedReport, value);
  }
  assert.deepEqual(collect(handle, selected, [], (field) => field === fast.value ? unexpected() : true), protectedReport);
  assert.deepEqual(collect(handle, { ...selected, id: 'blocked' }, [], (field) => field !== 'blocked'), protectedReport);
  assert.deepEqual(collect(handle, { ...result, model: { id: 'prefix[REDACTED]suffix' } }), protectedReport);
});

test('allow 100 pairs and reject excessive counts before reading any entry', () => {
  const params = Array.from({ length: 100 }, (_, i) => ({ id: String(i), value: 'v' }));
  const model = { ...minimal, params };
  assert.deepEqual(collect(handle, { ...result, model }), reported('result', model));
  let reads = 0;
  const oversized = Object.defineProperty(Array(101), 0, { get() { reads++; return unexpected(); } });
  assert.deepEqual(collect(handle, { ...result, model: { ...minimal, params: oversized } }), limited);
  assert.equal(reads, 0);
});

test('measure the complete serialized report in UTF-8, including JSON escaping and source', () => {
  const withValue = (value: string) => ({ ...minimal, params: [{ id: 'variant', value }] });
  const prefix = '雪"\\';
  const remaining = AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT - Buffer.byteLength(JSON.stringify(reported('result', withValue(prefix))));
  const value = prefix + 'x'.repeat(remaining);
  const model = withValue(value);
  assert.deepEqual(collect(handle, { ...result, model }), reported('result', model));
  assert.deepEqual(collect(handle, { ...result, model: withValue(value + 'x') }), limited);
  assert.deepEqual(collect({ ...handle, model }, { ...result, model }), limited);
  assert.deepEqual(collect({ ...handle, id: 'x'.repeat(AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT + 1) }, selected), limited);
});

test('stop reading pairs once their combined serialized values exceed the byte budget', () => {
  const value = '雪'.repeat(AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT / 6);
  let reads = 0;
  const params = [{ id: 'first', value }, { id: 'second', value }, fast];
  Object.defineProperty(params, 2, { get() { reads++; return unexpected(); } });
  assert.deepEqual(collect(handle, { ...result, model: { ...minimal, params } }), limited);
  assert.equal(reads, 0);
});

test('structural bytes count even when initialization fields would be absent from the final report', () => {
  const model = { id: 'm', params: [{ id: 'p', value: 'x'.repeat(24_560) }] };
  assert.equal(Buffer.byteLength(JSON.stringify(model)), 24_603);
  assert.deepEqual(collect(handle, { ...result, model: { id: 'm' } }, [{ ...init, model }]), limited);
  // Include outer identity and model field names even if a conflict would suppress publication.
  const large = { ...minimal, id: 'x'.repeat(AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT - 60) };
  assert.deepEqual(collect({ ...handle, model: large }, selected), limited);
  assert.deepEqual(collect({ ...handle, model: full }, { ...result, model: large }), limited);
});

test('initialization can use exactly one full model budget including empty fields and JSON punctuation', () => {
  const model = { ...full, params: [fast, { ...context, value: '雪"\\' }] };
  const pair = model.params[1]!;
  pair.value += 'x'.repeat(AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT - Buffer.byteLength(JSON.stringify(model)));
  assert.deepEqual(collect(handle, { ...result, model: minimal }, [{ ...init, model }]), reported('result', minimal));
  pair.value += 'x';
  assert.deepEqual(collect(handle, { ...result, model: minimal }, [{ ...init, model }]), limited);
});

test('the last protection check includes every distinct init claim regardless of order', () => {
  for (const changed of [{ id: 'blocked' }, { ...full, params: [{ id: 'blocked', value: 'false' }] },
    { ...full, params: [{ id: 'fast', value: 'blocked' }] }]) {
    for (const observations of [[full, changed], [changed, full]]) {
      const collector = createCursorRunSelectionCollector(agentId);
      collector.observeHandle(handle);
      for (const model of observations) collector.observeInit({ ...init, model });
      collector.observeResult(selected);
      assert.deepEqual(collector.report(() => true), conflict);
      assert.deepEqual(collector.report((text) => text !== 'blocked'), protectedReport);
    }
  }
});

test('all four compatible init shapes fit, repeated reordered pairs cost no additional slot, and overflow fails closed', () => {
  const sources = [minimal, { ...minimal, params: full.params }, { ...minimal, maxMode: full.maxMode }, full,
    { ...full, params: [...full.params].reverse() }];
  const messages = sources.map((model) => ({ ...init, model }));
  assert.deepEqual(collect(handle, selected, messages), reported('result', full));
  const different = { ...init, model: { id: 'other-model' } };
  assert.deepEqual(collect(handle, selected, [...messages, different]), limited);
  assert.deepEqual(collect(handle, selected, [different, ...messages]), limited);
});
