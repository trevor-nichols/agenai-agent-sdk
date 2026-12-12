// ------------------------------------------------------------------------------------------------
//                formOrigin.test.ts - A form's structure is verbatim by origin: the harness's values round-trip, the model's are text (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_ELICITATION_FIELDS_MAX_LENGTH, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const FORM = 'frm_origin0001';

/** One choice field per slot, then one more, so the carrier takes a slot and the last fields travel in it; each with the same choice. */
function form(kind: string, option: Readonly<{ value: string; label: string }>) {
  const fields = Array.from({ length: AGENT_ELICITATION_FIELDS_MAX_LENGTH + 1 }, (_, index) => ({ key: `q${index}`, title: `Question ${index}`,
    type: 'string', options: [option] }));
  return [
    { event: { type: 'form.created', data: { form: { id: FORM, sessionID: OPENCODE_TEST_SESSION, title: 'Choose', metadata: { kind }, fields } } } },
    { gate: `form:${FORM}`, event: { type: 'form.replied', data: { id: FORM, sessionID: OPENCODE_TEST_SESSION } } },
  ];
}

/** Each field's only choice, and every carried field answered in the carrier with what its description offers. */
function answer(request: AgentRequest): AgentRequestResolution | 'skip' {
  if (request.requestKind !== 'elicitation') return 'skip';
  return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map((field) => {
    if (field.kind === 'single_select') return { fieldId: field.fieldId, kind: 'single_select' as const, value: field.options[0]!.value };
    const carried = [...(field.description ?? '').matchAll(/^"([^"]+)": string \(optional\) Options: "([^"]+)"/gmu)].map(([, key, offered]) => [key, offered]);
    return { fieldId: field.fieldId, kind: 'text' as const, value: JSON.stringify(Object.fromEntries(carried)) };
  }) } as AgentRequestResolution;
}

async function asked(kind: string, option: Readonly<{ value: string; label: string }>, input: { policy?: ProviderDisplayPolicy; extraSecretValues?: readonly string[] }) {
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(form(kind, option))] },
    { options: { ...(input.policy ? { displayPolicy: input.policy } : {}), ...(input.extraSecretValues ? { extraSecretValues: input.extraSecretValues } : {}) } });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Choose'), answer);
    const opened = events.find((event) => event.type === 'request.opened');
    assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'elicitation');
    const reply = harness.requests().find((entry) => typeof entry.path === 'string' && entry.path.endsWith(`/form/${FORM}/reply`));
    return { events, request: opened.payload.request, reply: reply?.body?.answer as Record<string, unknown> | undefined };
  } finally {
    await harness.dispose();
  }
}

const TARGET = { value: 'project-target-v1', label: 'The project target' };

for (const hostile of ['refusing', 'throwing'] as const) {
  test(`an MCP form's choice value is structure under a ${hostile} policy: never shown to it, offered verbatim, and OpenCode gets its own value`,
    { timeout: 30_000 }, async () => {
      const asks: Readonly<{ value: string; field: string }>[] = [];
      const policy: ProviderDisplayPolicy = (value, { field }) => {
        asks.push({ value, field });
        if (hostile === 'throwing') throw new Error('the policy refuses everything');
        return undefined;
      };
      const { request, reply, events } = await asked('mcp-elicitation', TARGET, { policy });
      assert.equal(events.at(-1)?.type, 'turn.completed');
      // A key reaches the policy only as the label OpenCode's TUI shows for a field whose title is not shown.
      assert.deepEqual(asks.filter(({ value, field }) => value.includes(TARGET.value) || (/^q\d+$/u.test(value) && field !== 'question.field.label')), [],
        'a value, or a key outside a label, reached the policy');
      const first = request.fields[0]!;
      assert.ok(first.kind === 'single_select');
      assert.deepEqual(first.options.map(({ label }) => label), ['Choice 1']);
      assert.equal(first.label, 'Field 1');
      assert.ok(request.fields.at(-1)?.description?.includes(`Options: "${TARGET.value}"`), request.fields.at(-1)?.description);
      assert.deepEqual(Object.values(reply ?? {}), Array.from({ length: AGENT_ELICITATION_FIELDS_MAX_LENGTH + 1 }, () => TARGET.value));
    });
}

