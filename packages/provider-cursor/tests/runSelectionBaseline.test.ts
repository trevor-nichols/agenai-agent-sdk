// ------------------------------------------------------------------------------------------------
//                runSelectionBaseline.test.ts - Separate the requested Fast option from the original run
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseCursorRunSelection, type CursorRunSelection } from '@agen-ai/provider-cursor';
import type { ModelSelection } from '@cursor/sdk';
import type { CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk, loadCursorFixture, type CursorFixture } from '../src/testing/index.js';
import { collect, open, sessionInput, turn } from './support.js';
import { opening } from './support/parameterMenus.js';

const fastOff = { id: 'composer-2.5', params: [{ id: 'fast', value: 'false' }] };
const fastOn = { id: 'composer-2.5', params: [{ id: 'fast', value: 'true' }] };
const identity = { agentId: 'agent-primary', id: 'run-primary', requestId: 'request-primary' };

function synthetic(model?: ModelSelection): CursorFixture {
  return {
    origin: 'synthetic-selection', version: '1.4.2', agentId: identity.agentId,
    rows: [{ source: 'delta', payload: { type: 'text-delta', text: 'Completed.' } }],
    result: { status: 'finished', id: identity.id, requestId: identity.requestId, ...(model ? { model: structuredClone(model) } : {}) },
  };
}

function fromResult(name: string, expected: ModelSelection) {
  const selection: CursorRunSelection = {
    kind: 'reported', source: 'result', agentId: identity.agentId, runId: identity.id, requestId: identity.requestId, model: expected,
  };
  return { name, fixture: synthetic(expected), handle: identity, expected, selection };
}

const cases = [
  { name: 'missing native model', fixture: synthetic(), handle: identity, expected: undefined,
    selection: { kind: 'unavailable', reason: 'missing_model' } },
  fromResult('different native model', { id: 'other' }),
  fromResult('omitted native Fast', { id: 'composer-2.5' }),
  fromResult('different native Fast', fastOn),
  fromResult('matching native model and Fast', fastOff),
  { name: 'legacy handle without identity despite matching Fast', fixture: synthetic(fastOff), handle: undefined, expected: fastOff,
    selection: { kind: 'unavailable', reason: 'missing_identity' } },
  // The recording requested only the ID. Preserve its rows and result without inventing a handle identity.
  { name: 'unmodified recording without Fast', fixture: await loadCursorFixture(), handle: undefined, expected: { id: 'composer-2.5' },
    selection: { kind: 'unavailable', reason: 'missing_identity' } },
];

for (const { name, fixture, handle, expected, selection } of cases) test(`selection baseline: ${name}`, async () => {
  const native = createScriptedCursorSdk(fixture);
  const observed: { streams: number; waits: Array<ModelSelection | undefined> } = { streams: 0, waits: [] };
  const sdk: CursorSdkModule = {
    ...native,
    Cursor: { models: { async list() {
      return [{ id: 'composer-2.5', displayName: 'Composer 2.5', parameters: [
        { id: 'fast', displayName: 'Fast', values: [{ value: 'false' }, { value: 'true' }] },
      ] }];
    } } },
    Agent: { async create(options) {
      const agent = await native.Agent.create(options);
      return { ...agent, async send(message, sendOptions) {
        assert.equal(sendOptions?.model, undefined);
        const run = await agent.send(message, sendOptions);
        return {
          ...run,
          ...handle,
          stream() { observed.streams++; return run.stream(); },
          async wait() {
            const result = await run.wait();
            observed.waits.push(structuredClone(result.model));
            return result;
          },
        };
      } };
    } },
  };
  const { registry, instance } = await open({ sdk: async () => sdk });
  try {
    const catalog = await instance.configuration!.listConfiguration();
    const configuration = opening(catalog, { model: 'composer-2.5', 'model-param.fast': 'false' });
    const session = await instance.adapter.createSession({ ...sessionInput, configuration });
    const outputs = await collect(session.startTurn(turn).outputs);
    assert.equal(session.binding.conversationId, fixture.agentId);
    assert.deepEqual(native.calls.create.map(({ model }) => model), [fastOff]);
    assert.deepEqual(native.calls.send, [{ message: { text: ' Use native tools.\n' }, mode: 'plan' }]);
    assert.deepEqual(observed, { streams: 1, waits: [expected] });
    const terminals = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'turn.completed'
      ? [{ outcome: output.event.payload.outcome, selection: parseCursorRunSelection(output.evidence) }] : []);
    assert.deepEqual(terminals, [{ outcome: 'completed', selection }]);
    assert.equal(await session.close({ reason: 'idle' }), undefined);
    assert.deepEqual(native.calls.close, [fixture.agentId]);
  } finally {
    assert.equal(await registry.dispose(), undefined);
  }
});
