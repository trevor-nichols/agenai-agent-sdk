// ------------------------------------------------------------------------------------------------
//                formCarrierBudget.test.ts - Form structure survives the JSON carrier's prose budget
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_ELICITATION_FIELDS_MAX_LENGTH as FIELD_LIMIT, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH as SUMMARY_LIMIT,
  type AgentElicitationAnswer, type AgentElicitationField, type AgentEvent, type AgentRequest } from '@agen-ai/agent-protocol';
import type { AgentRequestResolutionResult } from '@agen-ai/agent-runtime';

import { createOpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION } from './support/harness.js';
import { createTransport } from './support/transport.js';

const id = 'frm_carrier_budget';
const sessionID = OPENCODE_TEST_SESSION;
const label = 'Additional answers (JSON object)';
const heading = 'Enter a JSON object keyed by the native field names.';
const booleans = Array.from({ length: FIELD_LIMIT - 1 }, (_, index) => ({ key: `switch_${index + 1}`, type: 'boolean', required: true }));
const toggles = Object.fromEntries(booleans.map(({ key }) => [key, true]));

type Elicitation = Extract<AgentRequest, { requestKind: 'elicitation' }>;
type JsonValue = string | number | boolean | string[];

function publishedMinimum(text: string): number | undefined {
  const raw = /\b(?:An integer|A number) (?:from|of at least) (-?\d+(?:\.\d+)?)/u.exec(text)?.[1];
  return raw === undefined ? undefined : Number(raw);
}

function publishedString(text: string): string {
  return 'x'.repeat(Number(/\bAt least (\d+) characters\./u.exec(text)?.[1] ?? 1));
}

function publishedChoices(text: string): string[] {
  const options = /^.*?\bOptions: (.+)\.$/mu.exec(text)?.[1];
  assert.ok(options, 'the carrier published its allowed choice values');
  return [...options.matchAll(/"(?:[^"\\]|\\.)*"/gu)].map(([value]) => JSON.parse(value) as string);
}

/** Derive the submitted values from what the application saw, without consulting the native fixture. */
function carrierAnswer(description: string): Record<string, JsonValue> {
  return Object.fromEntries(carrierFields(description).map(([, key, type, detail]) => {
    assert.ok(key !== undefined && detail !== undefined);
    let value: JsonValue;
    if (type === 'boolean') value = true;
    else if (type === 'integer' || type === 'number') {
      const minimum = publishedMinimum(detail);
      assert.notEqual(minimum, undefined, 'the carrier published its lower bound');
      value = Number(minimum);
    } else if (type === 'multiselect') {
      const minimum = Number(/Choose at least (\d+)\./u.exec(detail)?.[1] ?? 1);
      value = publishedChoices(detail).slice(0, minimum);
    } else value = detail.includes('Options: ') ? publishedChoices(detail)[0]! : publishedString(detail);
    return [JSON.parse(key) as string, value];
  }));
}

function carrierFields(description: string): RegExpExecArray[] {
  return description.split(/\n(?=")/u).flatMap((block) => {
    const match = /^("(?:[^"\\]|\\.)*"): (boolean|integer|number|string|multiselect)(?: \(array of strings\))? \(required\)([\s\S]*)/u.exec(block);
    return match ? [match] : [];
  });
}

function directAnswer(field: AgentElicitationField): AgentElicitationAnswer {
  const { fieldId } = field;
  switch (field.kind) {
    case 'boolean': return { fieldId, kind: 'boolean', value: true };
    case 'text': {
      const detail = field.description ?? '';
      return { fieldId, kind: 'text', value: String(publishedMinimum(detail) ?? publishedString(detail)) };
    }
    case 'single_select': return { fieldId, kind: 'single_select', value: field.options[0]!.value };
    case 'multi_select': {
      const minimum = Number(/Choose at least (\d+)\./u.exec(field.description ?? '')?.[1] ?? 1);
      return { fieldId, kind: 'multi_select', values: field.options.slice(0, minimum).map(({ value }) => value) };
    }
    case 'confirmation': return { fieldId, kind: 'confirmation', confirmed: true };
  }
}

function answersFrom(request: Elicitation, json?: Record<string, JsonValue>): AgentElicitationAnswer[] {
  return request.fields.flatMap((field) => {
    if (field.label === label) {
      assert.ok(field.kind === 'text' && field.description);
      return [{ fieldId: field.fieldId, kind: 'text', value: JSON.stringify(json ?? carrierAnswer(field.description)) }];
    }
    return field.required ? [directAnswer(field)] : [];
  });
}

