// ------------------------------------------------------------------------------------------------
//                formDisplayMarks.test.ts - Policy changes to native form prose are marked before it can be answered
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION } from './support/harness.js';

const id = 'frm_display_mark';
const sessionID = OPENCODE_TEST_SESSION;
const url = 'https://example.test/confirm';
const fields = [
  { key: 'color', type: 'string', title: 'Choose a color', description: 'Color details', placeholder: 'Your color',
    default: 'blue', options: [{ value: 'blue', label: 'Blue', description: 'Blue details' }] },
  { key: 'confirm', type: 'external', url },
];
const scenario = { events: [openCodeSyntheticTurn([
  { event: { type: 'form.created', data: { form: { id, sessionID, title: 'Surface finish',
    metadata: { kind: 'mcp-elicitation', message: 'Choose a finish.' }, fields } } } },
  { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID } } },
])] };

for (const rewrite of [false, true]) {
  const name = rewrite ? 'rewriting every form prose field' : 'hiding a choice description';
  test(`${name} leaves structured evidence immediately before the request opens`, async () => {
    const harness = await createOpenCodeHarness(scenario, { options: { displayPolicy(value, { field, kind }) {
      if (kind !== 'display' || !field.startsWith('question.')) return value;
      if (rewrite) return `⟦${value}⟧`;
      return field === 'question.option.description' ? undefined : value;
    } } });
    try {
      const execution = (await harness.createSession()).startTurn(openCodeTurn('Choose a color'));
      let previous: AgentProviderOutput | undefined;
      let opens = 0;
      for await (const output of execution.outputs) {
        if (output.kind === 'event' && output.event.type === 'request.opened') {
          const { request } = output.event.payload;
          assert.ok(request.requestKind === 'elicitation');
          assert.ok(previous?.kind === 'event' && previous.event.type === 'runtime.warning', 'the display change is published before the request');
          assert.equal(previous.event.payload.code, 'opencode_form_display_altered');
          assert.deepEqual(previous.event.providerRefs, output.event.providerRefs);
          assert.equal(previous.evidence?.category, 'provider_event');
          assert.equal(previous.evidence?.source, 'form.created');
          assert.deepEqual(previous.evidence?.data, { requestId: request.requestId, altered: rewrite ? [
            'fields[0].options[0].label', 'fields[0].options[0].description', 'fields[0].title', 'fields[0].hint',
            'fields[0].placeholder', 'fields[0].description', 'fields[1].key', 'fields[1].url', 'fields[1].hint', 'metadata.message', 'title',
          ] : [], hidden: rewrite ? [] : ['fields[0].options[0].description'], truncated: [], omitted: 0 });
          const [color, external] = request.fields;
          assert.ok(color?.kind === 'single_select' && external?.kind === 'confirmation');
          const shown = (text: string) => rewrite ? `⟦${text}⟧` : text;
          assert.equal(request.prompt, `OpenCode asks: ${shown('Surface finish')}\n\n${shown('Choose a finish.')}`);
          assert.deepEqual([color.label, color.description, external.label, external.description], [
            shown('Choose a color'), [shown('Color details'), shown('Your color'), shown("OpenCode's suggested answer: Blue.")].join('\n'),
            // An untitled field is labelled by its key, as OpenCode's TUI shows it.
            shown('confirm'), [shown(url), shown('Open or copy the URL, complete the external action, then confirm.')].join('\n'),
          ]);
          assert.deepEqual(color.options, [{ value: 'choice-1', label: shown('Blue'),
            ...(rewrite ? { description: '⟦Blue details⟧' } : {}) }]);
          assert.deepEqual(await execution.resolveRequest({ resolution: {
            requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
            answers: [{ kind: 'single_select', fieldId: color.fieldId, value: 'choice-1' }, { kind: 'confirmation', fieldId: external.fieldId, confirmed: true }],
          } }), { status: 'delivered' });
          opens += 1;
        }
        previous = output;
      }
      assert.equal(opens, 1);
      assert.deepEqual(harness.requests().filter((entry) => entry.path?.endsWith(`/form/${id}/reply`)).map(({ body }) => body),
        [{ answer: { color: 'blue', confirm: true } }]);
    } finally {
      await harness.dispose();
    }
  });
}

test('long titles and field prose leave the form message and answer constraints visible', async () => {
  const title = 't'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH + 1);
  const message = 'Choose a supported build number.';
  const description = 'd'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH + 1);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id, sessionID, title, metadata: { message },
      fields: [{ key: 'build', title: 'Build number', description, type: 'integer', minimum: 35, maximum: 40, required: true }] } } } },
    { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID } } },
  ])] });
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Choose a build number'));
    let previous: AgentProviderOutput | undefined;
    let opened = 0;
    for await (const output of execution.outputs) {
      if (output.kind === 'event' && output.event.type === 'request.opened') {
        const { request } = output.event.payload;
        assert.ok(request.requestKind === 'elicitation');
        const [field] = request.fields;
        assert.ok(field?.kind === 'text');
        const suffix = '\nAn integer from 35 to 40.';
        assert.equal(field.description, 'd'.repeat(AGENT_PROTOCOL_SUMMARY_MAX_LENGTH - suffix.length) + suffix);
        const head = 'OpenCode asks: ';
        const tail = `\n\n${message}`;
        assert.equal(request.prompt, head + 't'.repeat(AGENT_PROTOCOL_TEXT_MAX_LENGTH - head.length - tail.length) + tail);
        assert.deepEqual(previous?.kind === 'event' && previous.evidence?.data, {
          requestId: request.requestId, altered: [], hidden: [], truncated: ['fields[0].description', 'title'], omitted: 0,
        });
        assert.deepEqual(await execution.resolveRequest({ resolution: {
          requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
          answers: [{ fieldId: field.fieldId, kind: 'text', value: '35' }],
        } }), { status: 'delivered' });
        opened += 1;
      }
      previous = output;
    }
    assert.equal(opened, 1);
    assert.deepEqual(harness.requests().filter((entry) => entry.path?.endsWith(`/form/${id}/reply`)).map(({ body }) => body),
      [{ answer: { build: 35 } }]);
  } finally {
    await harness.dispose();
  }
});
