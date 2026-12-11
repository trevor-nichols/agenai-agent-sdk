// ------------------------------------------------------------------------------------------------
//                questionFields.test.ts - Every OpenCode form field asked with its own optionality, answered in OpenCode's own type
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer, AgentRequest, AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, type OpenCodeHarness } from './support/harness.js';

const URL = 'https://auth.example.test/approve?state=fake-state';

/** Fields as OpenCode 2.2.5 builds an MCP elicitation (`packages/core/src/mcp/index.ts`), with a hidden and a conditional one. */
const FIELDS = [
  { key: 'count', title: 'How many?', type: 'integer', minimum: 1, maximum: 10 },
  { key: 'ratio', type: 'number', required: true },
  { key: 'note', title: 'Note', type: 'string' },
  { key: 'email', title: 'Email', type: 'string', format: 'email', required: true },
  { key: 'confirm', title: 'Proceed?', type: 'boolean', hidden: true },
  { key: 'detail', title: 'Details', type: 'string', required: true, when: [{ key: 'confirm', op: 'eq', value: true }] },
  { key: 'elicitation', type: 'external', url: URL },
];

function formTurn(id: string): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id, sessionID: OPENCODE_TEST_SESSION, title: 'deploy is requesting input',
      metadata: { kind: 'mcp-elicitation', server: 'deploy', message: 'Deploy needs a few details.' }, fields: FIELDS } } } },
    { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID: OPENCODE_TEST_SESSION } } },
  ]);
}

type Unkeyed<Answer> = Answer extends unknown ? Omit<Answer, 'fieldId'> : never;
type Given = Readonly<Record<string, Unkeyed<AgentElicitationAnswer>>>;

/** Answers keyed by the label each field is shown with. */
function answered(request: AgentRequest, given: Given): AgentRequestResolution {
  assert.ok(request.requestKind === 'elicitation');
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
    answers: request.fields.flatMap((field) => given[field.label] ? [{ ...given[field.label], fieldId: field.fieldId } as AgentElicitationAnswer] : []) };
}

const VALID: Given = {
  'How many?': { kind: 'text', value: '7' }, ratio: { kind: 'text', value: ' 2.5 ' }, Email: { kind: 'text', value: 'dev@example.test' },
  'Proceed?': { kind: 'boolean', value: true }, Details: { kind: 'text', value: 'more' }, elicitation: { kind: 'confirmation', confirmed: true },
};

const replies = (harness: OpenCodeHarness) => harness.requests().filter((entry) => /\/form\/[^/]+(\/reply)?$/u.test(entry.path ?? ''))
  .map((entry) => [entry.method, entry.body?.answer]);

/** Starts the turn, answers its first request with each resolution in order, and drains it. */
async function answerInTurn(harness: OpenCodeHarness, resolutions: readonly Given[]) {
  const execution = (await harness.createSession()).startTurn(openCodeTurn('Deploy'));
  let request: AgentRequest | undefined;
  const results: AgentRequestResolutionResult[] = [];
  const written: number[] = [];
  for await (const output of execution.outputs) {
    if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
    request = output.event.payload.request;
    for (const given of resolutions) {
      results.push(await execution.resolveRequest({ resolution: answered(request, given) }));
      written.push(replies(harness).length);
    }
  }
  return { request, results, written };
}

test('number, integer, external, hidden and conditional fields are asked with OpenCode\'s own optionality and answered in its types', async () => {
  const harness = await createOpenCodeHarness({ events: [formTurn('frm_fields0001')] });
  try {
    const { request, results } = await answerInTurn(harness, [VALID]);
    assert.ok(request?.requestKind === 'elicitation', 'the form reaches the application');
    assert.equal(request.prompt, 'OpenCode asks: deploy is requesting input\n\nDeploy needs a few details.');
    assert.deepEqual(request.fields.map((field) => [field.kind, field.label, field.required]), [
      ['text', 'How many?', false], ['text', 'ratio', true], ['text', 'Note', false], ['text', 'Email', true],
      ['boolean', 'Proceed?', false],
      // Whether it applies depends on another answer, which OpenCode itself checks.
      ['text', 'Details', false],
      ['confirmation', 'elicitation', true],
    ]);
    assert.deepEqual([request.fields[0]?.description, request.fields[3]?.description], ['An integer from 1 to 10.', 'An email address.']);
    const external = request.fields.at(-1);
    assert.ok(external?.kind === 'confirmation' && external.description?.includes(URL), 'the member sees where to go');
    assert.deepEqual(results.map((result) => result.status), ['delivered']);
    assert.deepEqual(replies(harness), [['POST', { count: 7, ratio: 2.5, email: 'dev@example.test', confirm: true, detail: 'more', elicitation: true }]]);
  } finally {
    await harness.dispose();
  }
});