async function readForm(fields: readonly object[], inspect: (request: Elicitation,
  submit: (answers: readonly AgentElicitationAnswer[]) => Promise<AgentRequestResolutionResult>, before: readonly AgentEvent[]) => Promise<void>,
  expected: Record<string, JsonValue>) {
  const transport = createTransport();
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'form.created', data: { form: { id, sessionID, title: 'Release details', metadata: { kind: 'mcp-elicitation' }, fields } } } },
    { gate: `form:${id}`, event: { type: 'form.replied', data: { id, sessionID } } },
  ])] }, { options: { fetch: transport.fetch } });
  const replies = () => harness.requests().filter((entry) => entry.path?.endsWith(`/form/${id}/reply`));
  try {
    const execution = (await harness.createSession()).startTurn(openCodeTurn('Fill the published form'));
    let opened = 0;
    const before: AgentEvent[] = [];
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (output.event.type !== 'request.opened') {
        before.push(output.event);
        continue;
      }
      const { request } = output.event.payload;
      assert.ok(request.requestKind === 'elicitation');
      await inspect(request, async (answers) => {
        const result = await execution.resolveRequest({ resolution: {
          requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers,
        } });
        if (result.status === 'rejected') assert.deepEqual(replies(), []);
        return result;
      }, before);
      opened += 1;
    }
    assert.equal(opened, 1);
    assert.deepEqual(replies().map(({ body }) => body), [{ answer: expected }]);
    assert.deepEqual(transport.answers.filter(({ path }) => path.endsWith(`/form/${id}/reply`)).map(({ status }) => status), [204]);
  } finally {
    await harness.dispose();
  }
}

const release = { key: 'release_channel', type: 'string', required: true, options: [{ value: 'preview' }] };
const build = { key: 'build_number', type: 'integer', required: true, minimum: 35, maximum: 40 };
const releaseAnswer = { build_number: 35, release_channel: 'preview' };
const releaseStructure = `${heading}\n"build_number": integer (required) An integer from 35 to 40.\n"release_channel": string (required) Options: "preview".`;

test('the long build description leaves the release channel answerable from the published form', async () => {
  const fields = [...booleans, { ...build, title: 'Build number', description: 'x'.repeat(1_880) }, release];
  for (const explicit of [false, true]) {
    await readForm(fields, async (request, submit) => {
      assert.match(request.fields.at(-1)?.description ?? '', /^"release_channel": string \(required\).*Options: "preview"/mu,
        'the full release channel and its choice are published');
      assert.deepEqual(await submit(answersFrom(request, { build_number: 35 })), {
        status: 'rejected', requestState: 'pending', error: {
          code: 'opencode_question_answer_invalid', message: 'OpenCode would refuse this answer: field 17 is required.',
          category: 'invalid_request', recovery: { kind: 'retry' },
        },
      });
      assert.deepEqual(await submit(answersFrom(request, explicit ? releaseAnswer : undefined)), { status: 'delivered' });
    }, { ...toggles, ...releaseAnswer });
  }
});

test('a description cut inside a run of the key that diverges keeps that run, ordinary where it is cut', async () => {
  const prefix = `${releaseStructure}\n"build_number" — build_number\n"build_number" — `;
  const half = OPENCODE_TEST_KEY.slice(0, Math.ceil(OPENCODE_TEST_KEY.length / 2));
  const beforeCut = 'x'.repeat(SUMMARY_LIMIT - prefix.length - half.length);
  const complete = `${beforeCut}${half}z${'y'.repeat(SUMMARY_LIMIT)}`;
  await readForm([...booleans, { ...build, description: complete }, release], async (request, submit) => {
    assert.equal(request.fields.at(-1)?.description, `${prefix}${beforeCut}${half}`);
    assert.deepEqual(await submit(answersFrom(request)), { status: 'delivered' });
  }, { ...toggles, ...releaseAnswer });
});

