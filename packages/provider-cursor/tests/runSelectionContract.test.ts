// ------------------------------------------------------------------------------------------------
//                runSelectionContract.test.ts - Cursor's public reader for V14 provider evidence
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT, createAgentProviderEvidence, validateAgentProviderEvidence,
} from '@agen-ai/agent-runtime';
import {
  CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection,
} from '@agen-ai/provider-cursor';

const reported = {
  kind: 'reported', source: 'handle_and_result', agentId: 'agent-primary', runId: 'run-primary', requestId: 'request-primary',
  model: { id: 'composer-2.5', params: [{ id: 'speed', value: 'normal' }, { id: 'fast', value: 'false' }], maxMode: false },
} satisfies CursorRunSelection;

function attachment(data: unknown, bytesLimit?: number) {
  return createAgentProviderEvidence({ category: 'provider_event', source: CURSOR_RUN_SELECTION_SOURCE, data, bytesLimit });
}

function reject(input: unknown, label: string) {
  assert.throws(() => parseCursorRunSelection(input), (error: unknown) => {
    assert(error instanceof TypeError, label);
    assert.equal(error.message, 'Invalid Cursor run selection evidence.', label);
    assert.equal('cause' in error, false, label);
    return true;
  }, label);
}

const selections: readonly CursorRunSelection[] = [
  { ...reported, source: 'handle', model: { id: 'auto' } },
  { ...reported, source: 'result', model: { id: 'resolved-model', params: [] } },
  { ...reported, model: { id: 'other', maxMode: true } },
  reported,
  { ...reported, model: { ...reported.model, params: [...reported.model.params].reverse() } },
  ...(['agent_id', 'run_id', 'request_id', 'model'] as const).map((reason) => ({ kind: 'conflict', reason } as const)),
  ...(['no_run', 'no_result', 'missing_identity', 'missing_model', 'invalid', 'protected', 'limit'] as const)
    .map((reason) => ({ kind: 'unavailable', reason } as const)),
];

for (const expected of selections) {
  const label = expected.kind === 'reported' ? [expected.source, expected.model.id, expected.model.params?.[0]?.id] : [expected.reason];
  test(`round trip for ${expected.kind} ${label.join(' ').trim()}`, () => {
    assert.equal(CURSOR_RUN_SELECTION_SOURCE, 'cursor.run_selection.v1');
    const evidence = attachment(expected);
    assert.equal(evidence.redacted, true);
    assert.equal(evidence.truncated, false);
    const saved = JSON.parse(JSON.stringify(evidence));
    for (const input of [evidence, saved, validateAgentProviderEvidence(saved)]) {
      const selection = parseCursorRunSelection(input);
      assert.deepEqual(selection, expected);
      assert(Object.isFrozen(selection));
      if (selection.kind === 'reported') {
        assert(Object.isFrozen(selection.model));
        if (selection.model.params) {
          assert(Object.isFrozen(selection.model.params));
          for (const pair of selection.model.params) assert(Object.isFrozen(pair));
        }
      }
    }
  });
}

test('parsing leaves the caller’s objects mutable and returns an independent snapshot', () => {
  const data = structuredClone(reported);
  const parsed = parseCursorRunSelection({ ...attachment(data), data });
  data.requestId = 'replacement';
  data.model.id = 'alias';
  data.model.params[0].value = 'changed';
  data.model.params.reverse();
  assert.deepEqual(parsed, reported);
});

test('the whole wrapper and its exact version, category and byte accounting are required', () => {
  const valid = attachment(reported);
  for (const bare of [null, undefined, 'cursor', [], {}, reported, { evidence: valid }]) reject(bare, 'missing wrapper');
  for (const key of Object.keys(valid)) {
    const partial = { ...valid };
    Reflect.deleteProperty(partial, key);
    reject(partial, `missing ${key}`);
  }
  for (const override of [
    { category: 'diagnostic' }, { category: 'provider_request' }, { source: 'cursor.run_selection.v2' },
    { source: ` ${CURSOR_RUN_SELECTION_SOURCE}` }, { redacted: false }, { redacted: 'true' },
    { dataBytes: valid.dataBytes - 1 }, { originalDataBytes: valid.dataBytes + 1 },
    { dataBytes: valid.dataBytes + 1, originalDataBytes: valid.dataBytes + 1 },
    { truncated: 0 }, { truncationReason: 'byte_limit_exceeded' }, { trace: 'unrelated' },
  ]) reject({ ...valid, ...override }, JSON.stringify(override));
});

test('even valid runtime truncation metadata cannot qualify an intact-looking selection', () => {
  const valid = attachment(reported);
  const truncated = validateAgentProviderEvidence({
    ...valid, truncated: true, originalDataBytes: valid.dataBytes + 1, truncationReason: 'byte_limit_exceeded',
  });
  reject(truncated, 'truncated with intact data');
  const pairs = Array.from({ length: 101 }, (_, index) => ({ id: String(index), value: 'false' }));
  const evidence = attachment({ ...reported, model: { id: 'model', params: pairs } });
  assert.equal(evidence.truncationReason, 'structural_limit_exceeded');
  reject(validateAgentProviderEvidence(evidence), 'truncated to 100 pairs');
  pairs.pop();
  const complete = { ...reported, model: { id: 'model', params: pairs } };
  assert.deepEqual(parseCursorRunSelection(attachment(complete)), complete);
});