test('a form past the protocol\'s counts offers additional answers and any unlisted choice as one\'s own answer', async () => {
  const options = Array.from({ length: 101 }, (_, index) => ({ value: `v${index + 1}`, label: index < 2 ? 'Same label' : `Choice ${index + 1}` }));
  const fields = [{ key: 'pick', title: 'Pick one', type: 'string', options },
    ...Array.from({ length: 16 }, (_, index) => ({ key: `extra${index + 1}`, title: `Extra ${index + 1}`, type: 'boolean' }))];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id: 'frm_counts0001', sessionID: OPENCODE_TEST_SESSION, title: 'Many', metadata: { kind: 'mcp-elicitation' }, fields } } } },
    { gate: 'form:frm_counts0001', event: { type: 'form.replied', data: { id: 'frm_counts0001', sessionID: OPENCODE_TEST_SESSION } } },
  ])] });
  try {
    const { request, results } = await answerInTurn(harness, [{ 'Pick one': { kind: 'single_select', other: 'v101' }, 'Extra 1': { kind: 'boolean', value: true } }]);
    assert.ok(request?.requestKind === 'elicitation');
    assert.equal(request.prompt, 'OpenCode asks: Many\n\nOpenCode asks 17 questions. Use Additional answers (JSON object) for the remaining 2.');
    assert.equal(request.fields.length, 16);
    const [pick] = request.fields;
    assert.ok(pick?.kind === 'single_select');
    assert.deepEqual([pick.options.length, pick.allowOther, pick.options[0]?.label, pick.options[1]?.label], [100, true, 'Same label', 'Same label']);
    assert.equal(request.fields.at(-1)?.label, 'Additional answers (JSON object)');
    assert.deepEqual(results.map((result) => result.status), ['delivered']);
    assert.deepEqual(replies(harness), [['POST', { pick: 'v101', extra1: true }]]);
  } finally {
    await harness.dispose();
  }
});

test('OpenCode\'s message, URL and each field\'s text pass a policy once: identical under identity, tagged once under a tagging policy', async () => {
  const shown = async (displayPolicy: ProviderDisplayPolicy) => {
    const harness = await createOpenCodeHarness({ events: [formTurn('frm_fields0003')] }, { options: { displayPolicy } });
    try {
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Deploy'));
      let request: AgentRequest | undefined;
      for await (const output of execution.outputs) {
        if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
        request = output.event.payload.request;
        await execution.resolveRequest({ resolution: { requestKind: 'elicitation', requestId: request.requestId, disposition: 'canceled' } });
      }
      assert.ok(request?.requestKind === 'elicitation');
      return request;
    } finally {
      await harness.dispose();
    }
  };
  const identity = await shown((value) => value);
  assert.deepEqual(identity.fields.map((field) => [field.label, field.description]).at(-1), ['elicitation',
    `${URL}\nOpen or copy the URL, complete the external action, then confirm.`]);
  const tagged = await shown((value) => `⟦${value}⟧`);
  assert.equal(tagged.prompt, 'OpenCode asks: ⟦deploy is requesting input⟧\n\n⟦Deploy needs a few details.⟧');
  // Untitled fields are labelled by their keys, display text the policy sees like any label.
  assert.deepEqual(tagged.fields.map((field) => field.label), ['⟦How many?⟧', '⟦ratio⟧', '⟦Note⟧', '⟦Email⟧', '⟦Proceed?⟧', '⟦Details⟧', '⟦elicitation⟧']);
  assert.equal(tagged.fields.at(-1)?.description, `⟦${URL}⟧\n⟦Open or copy the URL, complete the external action, then confirm.⟧`);
  assert.ok(!JSON.stringify(tagged).includes('⟦⟦'), 'no text passed the policy twice');
});

test('an answer OpenCode would refuse is refused before anything is written, and the form stays open for a valid one', async () => {
  const harness = await createOpenCodeHarness({ events: [formTurn('frm_fields0002')] });
  const invalid: readonly Given[] = [
    { ...VALID, 'How many?': { kind: 'text', value: '2.5' } },
    { ...VALID, 'How many?': { kind: 'text', value: '11' } },
    { ...VALID, ratio: { kind: 'text', value: 'about half' } },
    { ...VALID, Email: { kind: 'text', value: 'not an address' } },
    { ...VALID, elicitation: { kind: 'confirmation', confirmed: false } },
    { ...VALID, 'Proceed?': { kind: 'boolean', value: false } },
    { ...Object.fromEntries(Object.entries(VALID).filter(([label]) => label !== 'Details')) },
  ];
  try {
    const { results, written } = await answerInTurn(harness, [...invalid, VALID]);
    assert.deepEqual(results.map((result) => result.status === 'rejected' ? `rejected ${result.requestState}` : result.status),
      [...invalid.map(() => 'rejected pending'), 'delivered']);
    assert.deepEqual(written, [...invalid.map(() => 0), 1], 'nothing reaches OpenCode until the answer is one it accepts');
  } finally {
    await harness.dispose();
  }
});
