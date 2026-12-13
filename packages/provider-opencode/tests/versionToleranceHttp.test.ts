import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { OPENCODE_RECORDINGS } from '../src/testing/index.js';
import { errorCases, errorVariants, REFUSED } from './support/errorAnswers.js';
import { createOpenCodeHarness, openCodeTurn, runOpenCodeTurn } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';
import { ACCOUNTS, CANCELED_LOGIN, CONSOLE_QUOTA, ENVIRONMENT, LOGIN, QUOTA, recordedAdmissionFetch, SIGN_IN_NEEDED, turnSource } from './support/httpSources.js';
import { assertEcho, assertParity, assertRequests, diagnosticPaths, isEcho, runParity, type ParityRun, type ParityScenario } from './support/parity.js';
import {
  answerPositions,
  answerPrefix,
  eventPositions,
  recordedAuthenticationAnswers,
  replaceAtPath,
  unmetSchemaPositions,
  type ObservedAnswer,
} from './support/positions.js';
import { readPublished } from './support/publicReading.js';
import { ANSWER_READING, EVENT_READING, reading, SEPARATELY_READ, VOCABULARIES } from './support/readings.js';
import { openApiParameterPositions, openApiPositions, readOpenCodeOpenApi } from './support/schema.js';
import { future, FUTURE_FIELD, FUTURE_VALUE, objectsIn, record, records } from './support/tolerance.js';
import { createTransport, type TransportEdit } from './support/transport.js';

const doc = readOpenCodeOpenApi();

/**
 * Together these receive every answer the provider asks `opencode serve` (and OpenCode Go) for, and at each position
 * it branches on, values it reads two ways or the reading it gives an unknown one.
 */
const SOURCES: readonly ParityScenario[] = [...OPENCODE_RECORDINGS.map((name) => {
  const source = { ...turnSource(name), createFetch: () => recordedAdmissionFetch(name) };
  // Keep the interrupt unsettled long enough to replay the active-session response.
  return name === 'nested-subagents-interrupt' ? { ...source, scenario: { ...source.scenario, interruptSettleMs: 1_000 } } : source;
}), ACCOUNTS, SIGN_IN_NEEDED, LOGIN, CANCELED_LOGIN, QUOTA, CONSOLE_QUOTA, ENVIRONMENT];

const baselines = new Map<string, Promise<ParityRun>>();
const baseline = (source: ParityScenario) => baselines.get(source.name) ?? baselines.set(source.name, runParity(source)).get(source.name)!;

test('two runs of each source publish the same once the exclusions apply, with no diagnostic', { concurrency: 4 }, async (t: TestContext) => {
  await Promise.all(SOURCES.map((source) => t.test(source.name, async () => {
    const [first, second] = [await baseline(source), await runParity(source)];
    assertParity(first, second, `${source.name}, first against second`);
    assertParity(second, first, `${source.name}, second against first`);
    assert.deepEqual(first.diagnostics, []);
  })));
});

/** Every object of every answer carries a member OpenCode does not send yet; the edit reports it changed the answer. */
const UNKNOWN_MEMBERS: TransportEdit = { answer(answer) {
  const objects = objectsIn(answer.body);
  for (const object of objects) object[FUTURE_FIELD] = { future: [FUTURE_VALUE, 1] };
  return objects.length ? [FUTURE_FIELD] : [];
} };

test('unknown response members are reported without changing what is published or written', { concurrency: 4 }, async (t: TestContext) => {
  const completed = new Map<string, number>();
  await Promise.all(SOURCES.map((source) => t.test(source.name, async () => {
    const run = await runParity(source, UNKNOWN_MEMBERS);
    assert.ok(run.touched > 0);
    const recorded = await baseline(source);
    assertParity(recorded, run, source.name);
    const fields = diagnosticPaths(recorded, run, 'opencode_field_unrecognized');
    assert.ok(fields.some((path) => path.endsWith(':<root>')), 'the response envelope is observed');
    assert.ok(fields.some((path) => !path.endsWith(':<root>')), 'nested response objects are observed');
    assert.deepEqual(diagnosticPaths(recorded, run, 'opencode_value_unrecognized'), []);
    countCase(completed, source.name);
  })));
  assert.deepEqual(Object.fromEntries(completed), Object.fromEntries(SOURCES.map(({ name }) => [name, 1])));
});