test('the selection byte limit counts serialized UTF-8 even with a larger runtime budget', () => {
  const limit = AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT;
  const data = { ...reported, model: { id: '選択"\\' } };
  data.model.id += 'x'.repeat(limit - Buffer.byteLength(JSON.stringify(data)));
  assert.deepEqual(parseCursorRunSelection(attachment(data)), data);
  data.model.id += 'x';
  const truncated = attachment(data);
  assert.equal(truncated.truncationReason, 'byte_limit_exceeded');
  reject(truncated, 'runtime byte truncation');
  const oversize = validateAgentProviderEvidence(attachment(data, limit + 1));
  assert.equal(oversize.truncated, false);
  assert.equal(oversize.dataBytes, limit + 1);
  reject(oversize, 'one byte over the report limit');
});

test('each branch admits only its own fields, sources and reasons', () => {
  const conflict = { kind: 'conflict', reason: 'model' };
  const unavailable = { kind: 'unavailable', reason: 'missing_model' };
  for (const data of [
    null, [], {}, { ...reported, kind: 'verified' }, { ...reported, source: 'init' }, { ...reported, reason: 'model' },
    { ...reported, token: 'synthetic' }, { ...reported, model: null }, { ...reported, model: {} },
    { ...reported, model: { id: 'auto', alias: 'model' } }, { ...reported, model: { id: 'auto', maxMode: 'false' } },
    { kind: 'conflict' }, { ...conflict, reason: 'unknown' }, { ...conflict, reason: 'missing_model' },
    { ...conflict, requestId: 'hidden' }, { kind: 'unavailable' }, { ...unavailable, reason: 'unknown' },
    { ...unavailable, reason: 'model' }, { ...unavailable, model: reported.model },
  ]) reject(attachment(data), JSON.stringify(data));
  for (const key of Object.keys(reported)) {
    const partial = { ...reported };
    Reflect.deleteProperty(partial, key);
    reject(attachment(partial), `missing ${key}`);
  }
});

test('parameters must be a dense list of exact, unique string pairs', () => {
  const pair = { id: 'fast', value: 'false' };
  for (const params of [
    null, {}, 'fast', [null], [false], [['fast', 'false']], [{ id: 'fast' }], [{ value: 'false' }],
    [{ ...pair, extra: true }], [pair, pair], [pair, { ...pair, value: 'true' }],
  ]) reject(attachment({ ...reported, model: { id: 'auto', params } }), JSON.stringify(params));
  // The runtime normalizes holes to null. Supply the original sparse array to the public reader too.
  const data = { ...reported, model: { id: 'auto', params: new Array(1) } };
  reject({ ...attachment(data), data }, 'sparse array');
});

test('extra keys hidden by JSON serialization cannot ride along on a valid attachment', () => {
  for (const key of ['trace', Symbol('trace')]) {
    for (const level of ['wrapper', 'report', 'model', 'params', 'pair'] as const) {
      const data = structuredClone(reported);
      const wrapper = { ...attachment(data), data };
      const owners = { wrapper, report: data, model: data.model, params: data.model.params, pair: data.model.params[0] };
      Object.defineProperty(owners[level], key, { value: 'unexpected', enumerable: typeof key === 'symbol' });
      reject(wrapper, `${level} ${String(key)}`);
    }
  }
});

test('no string field may be coerced, trimmed, control-bearing or partially redacted', () => {
  const model = reported.model;
  for (const value of [false, 1, null, '', ' padded', 'padded ', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\u009fb',
    '[REDACTED]', 'before[REDACTED]after']) {
    for (const key of ['agentId', 'runId', 'requestId']) {
      reject(attachment({ ...reported, [key]: value }), `${key} ${JSON.stringify(value)}`);
    }
    reject(attachment({ ...reported, model: { ...model, id: value } }), `model id ${JSON.stringify(value)}`);
    for (const key of ['id', 'value']) {
      const params = [{ id: 'fast', value: 'false', [key]: value }];
      reject(attachment({ ...reported, model: { ...model, params } }), `pair ${key} ${JSON.stringify(value)}`);
    }
  }
});

test('throwing accessors at every depth yield only the fixed parser error', () => {
  for (const key of ['source', 'data', 'model', 'maxMode', 'params', '0', 'value']) {
    const data = structuredClone(reported);
    const input = { ...attachment(data), data };
    const owners: Record<string, object> = {
      source: input, data: input, model: data, maxMode: data.model, params: data.model,
      0: data.model.params, value: data.model.params[0],
    };
    Object.defineProperty(owners[key], key, { enumerable: true, get() { throw new Error('private getter failure'); } });
    reject(input, key);
  }
});