test('a question tool\'s choice values are the model\'s text: offered by local ids, every published copy guarded, and OpenCode gets its own value',
  { timeout: 30_000 }, async () => {
    const secret = 'sk-model-written-0123456789';
    const option = { value: `Red ${secret}`, label: 'Red' };
    const { request, reply, events } = await asked('question', option, { extraSecretValues: [secret] });
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assert.ok(!JSON.stringify(events).includes(secret), 'a published copy carries the model\'s protected text');
    const first = request.fields[0]!;
    assert.ok(first.kind === 'single_select');
    assert.deepEqual(first.options.map(({ value }) => value), ['choice-1']);
    assert.ok(request.fields.at(-1)?.description?.includes('Options: "choice-1"'), request.fields.at(-1)?.description);
    assert.deepEqual(Object.values(reply ?? {}), Array.from({ length: AGENT_ELICITATION_FIELDS_MAX_LENGTH + 1 }, () => option.value));
  });

test('a form neither the question tool nor an MCP schema wrote (a plugin\'s) fails closed: its keys and choice values travel as local ids, '
  + 'a native key in the JSON answer is refused, and OpenCode gets its own keys and values', { timeout: 30_000 }, async () => {
  const { request, reply, events } = await asked('plugin-review', TARGET, {});
  assert.equal(events.at(-1)?.type, 'turn.completed');
  const carrier = request.fields.at(-1)?.description ?? '';
  assert.ok(carrier.startsWith('Enter a JSON object keyed by the field names below.'), carrier);
  assert.match(carrier, new RegExp(`^"field-${AGENT_ELICITATION_FIELDS_MAX_LENGTH}": string \\(optional\\) Options: "choice-1"`, 'mu'));
  assert.ok(!carrier.includes(`"q${AGENT_ELICITATION_FIELDS_MAX_LENGTH - 1}"`) && !carrier.includes(TARGET.value), carrier);
  assert.deepEqual(reply, Object.fromEntries(Array.from({ length: AGENT_ELICITATION_FIELDS_MAX_LENGTH + 1 }, (_, index) => [`q${index}`, TARGET.value])));
});

/** One untitled required field, as OpenCode's TUI labels it by its key. */
async function untitled(policy?: ProviderDisplayPolicy) {
  const field = { key: 'deploymentRegion', type: 'string', required: true };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id: FORM, sessionID: OPENCODE_TEST_SESSION, title: 'Deploy', metadata: { kind: 'mcp-elicitation' },
      fields: [field] } } } },
    { gate: `form:${FORM}`, event: { type: 'form.replied', data: { id: FORM, sessionID: OPENCODE_TEST_SESSION } } },
  ])] }, policy ? { options: { displayPolicy: policy } } : {});
  try {
    let label: string | undefined;
    await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Deploy'), (request) => {
      if (request.requestKind !== 'elicitation') return 'skip';
      label = request.fields[0]?.label;
      return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered',
        answers: [{ fieldId: request.fields[0]!.fieldId, kind: 'text', value: 'eu-west-1' }] } as AgentRequestResolution;
    });
    const reply = harness.requests().find((entry) => typeof entry.path === 'string' && entry.path.endsWith(`/form/${FORM}/reply`));
    return { label, reply: reply?.body?.answer };
  } finally {
    await harness.dispose();
  }
}

test('an untitled field is labelled by its key, as OpenCode\'s TUI shows it, and the key stays verbatim in the reply', { timeout: 30_000 }, async () => {
  assert.deepEqual(await untitled(), { label: 'deploymentRegion', reply: { deploymentRegion: 'eu-west-1' } });
});