/** The login exchanges recorded from OpenCode 2.2.5 itself, besides what each source receives. */
const RECORDED = 'authentication.json';

/**
 * Reviewed counts of completed classification replays; each opening reads `/api/provider` and the saved accounts
 * (`/api/credential`), so a source with an account also replays the account's `value.type`, which no recording-only case
 * covers any more.
 */
const CLASSIFICATION_CASES: Readonly<Record<string, number>> = {
  'turns of compaction': 16,
  'turns of execution-failures': 19,
  'turns of image-and-skill': 17,
  'turns of model-variant': 18,
  'turns of native-turn': 17,
  'turns of nested-subagents-interrupt': 17,
  'turns of plan-agent': 17,
  'turns of todos-mcp-question-subagent': 17,
  accounts: 17,
  'accounts that must sign in again': 18,
  login: 22,
  'canceled login': 22,
  'OpenCode Go usage': 3,
  'OpenCode Console usage limits': 7,
  'environment of every documented MCP status': 14,
};

function countCase(counts: Map<string, number>, source: string): void {
  counts.set(source, (counts.get(source) ?? 0) + 1);
}

let discovery: Promise<Readonly<{ answers: ReadonlyMap<string, readonly ObservedAnswer[]>; positions: ReturnType<typeof answerPositions> }>> | undefined;
/** Every answer each source received, the recorded login exchanges, and the positions found in them. */
/**
 * The provider reads OpenCode's active-session list only when OpenCode's own evidence is late, so whether it reads the
 * list, and which sessions the list still names, follows timing, and the sessions a run creates have ids of their own:
 * no case at one of its keys can be replayed, so its entries count for no source.
 */
const withoutActiveSessions = (answer: ObservedAnswer): ObservedAnswer => (answer.path === '/api/session/active' ? { ...answer, body: { data: {} } } : answer);

const discovered = () => discovery ??= (async () => {
  const answers = new Map<string, readonly ObservedAnswer[]>(await Promise.all(SOURCES.map(async (source) =>
    [source.name, (await baseline(source)).answers.map(withoutActiveSessions)] as const)));
  answers.set(RECORDED, recordedAuthenticationAnswers());
  return { answers, positions: answerPositions(answers, doc) };
})();

test('every vocabulary the provider branches on has a case, in values it reads two ways or the reading it gives an unknown one', async (t: TestContext) => {
  const listed = new Set([...EVENT_READING, ...ANSWER_READING, ...SEPARATELY_READ].map(({ vocabulary }) => vocabulary));
  assert.deepEqual(VOCABULARIES.filter((vocabulary) => !listed.has(vocabulary)).map(({ position }) => position), []);
  const { answers, positions } = await discovered();
  const thin = ANSWER_READING.flatMap(({ vocabulary, at }) => {
    const held = positions.filter(({ key, holders }) => at.test(key) && SOURCES.some((source) => holders.has(source.name)));
    const readings = new Set(held.flatMap(({ key }) => {
      const [prefix, path] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
      return SOURCES.flatMap((source) => answers.get(source.name)!.filter((answer) => answerPrefix(doc, answer) === prefix)
        .flatMap((answer) => replaceAtPath(structuredClone(answer.body), path, (value) => value)));
    }).map((value) => reading(vocabulary, value)));
    if (held.length === 0) return [`${vocabulary.position}: no case`];
    return readings.size >= 2 || readings.has(reading(vocabulary, FUTURE_VALUE)) ? [] : [`${vocabulary.position}: ${[...readings].join(', ')}`];
  });
  assert.deepEqual(thin, []);
  const unmet = unmetSchemaPositions([...positions, ...eventPositions(doc)], doc);
  t.diagnostic(`${positions.length} answer positions: ${positions.filter((position) => position.sources.has('openapi')).length} from OpenAPI, `
    + `${positions.filter((position) => position.sources.has('tag')).length} tag-named; ${unmet.length} of ${openApiPositions(doc).length} inbound `
    + `OpenAPI positions occur in no recorded traffic; ${openApiParameterPositions(doc).length} parameter enums are the provider's own writes`);
});

