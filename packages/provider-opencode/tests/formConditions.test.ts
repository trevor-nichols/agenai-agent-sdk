// ------------------------------------------------------------------------------------------------
//                formConditions.test.ts - Unrecognized native form conditions are interpreted by OpenCode
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer } from '@agen-ai/agent-protocol';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeTurn, select } from './support/harness.js';

const original = readOpenCodeRecording('todos-mcp-question-subagent');

for (const [label, when] of [
  ['operator', [{ key: 'q0', op: 'future-eq', value: 'Blue' }]],
  ['value', [{ key: 'q0', op: 'eq', value: { match: 'Blue' } }]],
  ['mixed conditions', [{ key: 'q0', op: 'eq', value: 'Red' }, { key: 'q0', op: 'future-eq', value: 'Blue' }]],
] as const) {
  test(`the recorded question can be answered when a field has an unknown ${label}`, async () => {
    let amended = 0;
    const events = original.map((entry) => {
      if (entry.event.type !== 'form.created') return entry;
      amended += 1;
      const form = entry.event.data.form as { fields: readonly unknown[] };
      return { ...entry, event: { ...entry.event, data: { ...entry.event.data, form: { ...form, fields: [...form.fields,
        { key: 'details', type: 'string', title: 'Details', required: true, when }] } } } };
    });
    assert.equal(amended, 1);
    const harness = await createOpenCodeHarness({ events: [events] });
    try {
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Choose blue'));
      const answers = () => harness.requests().filter((entry) => /\/form\/[^/]+\/reply$/u.test(entry.path ?? '')).map((entry) => entry.body?.answer);
      let terminal: string | undefined;
      for await (const output of execution.outputs) {
        if (output.kind !== 'event') continue;
        if (output.event.type === 'turn.completed') terminal = output.event.payload.outcome;
        if (output.event.type !== 'request.opened') continue;
        const { request } = output.event.payload;
        if (request.requestKind === 'approval') {
          assert.equal((await execution.resolveRequest({ resolution: select(request, 'once') })).status, 'delivered');
          continue;
        }
        const [choice, details] = request.fields;
        assert.ok(choice?.kind === 'single_select' && details?.kind === 'text');
        assert.equal(details.required, false);
        const blue = choice.options.find((option) => option.label === 'Blue');
        assert.ok(blue);
        const inputs: AgentElicitationAnswer[] = [
          { kind: 'single_select', fieldId: choice.fieldId, value: blue.value },
          { kind: 'text', fieldId: details.fieldId, value: '  Exact detail  ' },
        ];
        const result = await execution.resolveRequest({ resolution: {
          requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: inputs,
        } });
        assert.equal(result.status, 'delivered');
        assert.equal(details.description, 'OpenCode decides whether this field applies.');
        assert.deepEqual(answers(), [{ q0: 'Blue', details: '  Exact detail  ' }]);
      }
      assert.equal(terminal, 'completed');
      assert.deepEqual(answers(), [{ q0: 'Blue', details: '  Exact detail  ' }]);
    } finally {
      await harness.dispose();
    }
  });
}
