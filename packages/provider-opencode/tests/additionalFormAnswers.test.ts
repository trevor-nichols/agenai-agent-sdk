// ------------------------------------------------------------------------------------------------
//                additionalFormAnswers.test.ts - Native fields past the protocol's count stay answerable
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentElicitationAnswer } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION } from './support/harness.js';
import { createTransport } from './support/transport.js';

const id = 'frm_additional_answers';
const sessionID = OPENCODE_TEST_SESSION;
const carrierLabel = 'Additional answers (JSON object)';
const first = Array.from({ length: 15 }, (_, index) => ({ key: `f${index + 1}`, type: 'boolean', required: true }));

function form(fields: readonly object[]) {
  return { events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id, sessionID, title: 'Release details', metadata: { kind: 'mcp-elicitation' }, fields } } } },
    { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID } } },
  ])] };
}

test('17 required fields are answered in their native types through 16 protocol fields', async () => {
  const fields = [...first, { key: 'f16', type: 'integer', minimum: 2, maximum: 6, required: true },
    { key: 'f17', type: 'string', required: true, minLength: 3, maxLength: 4, default: 'blue',
      options: [{ value: 'blue', label: 'Blue', description: 'Blue detail' }] }];
  const transport = createTransport();
  const harness = await createOpenCodeHarness(form(fields), { options: { fetch: transport.fetch,
    displayPolicy: (value, { field }) => field === 'question.option.description' ? undefined : value } });
  const replies = () => harness.requests().filter((entry) => entry.path?.endsWith(`/form/${id}/reply`));
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Fill each field'));
    let previous: AgentProviderOutput | undefined;
    let delivered = false;
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        const { request } = output.event.payload;
        assert.ok(request.requestKind === 'elicitation');
        assert.equal(request.fields.length, 16);
        const carrier = request.fields.at(-1);
        assert.equal(carrier?.label, carrierLabel);
        assert.ok(carrier?.kind === 'text');
        assert.equal(carrier.required, true);
        assert.equal(carrier.description, 'Enter a JSON object keyed by the native field names.\n'
          + '"f16": integer (required) An integer from 2 to 6.\n'
          + '"f17": string (required) At least 3 characters.\nAt most 4 characters.\nOptions: "blue".\n'
          // An untitled field's label is its key, display text as in a direct field.
          + '"f16" — f16\n"f17" — f17\n'
          + '"f17" (suggested answer) — Blue\n"f17" "blue" — Blue');
        assert.deepEqual(request.fields.slice(0, -1).map((field) => [field.label, field.kind, field.required]),
          first.map(({ key }) => [key, 'boolean', true]));
        assert.ok(previous?.kind === 'event' && previous.event.type === 'runtime.warning');
        assert.equal(previous.event.payload.code, 'opencode_form_display_altered');
        assert.deepEqual(previous.evidence?.data, { requestId: request.requestId, altered: [], hidden: ['fields[16].options[0].description'],
          truncated: ['fields[15]', 'fields[16]'], omitted: 0 });

        const direct = request.fields.slice(0, -1).map((field): AgentElicitationAnswer => ({ fieldId: field.fieldId, kind: 'boolean', value: true }));
        const answer = (value: string) => execution.resolveRequest({ resolution: {
          requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
          answers: [...direct, { kind: 'text', fieldId: carrier.fieldId, value }],
        } });
        for (const [value, reason] of [
          ['{', 'additional answers must be an object of OpenCode form values'],
          ['{"f16":2,"f17":{}}', 'additional answers must be an object of OpenCode form values'],
          ['{"f16":2}', 'field 17 is required'],
          ['{"f16":"2","f17":"blue"}', 'field 16 expects a number'],
          ['{"f16":1,"f17":"blue"}', 'field 16 is too small'],
          ['{"f16":2,"f17":"pink"}', 'field 17 expects one of its choices'],
          ['{"f1":false,"f16":2,"f17":"blue"}', 'additional answers name an unoffered field'],
        ] as const) {
          assert.deepEqual(await answer(value), { status: 'rejected', requestState: 'pending', error: {
            code: 'opencode_question_answer_invalid', message: `OpenCode would refuse this answer: ${reason}.`,
            category: 'invalid_request', recovery: { kind: 'retry' },
          } });
          assert.deepEqual(replies(), []);
        }
        assert.deepEqual(await answer('{"f16":2,"f17":"blue"}'), { status: 'delivered' });
        delivered = true;
      }
      previous = output;
    }
    assert.equal(delivered, true);
    assert.deepEqual(replies().map(({ method, body }) => [method, body]), [
      ['POST', { answer: { ...Object.fromEntries(first.map(({ key }) => [key, true])), f16: 2, f17: 'blue' } }],
    ]);
    assert.deepEqual(transport.answers.filter(({ path }) => path.endsWith(`/form/${id}/reply`)).map(({ status }) => status), [204]);
  } finally {
    await harness.dispose();
  }
});