test('an unknown value at each classification of every answer a source receives publishes everything the recorded answer does',
  { concurrency: 6 }, async (t: TestContext) => {
    const completed = new Map<string, number>();
    const { answers, positions } = await discovered();
    const route = (prefix: string) => prefix.split(' ').slice(0, 2).join(' ');
    const asked = (wanted: string) => SOURCES.some((source) => answers.get(source.name)!.some((answer) => route(answerPrefix(doc, answer)) === wanted));
    await Promise.all(positions.flatMap((position) => {
      const [prefix, path] = [position.key.slice(0, position.key.indexOf(':')), position.key.slice(position.key.indexOf(':') + 1)];
      const holders = SOURCES.filter((source) => position.holders.has(source.name));
      if (holders.length === 0) {
        return [t.test(`${position.key}, recorded only, is an answer the provider never asks for`, () => {
          assert.equal(asked(route(prefix)), false, `a source asks ${route(prefix)} but none receives ${path}: the position has no case`);
          countCase(completed, RECORDED);
        })];
      }
      return holders.map((source) => t.test(`${position.key} in ${source.name}`, async () => {
        const recorded = await baseline(source);
        const run = await runParity(source, { answer: (answer) => (answerPrefix(doc, answer) === prefix ? replaceAtPath(answer.body, path, future) : []) });
        assert.ok(run.touched > 0, `${position.key} reached the provider`);
        const label = `${position.key} in ${source.name}`;
        const diagnostics = diagnosticPaths(recorded, run, 'opencode_value_unrecognized');
        if (ANSWER_READING.some(({ at }) => at.test(position.key))) {
          const quotaStatus = source === QUOTA && path.endsWith('.status');
          assert.ok(diagnostics.some((where) => quotaStatus ? /^go\.usage:usage\.[^.]+\.status$/u.test(where) : where.endsWith(`:${path}`)), label);
        }
        if (isEcho(recorded, run)) assertEcho(recorded, run, label);
        else assertParity(recorded, run, label, { outcomes: source.outcomes });
        countCase(completed, source.name);
      }));
    }));
    assert.deepEqual(Object.fromEntries(completed), CLASSIFICATION_CASES);
  });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

