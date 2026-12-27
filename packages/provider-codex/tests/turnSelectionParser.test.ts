// ------------------------------------------------------------------------------------------------
//                turnSelectionParser.test.ts - Offline Codex evidence contract - Dependencies: Agent Runtime
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT, createAgentProviderEvidence, validateAgentProviderEvidence } from '@agen-ai/agent-runtime';
import { CODEX_TURN_SELECTION_SOURCE, parseCodexTurnSelection, type CodexTurnSelection } from '../src/index.js';

const context = {
  threadId: 'thread-primary', turnId: 'turn-primary', admission: 'checked_before_send',
  requested: { model: 'model-one', reasoningEffort: 'medium' },
  reroutes: [
    { fromModel: 'model-one', toModel: 'model-two', reason: 'capacity' },
    { fromModel: 'model-two', toModel: 'model-three', reason: 'fallback' },
  ],
} satisfies Partial<CodexTurnSelection>;
const reported = {
  ...context, kind: 'reported', source: 'settings_update',
  observed: { model: 'model-three', reasoningEffort: null, modelProvider: 'openai' },
} satisfies CodexTurnSelection;

function attachment(data: unknown, bytesLimit?: number) {
  return createAgentProviderEvidence({ category: 'provider_event', source: CODEX_TURN_SELECTION_SOURCE, data, bytesLimit });
}

function reject(input: unknown) {
  assert.throws(() => parseCodexTurnSelection(input), (error: unknown) => {
    assert(error instanceof TypeError);
    assert.equal(error.message, 'Invalid Codex turn selection evidence.');
    assert(!('cause' in error));
    return true;
  });
}

test('offline JSON preserves mismatches, absence, ordered reroutes and optional negative context', () => {
  assert.equal(CODEX_TURN_SELECTION_SOURCE, 'codex.turn_selection.v1');
  const cases: readonly CodexTurnSelection[] = [
    reported,
    { ...reported, requested: { model: null, reasoningEffort: null }, source: 'active_thread_read', admission: 'unchecked',
      observed: { ...reported.observed, reasoningEffort: 'high' }, reroutes: [] },
    { ...reported, admission: 'invalidated' },
    { ...context, kind: 'conflict', reason: 'settings_disagree' },
    { kind: 'conflict', reason: 'settings_disagree' },
    { ...context, kind: 'unavailable', reason: 'missing_settings' },
    { kind: 'unavailable', reason: 'ambiguous_turn', admission: 'invalidated' },
    { kind: 'unavailable', reason: 'protected' },
    { kind: 'unavailable', reason: 'limit' },
  ];
  for (const expected of cases) {
    const evidence = attachment(expected);
    const saved = JSON.parse(JSON.stringify(evidence));
    for (const input of [evidence, saved, validateAgentProviderEvidence(saved)]) {
      const selection = parseCodexTurnSelection(input);
      assert.deepEqual(selection, expected);
      assert(Object.isFrozen(selection));
      assert(Object.isFrozen(selection.requested));
      if (selection.kind === 'reported') assert(Object.isFrozen(selection.observed));
      assert(Object.isFrozen(selection.reroutes));
      for (const reroute of selection.reroutes ?? []) assert(Object.isFrozen(reroute));
    }
  }
});

test('mutating the original journal cannot change the returned snapshot', () => {
  const data = structuredClone(reported);
  const selection = parseCodexTurnSelection({ ...attachment(data), data });
  data.requested.model = 'different';
  data.observed.modelProvider = 'another';
  data.reroutes[0].reason = 'changed';
  data.reroutes.reverse();
  assert.deepEqual(selection, reported);
});

test('only complete v1 provider event attachments with exact byte accounting qualify', () => {
  const valid = attachment(reported);
  for (const invalid of [null, undefined, [], reported, { evidence: valid }]) reject(invalid);
  for (const key of Object.keys(valid)) {
    const partial = { ...valid };
    Reflect.deleteProperty(partial, key);
    reject(partial);
  }
  for (const patch of [
    { category: 'diagnostic' }, { category: 'provider_request' }, { source: 'codex.turn_selection.v2' },
    { source: 'codex.turn/completed' }, { redacted: false }, { redacted: 1 }, { truncated: 0 },
    { truncationReason: 'byte_limit_exceeded' }, { extra: true }, { dataBytes: valid.dataBytes - 1 },
    { originalDataBytes: valid.dataBytes + 1 }, { dataBytes: valid.dataBytes + 1, originalDataBytes: valid.dataBytes + 1 },
  ]) reject({ ...valid, ...patch });
  reject(validateAgentProviderEvidence({
    ...valid, truncated: true, truncationReason: 'byte_limit_exceeded', originalDataBytes: valid.dataBytes + 1,
  }));
});