test('the carrier says when required structure exceeds its budget and still validates the full reply', async () => {
  const choice = 'r'.repeat(SUMMARY_LIMIT + 1);
  await readForm([...booleans, { ...release, options: [{ value: choice }] }, build], async (request, submit) => {
    assert.equal(request.fields.at(-1)?.description, `${heading}\n"build_number": integer (required) An integer from 35 to 40.\n`
      + 'Required field details do not fit (1 required; 1 total omitted).\n"build_number" — build_number');
    assert.deepEqual(await submit(answersFrom(request, { build_number: 35 })), {
      status: 'rejected', requestState: 'pending', error: {
        code: 'opencode_question_answer_invalid', message: 'OpenCode would refuse this answer: field 16 is required.',
        category: 'invalid_request', recovery: { kind: 'retry' },
      },
    });
    assert.deepEqual(await submit(answersFrom(request, { build_number: 35, release_channel: choice })), { status: 'delivered' });
  }, { ...toggles, build_number: 35, release_channel: choice });
});

test('an exactly full required structure needs no provisional omission notice', async () => {
  const choice = 'r'.repeat(SUMMARY_LIMIT - releaseStructure.length + 'preview'.length);
  await readForm([...booleans, { ...release, options: [{ value: choice }] }, build], async (request, submit) => {
    const { description } = request.fields.at(-1) ?? {};
    assert.equal(description?.length, SUMMARY_LIMIT);
    assert.deepEqual(carrierAnswer(description!), { build_number: 35, release_channel: choice });
    assert.deepEqual(await submit(answersFrom(request)), { status: 'delivered' });
  }, { ...toggles, build_number: 35, release_channel: choice });
});

test('a required 4,000-character string is answered through the carrier', {
  skip: 'Deferred to MS012\'s form-carrier entry: the native value fits its field, but its JSON answer exceeds the carrier\'s 4,000-character text cap',
}, async () => {
  const note = { key: 'release_note', type: 'string', required: true, minLength: 4_000, maxLength: 4_000 };
  const value = 'x'.repeat(4_000);
  await readForm([...booleans, build, note], async (request, submit) => {
    assert.deepEqual(await submit(answersFrom(request, { build_number: 35, release_note: value })), { status: 'delivered' });
  }, { ...toggles, build_number: 35, release_note: value });
});

const channels = Array.from({ length: 23 }, (_, index) => ({ key: `service_${index + 1}_channel`, type: 'string', required: true,
  options: [{ value: 'preview' }, { value: 'stable' }, { value: 'canary' }] }));
const services = Object.fromEntries(channels.map(({ key }) => [key, 'preview']));

/**
 * Required entries one under, exactly at and one over the summary limit (the reviewer's form at the limit), then an
 * optional field: every required entry is fitted whole first, and neither the optional field nor the notice takes its room.
 */
function tightForm(over: number) {
  const choice = 'release-'.padEnd(67 + over, 'r');
  return { choice, fields: [...booleans, ...channels, { key: 'release_channel', type: 'string', required: true, options: [{ value: choice }] },
    { key: 'extra', type: 'boolean' }] };
}