/** A plugin's form: titled fields filling the direct slots, then two untitled ones with the same choices, carried in the JSON answer. */
async function regions(policy?: ProviderDisplayPolicy) {
  const choices = [{ value: 'eu-west-1', label: 'Europe' }, { value: 'us-east-1', label: 'US East' }];
  const fields = [...Array.from({ length: AGENT_ELICITATION_FIELDS_MAX_LENGTH - 1 }, (_, index) => ({ key: `q${index}`, title: `Question ${index}`,
    type: 'string', required: true, options: choices })),
  { key: 'deploymentRegion', type: 'string', required: true, options: choices }, { key: 'replicationRegion', type: 'string', required: true, options: choices }];
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id: FORM, sessionID: OPENCODE_TEST_SESSION, title: 'Deploy', metadata: { kind: 'plugin-deploy' }, fields } } } },
    { gate: `form:${FORM}`, event: { type: 'form.replied', data: { id: FORM, sessionID: OPENCODE_TEST_SESSION } } },
  ])] }, policy ? { options: { displayPolicy: policy } } : {});
  try {
    let carrier = '';
    await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Deploy'), (request) => {
      if (request.requestKind !== 'elicitation') return 'skip';
      carrier = request.fields.at(-1)?.description ?? '';
      return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: request.fields.map((field) => (field.kind === 'single_select'
        ? { fieldId: field.fieldId, kind: 'single_select' as const, value: field.options[0]!.value }
        : { fieldId: field.fieldId, kind: 'text' as const, value: JSON.stringify({ 'field-16': 'choice-1', 'field-17': 'choice-2' }) })) } as AgentRequestResolution;
    });
    const reply = harness.requests().find((entry) => typeof entry.path === 'string' && entry.path.endsWith(`/form/${FORM}/reply`));
    return { carrier, reply: reply?.body?.answer as Record<string, unknown> | undefined };
  } finally {
    await harness.dispose();
  }
}

test('untitled fields carried in the JSON answer keep their native labels: each is labelled by its key, through the policy, while the '
  + 'key the application sends back stays a local id', { timeout: 30_000 }, async () => {
  const plain = await regions();
  assert.match(plain.carrier, /^"field-16" — deploymentRegion$/mu, plain.carrier);
  assert.match(plain.carrier, /^"field-17" — replicationRegion$/mu, plain.carrier);
  assert.ok(!/"deploymentRegion"|"replicationRegion"/u.test(plain.carrier), 'a native key travels as a key');
  assert.deepEqual([plain.reply?.deploymentRegion, plain.reply?.replicationRegion], ['eu-west-1', 'us-east-1']);
  const seen: string[] = [];
  const shouting = await regions((value, { field }) => {
    if (field === 'question.field.label') seen.push(value);
    return value.toUpperCase();
  });
  assert.match(shouting.carrier, /^"field-16" — DEPLOYMENTREGION$/mu, shouting.carrier);
  assert.match(shouting.carrier, /^"field-17" — REPLICATIONREGION$/mu, shouting.carrier);
  assert.ok(seen.includes('deploymentRegion') && seen.includes('replicationRegion'), JSON.stringify(seen));
  assert.deepEqual([shouting.reply?.deploymentRegion, shouting.reply?.replicationRegion], ['eu-west-1', 'us-east-1']);
});

test('a key shown as a label is display text: it goes through the policy like any label, and the reply still carries the key verbatim',
  { timeout: 30_000 }, async () => {
    const seen: string[] = [];
    const policy: ProviderDisplayPolicy = (value, { field }) => {
      if (field === 'question.field.label') seen.push(value);
      return value.toUpperCase();
    };
    assert.deepEqual(await untitled(policy), { label: 'DEPLOYMENTREGION', reply: { deploymentRegion: 'eu-west-1' } });
    assert.deepEqual(seen, ['deploymentRegion']);
  });