test('the 24,576-byte limit holds even under a larger runtime budget', () => {
  const limit = AGENT_PROVIDER_EVIDENCE_BYTES_LIMIT;
  assert.equal(limit, 24_576);
  const data = { ...reported, reroutes: Array.from({ length: 16 }, () => ({
    fromModel: 'a'.repeat(480), toModel: 'b'.repeat(480), reason: '選'.repeat(150),
  })) };
  const remaining = limit - Buffer.byteLength(JSON.stringify(data));
  data.reroutes[0].reason += '選'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
  const exact = attachment(data);
  assert.equal(exact.dataBytes, limit);
  assert.deepEqual(parseCodexTurnSelection(exact), data);
  data.reroutes[0].reason += 'x';
  reject(attachment(data));
  const larger = validateAgentProviderEvidence(attachment(data, limit + 1));
  assert.equal(larger.truncated, false);
  assert.equal(larger.dataBytes, limit + 1);
  reject(larger);
});

test('reports have closed sources, reasons, admissions and field sets, including negative context', () => {
  for (const key of Object.keys(reported)) {
    const partial = { ...reported };
    Reflect.deleteProperty(partial, key);
    reject(attachment(partial));
  }
  const unavailable = { kind: 'unavailable', reason: 'missing_settings' };
  for (const data of [
    {}, [], { ...reported, kind: 'verified' }, { ...reported, source: 'opening' }, { ...reported, admission: 'verified' },
    { ...reported, reason: 'protected' }, { ...reported, requested: { model: null } },
    { ...reported, requested: { ...reported.requested, extra: true } }, { ...reported, observed: { model: 'x', reasoningEffort: 'low' } },
    { ...reported, observed: { ...reported.observed, extra: true } }, { ...reported, reroutes: [{ ...context.reroutes[0], extra: 1 }] },
    { ...unavailable, reason: 'settings_disagree' }, { ...unavailable, reason: 'unsupported' }, { ...unavailable, kind: 'conflict' },
    { ...unavailable, observed: reported.observed }, { ...unavailable, source: reported.source }, { ...unavailable, requested: null },
    { ...unavailable, admission: 'verified' }, { ...unavailable, safeContext: context }, { ...unavailable, turnId: 1 },
    { kind: 'conflict', reason: 'settings_disagree', reroutes: [{ fromModel: 'a', toModel: 'b' }] },
  ]) reject(attachment(data));
  reject({ ...attachment(unavailable), data: { ...unavailable, admission: undefined } });
});

test('strings must be exact, well-formed, unmasked and bounded at 512 units', () => {
  const exact = { ...reported, threadId: 'a'.repeat(512) };
  assert.deepEqual(parseCodexTurnSelection(attachment(exact)), exact);
  for (const value of [false, 1, '', ' leading', 'trailing ', 'a\nb', 'a\u0000b', 'a\u007fb', 'a\u009fb',
    '\ud800', '\udfff', '[REDACTED]', 'prefix[redacted]after', 'x'.repeat(513)]) {
    for (const key of ['threadId', 'turnId']) reject(attachment({ ...reported, [key]: value }));
    for (const key of ['model', 'reasoningEffort']) {
      reject(attachment({ ...reported, requested: { ...context.requested, [key]: value } }));
      reject(attachment({ ...reported, observed: { ...reported.observed, [key]: value } }));
    }
    reject(attachment({ ...reported, observed: { ...reported.observed, modelProvider: value } }));
    for (const key of ['fromModel', 'toModel', 'reason']) {
      reject(attachment({ ...reported, reroutes: [{ ...context.reroutes[0], [key]: value }] }));
    }
  }
});

test('only dense ordinary arrays of at most sixteen reroutes qualify', () => {
  const reroute = context.reroutes[0];
  for (const reroutes of [null, {}, [null], [false], [[reroute]], Array(17).fill(reroute)]) reject(attachment({ ...reported, reroutes }));
  const sparse = new Array(2);
  sparse[1] = reroute;
  const disguised = new Proxy([...reported.reroutes], { ownKeys: () => ['0', 'extra', 'length'] });
  for (const reroutes of [sparse, disguised, Object.setPrototypeOf([...reported.reroutes], null)]) {
    reject({ ...attachment(reported), data: { ...reported, reroutes } });
  }
  const structural = attachment({ ...reported, reroutes: Array(101).fill(reroute) });
  assert.equal(structural.truncationReason, 'structural_limit_exceeded');
  reject(structural);
});

test('extra keys, inherited data and accessors are rejected without evaluating getters at any depth', () => {
  let calls = 0;
  for (const mutation of ['getter', 'hidden', 'symbol', 'inherited']) {
    for (const key of ['data', 'kind', 'model', 'modelProvider', '0', 'reason']) {
      const data = structuredClone(reported);
      const input = { ...attachment(data), data };
      const owners: Record<string, object> = {
        data: input, kind: data, model: data.requested, modelProvider: data.observed, 0: data.reroutes, reason: data.reroutes[0],
      };
      const owner = owners[key];
      if (mutation === 'getter') {
        Object.defineProperty(owner, key, { enumerable: true, get() { calls++; throw new Error('private detail'); } });
      } else if (mutation === 'inherited') {
        Object.setPrototypeOf(owner, { [key]: Reflect.get(owner, key) });
        Reflect.deleteProperty(owner, key);
      } else {
        Object.defineProperty(owner, mutation === 'hidden' ? 'extra' : Symbol('extra'), { value: true });
      }
      reject(input);
    }
  }
  assert.equal(calls, 0);
  reject(new Proxy({}, { ownKeys() { throw new Error('private reflection error'); } }));
});