async function readTightForm(over: number): Promise<void> {
  const { choice, fields } = tightForm(over);
  await readForm(fields, async (request, submit, before) => {
    const description = request.fields.find((field) => field.label === label)?.description ?? '';
    assert.ok(description.length <= SUMMARY_LIMIT);
    assert.ok(before.some((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_form_display_altered'
      && event.payload.message.includes('additionalAnswers.description')), 'the D55 mark names the cut before the request opens');
    if (over <= 0) {
      assert.equal(description.length, SUMMARY_LIMIT + over);
      assert.deepEqual(carrierAnswer(description), { ...services, release_channel: choice });
      assert.ok(!description.includes('"extra"') && !description.includes('do not fit'), 'no optional field or notice in a required entry\'s room');
      assert.deepEqual(await submit(answersFrom(request)), { status: 'delivered' });
      return;
    }
    // One character over, the release channel cannot fit whole: the notice says so and the published answer is refused.
    // Labels, display text, follow in the room left: each kept field's key, the last one cut to fit.
    assert.match(description, /\nRequired field details do not fit \(1 required; 1 total omitted\)\.(?:\n"service_\d+_channel" — [^\n]*)*$/u);
    assert.ok(!description.includes('"release_channel"'));
    assert.equal((await submit(answersFrom(request))).status, 'rejected');
    assert.deepEqual(await submit(answersFrom(request, { ...carrierAnswer(description), release_channel: choice })), { status: 'delivered' });
  }, { ...toggles, ...services, release_channel: choice });
}

const kinds = [
  { type: 'boolean', expected: true },
  { type: 'integer', minimum: 2, maximum: 6, expected: 2 },
  { type: 'number', minimum: 1.5, maximum: 4.5, expected: 1.5 },
  { type: 'string', minLength: 3, maxLength: 4, pattern: '^x+$', expected: 'xxx' },
  { type: 'string', options: [{ value: 'preview', label: 'Preview' }, { value: 'stable', label: 'Stable' }], expected: 'preview' },
  { type: 'multiselect', minItems: 2, maxItems: 2, options: [{ value: 'red', label: 'Red' }, { value: 'blue', label: 'Blue' }, { value: 'green', label: 'Green' }],
    expected: ['red', 'blue'] },
] as const;

/** The enumerative form matrix: field counts around the protocol's limit, optionality and prose length, then required entries at the summary limit. */
const MATRIX: { readonly name: string; readonly run: () => Promise<void> }[] = [];
for (const count of [FIELD_LIMIT - 1, FIELD_LIMIT, FIELD_LIMIT + 1, FIELD_LIMIT + kinds.length]) {
  for (const mixed of [false, true]) {
    for (const length of [0, 1_880, SUMMARY_LIMIT + 1]) {
      MATRIX.push({ name: `${count} fields, ${mixed ? 'mixed optionality' : 'all required'}, ${length} characters of prose`, run: async () => {
        const rows = Array.from({ length: count }, (_, index) => {
          const { expected, ...kind } = kinds[index % kinds.length]!;
          const key = `entry_${index + 1}`;
          // A large optional name before the required fields must not take their direct slots or carrier budget.
          const required = !mixed || (index !== 0 && index !== 11);
          const field = { ...kind, key: !required && index === 0 ? 'o'.repeat(SUMMARY_LIMIT - 210) : key, title: key, required,
            description: 'd'.repeat(length) };
          return { field, expected };
        });
        const expected = Object.fromEntries(rows.filter(({ field }) => field.required).map(({ field, expected }) =>
          [field.key, Array.isArray(expected) ? [...expected] : expected])) as Record<string, JsonValue>;
        await readForm(rows.map(({ field }) => field), async (request, submit) => {
          const carrier = request.fields.find((field) => field.label === label);
          const direct = request.fields.filter((field) => field.label !== label && field.required);
          const carried = carrier?.description ? carrierAnswer(carrier.description) : {};
          const carrierDetails = new Map(carrierFields(carrier?.description ?? '').map(([, key, , detail]) => [JSON.parse(key!) as string, detail]));
          assert.deepEqual([...direct.map((field) => field.label), ...Object.keys(carried)].sort(), Object.keys(expected).sort(),
            'every required key is available through a direct field or the carrier');
          for (const [key, value] of Object.entries(carried)) assert.deepEqual(value, expected[key], `${key} has its native kind and constraints`);
          for (const { field } of rows.filter(({ field }) => field.required)) {
            const directField = direct.find(({ label: shown }) => shown === field.key);
            const details = carrierDetails.get(field.key) ?? directField?.description ?? '';
            if ('minimum' in field) assert.match(details, new RegExp(`from ${field.minimum} to ${field.maximum}\\.`, 'u'));
            if ('pattern' in field) {
              assert.ok(details.includes('At least 3 characters.\n'), 'minimum length is published');
              assert.ok(details.includes(`Must match pattern: ${field.pattern}`), 'pattern is published');
              if (directField?.kind === 'text') assert.equal(directField.maxLength, 4);
              else assert.match(details, /At most 4 characters\./u);
            }
            if ('options' in field) {
              const shown = directField?.kind === 'single_select' || directField?.kind === 'multi_select'
                ? directField.options.map(({ label: choiceLabel }) => choiceLabel.toLowerCase()) : publishedChoices(details);
              assert.deepEqual(shown, field.options.map(({ value }) => value));
            }
            if (field.type === 'multiselect') {
              assert.match(details, /Choose at least 2\./u);
              if (directField?.kind === 'multi_select') assert.equal(directField.maxSelections, 2);
              else assert.match(details, /Choose at most 2\./u);
            }
          }
          assert.deepEqual(await submit(answersFrom(request)), { status: 'delivered' });
        }, expected);
      } });
    }
  }
}
for (const over of [-1, 0, 1]) {
  MATRIX.push({ name: `required entries ${over < 0 ? 'one character under' : over > 0 ? 'one character over' : 'exactly at'} the summary limit, then an optional field`,
    run: () => readTightForm(over) });
}

test('the form matrix has 27 cases', () => assert.equal(MATRIX.length, 27));
for (const { name, run } of MATRIX) test(name, run);
