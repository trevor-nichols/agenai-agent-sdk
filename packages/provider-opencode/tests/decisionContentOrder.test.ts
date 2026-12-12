// ------------------------------------------------------------------------------------------------
//                decisionContentOrder.test.ts - Recorded approval previews arrive before the application can answer
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_RECORDINGS } from '../src/testing/index.js';
import { turnSource } from './support/httpSources.js';
import { assertParity, runParity } from './support/parity.js';
import { assertDecisionOrder } from './support/publicReading.js';
import { record } from './support/tolerance.js';

/** Per recording, the orderings the check makes: each request's subject or fields, and each preview or display mark of a request. */
const CHECKED: Readonly<Record<string, number>> = {
  compaction: 0, 'execution-failures': 0, 'image-and-skill': 0, 'model-variant': 0, 'native-turn': 8, 'nested-subagents-interrupt': 8,
  'plan-agent': 0, 'todos-mcp-question-subagent': 4,
};

test('parity checks decision-time content on every recording and rejects a late recorded edit preview', async () => {
  assert.deepEqual([...OPENCODE_RECORDINGS].sort(), Object.keys(CHECKED).sort());
  for (const name of OPENCODE_RECORDINGS) {
    const run = await runParity(turnSource(name, false));
    assertParity(run, run, name);
    assert.equal(assertDecisionOrder(run.published.values, run.events), CHECKED[name], `${name}: orderings checked`);
    if (name !== 'native-turn') continue;

    const edit = run.events.find((event) => event.type === 'permission.asked' && record(event.data)?.action === 'edit');
    assert.ok(edit);
    const requestId = record(edit.data)?.id;
    const values = [...run.published.values];
    const preview = values.findIndex((value) => {
      const output = record(value);
      const event = record(output?.event);
      const evidence = record(output?.evidence);
      return event?.type === 'content.delta' && record(event.payload)?.streamKind === 'file_change_output'
        && evidence?.source === 'permission.asked' && record(evidence.data)?.id === edit.id;
    });
    const opened = values.findIndex((value) => {
      const event = record(record(value)?.event);
      return event?.type === 'request.opened' && record(event.providerRefs)?.requestId === requestId;
    });
    assert.ok(preview >= 0 && opened > preview, 'the recorded edit preview precedes its approval');
    const [late] = values.splice(preview, 1);
    values.splice(opened, 0, late);
    assert.throws(() => assertParity(run, { ...run, published: { ...run.published, values } }, name),
      { name: 'AssertionError', message: `request ${String(requestId)}: decision content must precede request.opened` });
  }
});