// A model's inputs hold no tag or enum, but only `image` lets the provider send an image: one beside it still does, others alone never do.
for (const [label, input, outcome] of [['beside OpenCode\'s own', (values: unknown[]) => [...values, FUTURE_VALUE], 'completed'],
  ['in place of every one', (values: unknown[]) => values.map(() => FUTURE_VALUE), 'failed']] as const) {
  test(`model.capabilities.input[]: an input value the provider does not know ${label} decides an image turn conservatively`, async () => {
    const diagnostics: unknown[] = [];
    const transport = createTransport({ answer(answer) {
      const models = answer.path === '/api/model' ? records(record(answer.body)?.data) : answer.path === '/api/model/default' ? [record(record(answer.body)?.data)] : [];
      return models.flatMap((model) => {
        const capabilities = record(model?.capabilities);
        if (!capabilities || !Array.isArray(capabilities.input)) return [];
        const recorded = capabilities.input as unknown[];
        capabilities.input = input(recorded);
        return recorded;
      });
    } });
    const harness = await createOpenCodeHarness({ events: ['image-and-skill'] },
      { options: { fetch: transport.fetch, onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
    try {
      const path = join(harness.root, 'image.png');
      writeFileSync(path, PNG);
      const parts = [{ type: 'text' as const, text: 'What color?' }, { type: 'image' as const, source: { type: 'local_file' as const, path,
        mediaType: 'image/png' as const, byteSize: PNG.byteLength, widthPixels: 1, heightPixels: 1, sha256: createHash('sha256').update(PNG).digest('hex') } }];
      const events = await runOpenCodeTurn(await harness.createSession(), { ...openCodeTurn('What color?'), parts });
      const last = events.at(-1);
      assert.ok(last?.type === 'turn.completed');
      assert.deepEqual([last.payload.outcome, last.payload.error?.code], [outcome, outcome === 'failed' ? 'opencode_image_input_unadvertised' : undefined]);
      assert.equal(harness.requests().some((entry) => entry.path?.endsWith('/prompt')), outcome === 'completed');
      assert.deepEqual(diagnostics.map((entry) => record(entry)?.valuePath).sort(), [
        'model.default:data.capabilities.input[]', 'model.list:data[].capabilities.input[]',
      ]);
    } finally {
      await harness.dispose();
    }
  });
}

// Parity cannot see a reading that claims more: an account from a connection whose type says nothing about one.
test('a connection of a type the provider does not know is reported as unknown and is no evidence of an account', async () => {
  const run = await runParity(ACCOUNTS, { answer: (answer) => (answer.path === '/api/integration' ? replaceAtPath(answer.body, 'data[].connections[].type', future) : []) });
  const [state, , readiness] = run.published.values.map(record);
  const { checkedAt: _checkedAt, ...authentication } = state ?? {};
  // OpenCode still lists the model's provider as active, so it authenticates the instance; no account is claimed for it.
  assert.deepEqual(authentication, { status: 'authenticated', method: 'harness_login' });
  assert.deepEqual(record(record(record(readiness?.diagnostics)?.data)?.authentication)?.connections, [
    { integrationId: 'anthropic', type: 'unknown', method: 'key', label: 'Anthropic', needsAuth: true },
    { integrationId: 'openai', type: 'unknown', method: 'key', label: 'OpenAI', needsAuth: true },
    { integrationId: 'openrouter', type: 'unknown', variable: 'OPENROUTER_API_KEY', needsAuth: true },
  ]);
});

// A login only OpenCode can finish may end unfinished or as recorded, so parity cannot see a reading that completes it.
test('a connection of a type the provider does not know, added during a login, is no evidence of the new account', async () => {
  const run = await runParity(LOGIN, { answer: (answer) => (answer.method === 'GET' && /^\/api\/integration\/[^/]+$/u.test(answer.path)
    ? replaceAtPath(answer.body, 'data.connections[].type', future) : []) });
  assert.ok(run.touched > 0);
  const last = record(record(run.published.values.at(-1))?.progress);
  assert.deepEqual([last?.status, record(last?.error)?.code], ['failed', 'opencode_login_unconfirmed']);
  assert.deepEqual(run.writes, (await baseline(LOGIN)).writes);
});

// Parity compares runs of the same provider, so a known value it misreads is invisible there: OpenCode 2.2.5's external and
// command methods carry ids like its OAuth ones, and neither is a login here.
test("OpenCode's external and command methods are not offered as logins, and a method of a type the provider does not know is", async () => {
  const added = [{ id: 'parity-external', type: 'external', label: 'Parity external' },
    { id: 'parity-command', type: 'command', label: 'Parity command', command: ['parity-login'] }, { id: 'parity-future', type: FUTURE_VALUE, label: 'Parity future' }];
  const run = await runParity(ACCOUNTS, { answer(answer) {
    const openai = answer.path === '/api/integration' ? records(record(answer.body)?.data).find((entry) => entry.id === 'openai') : undefined;
    if (!openai || !Array.isArray(openai.methods)) return [];
    openai.methods.push(...structuredClone(added));
    return added.map(({ type }) => type);
  } });
  const methods = records(run.published.values[1]).map((method) => String(method.methodId));
  assert.deepEqual(methods.filter((methodId) => methodId.includes('parity')), ['openai:parity-future']);
});

test('an error answer with unknown members, an unknown _tag or no JSON at all publishes and writes what the declared one does',
  { concurrency: 6 }, async (t: TestContext) => {
    const cases = await errorCases(doc, SOURCES, baseline);
    assert.ok(cases.some((entry) => entry.observed), 'a source receives an error answer from OpenCode itself');
    const completed = new Map<string, number>();
    await Promise.all(cases.map((entry) => t.test(entry.label, async () => {
      const answering = (text: string, contentType: string): TransportEdit => ({ respond: (answer) => (entry.matches(answer) ? { status: entry.status, text, contentType } : undefined) });
      const reference = entry.observed ? await baseline(entry.source) : await runParity(entry.source, answering(JSON.stringify(entry.body), 'application/json'));
      for (const [variant, text, contentType] of errorVariants(entry.body)) {
        const run = await runParity(entry.source, answering(text, contentType));
        assert.ok(run.touched > 0, `${entry.label} was answered`);
        assertParity(reference, run, `${entry.label}, ${variant}`, { outcomes: entry.source.outcomes });
        if (entry.status === 400 && entry.label.includes('/permission/')) {
          assert.deepEqual(diagnosticPaths(reference, run, 'opencode_field_unrecognized'),
            variant === 'unknown members' ? ['permission.reply:<root>'] : []);
          assert.deepEqual(diagnosticPaths(reference, run, 'opencode_value_unrecognized'),
            variant === 'an unknown _tag' ? ['permission.reply:_tag'] : []);
        }
        countCase(completed, entry.source.name);
      }
    })));
    assert.deepEqual(Object.fromEntries(completed), { 'turns of native-turn, not inspected': 12,
      'turns of todos-mcp-question-subagent, not inspected': 12, 'turns of nested-subagents-interrupt': 3, 'turns of plan-agent': 3,
      'canceled login': 3 });
  });

/** Forwards every reply to OpenCode, which applies it, and answers the provider's last one with `status` instead of OpenCode's 204. */
const replyStatus = (status: number): TransportEdit => ({ respond: (answer) =>
  (answer.path.endsWith(REFUSED[0].suffix) ? { status, text: '', contentType: 'application/json' } : undefined) });

for (const [status, answer] of [[299, 'delivered'], [499, 'rejected'], [599, 'delivery_uncertain']] as const) {
  test(`a reply OpenCode answers with the unlisted status ${status} is ${answer}, and the turn's later content continues`, async () => {
    const source = turnSource('native-turn', false);
    const [recorded, run] = [await baseline(source), await runParity(source, replyStatus(status))];
    const outcomes = recorded.published.outcomes;
    assert.deepEqual([run.launches, run.streams, run.writes], [1, 1, recorded.writes]);
    assert.deepEqual(diagnosticPaths(recorded, run, 'opencode_value_unrecognized'), ['permission.reply:httpStatus']);
    assertRequests(readPublished(recorded.published.values, []), readPublished(run.published.values, []), `status ${status}`);
    // Only a 2xx delivers; otherwise the request stays the application's until OpenCode's own reply event retires it.
    assert.deepEqual(run.published.outcomes, status === 299 ? outcomes : outcomes.with(outcomes.lastIndexOf('answer delivered'), `answer ${answer}`));
    const withdrawn = (values: readonly unknown[]) => values.filter((value) => record(record(value)?.event)?.type === 'request.unavailable').length;
    assert.equal(withdrawn(run.published.values), status === 299 ? 0 : 1);
  });
}