test('fitting gives required fields the direct slots and marks prose cut after the JSON structure', async () => {
  const fields = [
    { key: 'firstOptional', type: 'boolean' },
    ...first,
    { key: 'remaining', type: 'string', required: true, title: 'x'.repeat(200), description: 'y'.repeat(1_700) },
    ...Array.from({ length: 3 }, (_, index) => ({ key: `optional${index + 1}`, type: 'boolean' })),
  ];
  const harness = await createOpenCodeHarness(form(fields));
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Prioritize required answers'));
    let previous: AgentProviderOutput | undefined;
    let observed = 0;
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        const { request } = output.event.payload;
        assert.ok(request.requestKind === 'elicitation');
        // An untitled field is labelled by its key, as OpenCode's TUI shows it.
        assert.deepEqual(request.fields.map(({ label }) => label), [...first.map(({ key }) => key), carrierLabel]);
        const carrier = request.fields.at(-1);
        const prefix = 'Enter a JSON object keyed by the native field names.\n'
          + '"remaining": string (required)\n"firstOptional": boolean (optional)\n"optional1": boolean (optional)\n'
          + `"optional2": boolean (optional)\n"optional3": boolean (optional)\n"firstOptional" — firstOptional\n`
          + `"remaining" — ${'x'.repeat(200)}\n"remaining" — `;
        assert.equal(carrier?.description, prefix + 'y'.repeat(2_000 - prefix.length));
        assert.ok(previous?.kind === 'event' && previous.event.type === 'runtime.warning');
        assert.deepEqual(previous.evidence?.data, { requestId: request.requestId, altered: [], hidden: [],
          truncated: ['fields[0]', 'fields[16]', 'fields[17]', 'fields[18]', 'fields[19]', 'fields[16].description',
            'fields[17].key', 'fields[18].key', 'fields[19].key'], omitted: 0 });
        assert.deepEqual(await execution.resolveRequest({ resolution: { requestKind: 'elicitation', requestId: request.requestId,
          disposition: 'canceled' } }), { status: 'delivered' });
        observed += 1;
      }
      previous = output;
    }
    assert.equal(observed, 1);
  } finally {
    await harness.dispose();
  }
});

test('the JSON carrier names a form\'s keys and options as OpenCode wrote them, structure never rewritten, and preserves an own __proto__ field', async () => {
  const key = `scope-${OPENCODE_TEST_KEY}`;
  const value = `option-${OPENCODE_TEST_KEY}`;
  const harness = await createOpenCodeHarness(form([...first, { key: '__proto__', type: 'boolean', required: true },
    { key, type: 'multiselect', required: true, minItems: 1, maxItems: 1, options: [
      { value, label: 'Private option' }, { value: 'option-[REDACTED]', label: 'Literal placeholder' },
    ] }]));
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Use the published names'));
    let delivered = 0;
    for await (const output of execution.outputs) {
      if (output.kind !== 'event' || output.event.type !== 'request.opened') continue;
      const { request } = output.event.payload;
      assert.ok(request.requestKind === 'elicitation');
      const carrier = request.fields.at(-1);
      assert.ok(carrier?.kind === 'text');
      assert.equal(carrier.description, 'Enter a JSON object keyed by the native field names.\n'
        + `"__proto__": boolean (required)\n"${key}": multiselect (array of strings) (required) `
        + `Choose at least 1.\nChoose at most 1.\nOptions: "${value}", "option-[REDACTED]".\n`
        // The key as a label is display text: the credential in it is replaced there, never in the key itself.
        + `"__proto__" — __proto__\n"${key}" — scope-[REDACTED]\n`
        + `"${key}" "${value}" — Private option\n"${key}" "option-[REDACTED]" — Literal placeholder`);
      const direct = request.fields.slice(0, -1).map((field): AgentElicitationAnswer => ({ fieldId: field.fieldId, kind: 'boolean', value: false }));
      const result = await execution.resolveRequest({ resolution: { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [...direct, { kind: 'text', fieldId: carrier.fieldId, value: `{"__proto__":true,${JSON.stringify(key)}:[${JSON.stringify(value)}]}` }] },
      });
      assert.deepEqual(result, { status: 'delivered' });
      delivered += 1;
    }
    assert.equal(delivered, 1);
    const expected = Object.fromEntries([...first.map(({ key }) => [key, false]), ['__proto__', true], [key, [value]]]);
    assert.deepEqual(harness.requests().filter((entry) => entry.path?.endsWith(`/form/${id}/reply`)).map(({ body }) => body),
      [{ answer: expected }]);
  } finally {
    await harness.dispose();
  }
});
