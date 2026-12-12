import assert from 'node:assert/strict';
import test from 'node:test';

import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';

import type { CodexAppServerInboundMessage, CodexJsonObject } from '../src/node/protocol.js';
import type { CodexRecordedTurn } from '../src/testing/index.js';
import { answerAsShown } from './support/credentialDifferentialTurns.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { record, wireIds } from './support/recordedIdentifierSchema.js';
import { PLANTING_TURNS, playTurn } from './support/plantedTurns.js';
import { resolved, turnCompleted } from './support/subagentTurn.js';

type Scalar = string | number;
type Path = readonly (string | number)[];

function messages(turn: CodexRecordedTurn): readonly CodexAppServerInboundMessage[] {
  return [...turn.beforeApproval, ...turn.approval ? [turn.approval] : [], ...turn.afterApproval];
}

test('model-authored question keys are guarded on every public path and returned verbatim to Codex', async () => {
  const credential = 'synthetic-question-credential';
  const questionId = `topic-${credential}-input`;
  const partialId = `followup-${credential.slice(0, -1)}`;
  const shown = ['topic-[REDACTED]-input', 'followup-[REDACTED]'];
  const turn: CodexRecordedTurn = {
    ...scriptedTurn([], false),
    approval: { id: 'model-question', method: 'item/tool/requestUserInput', params: {
      ...AT, itemId: 'question-tool', isBlocking: true,
      questions: [
        { id: questionId, question: 'Which topic?', header: 'Topic' },
        { id: partialId, question: 'Anything else?', header: 'Follow-up' },
      ],
    } },
    afterApproval: [resolved(AT.threadId, 'model-question'), turnCompleted(AT.threadId, AT.turnId)],
  };
  const result = await withPlantingInstance({ extraSecretValues: [credential], turnsByPrompt: { question: turn }, policy: true },
    async (codex) => {
      const played = await playTurn(codex, 'question', answerAsShown(credential));
      return { ...played, callbacks: codex.callbacks, replies: codex.processes.flatMap(({ sentMessages }) =>
        sentMessages.filter((message) => 'id' in message && message.id === 'model-question')) };
    });
  assert.equal(result.failure, undefined);
  assert.equal(result.events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(result.replies, [{ id: 'model-question', result: { answers: {
    [questionId]: { answers: ['user_note: A planted answer.'] },
    [partialId]: { answers: ['user_note: A planted answer.'] },
  } } }]);
  const evidence = result.published.map(record)
    .flatMap((output) => {
      const questions = valueAt(output, ['evidence', 'data', 'questions']);
      return Array.isArray(questions) ? questions.map((question) => record(question).id) : [];
    });
  assert.deepEqual(evidence, [...shown, ...shown]);
  assert.ok(!JSON.stringify([result.published, result.callbacks]).includes(credential));
  const opened = result.published.map(record).find(({ event }) => record(event).type === 'request.opened');
  const field = result.requests[0];
  assert.ok(field?.requestKind === 'elicitation');
  const ids = field.fields.map(({ fieldId }) => fieldId);
  for (const id of ids) assert.match(id, /^codex-request-field-[0-9a-f]{24}$/u);
  assert.deepEqual(valueAt(opened, ['requestContext', 'data', 'fieldResponseIds']), ids.map((id, index) => [id, shown[index]]));
  assert.deepEqual(valueAt(opened, ['requestContext', 'data', 'questionFields']), ids.map((id, index) => [shown[index], id]));
});

for (const mode of ['omit', 'throw'] as const) {
  test(`preserves MCP schema vocabulary under a policy that will ${mode} display text`, async () => {
    const seen: string[] = [];
    const choice = 'project-target-v1';
    const fallback = 'fallback-target-v1';
    const schema = {
      type: 'object', required: ['target', fallback], properties: {
        target: { type: 'string', title: 'Choose target.', description: 'Where to send it',
          oneOf: [{ const: choice, title: 'The project target.' }] },
        [fallback]: { type: 'string', enum: [choice], default: choice },
        date: { type: 'string', format: 'date' },
        suggested: { type: 'string', default: 'Native example target-v1' },
      },
    };
    const turn: CodexRecordedTurn = {
      ...scriptedTurn([], false),
      approval: { method: 'mcpServer/elicitation/request', id: 'target-request', params: {
        ...AT, serverName: 'test', mode: 'form', message: 'Pick a target', requestedSchema: schema,
      } },
      afterApproval: [resolved(AT.threadId, 'target-request'), turnCompleted(AT.threadId, AT.turnId)],
    };
    const result = await withPlantingInstance({
      extraSecretValues: ['target-v1'], turnsByPrompt: { schema: turn }, policy: (value) => {
        seen.push(value);
        if (mode === 'throw') throw new Error('Unavailable');
        return undefined;
      },
    }, async (codex) => {
      const played = await playTurn(codex, 'schema', (request) => {
        assert.ok(request.requestKind === 'elicitation');
        const resolution = answerAsShown(choice)(request);
        assert.ok(resolution.requestKind === 'elicitation' && resolution.disposition === 'answered');
        return { ...resolution, answers: resolution.answers.filter((answer) => answer.kind === 'single_select') };
      });
      const replies = codex.processes.flatMap(({ sentMessages }) =>
        sentMessages.filter((message) => 'id' in message && message.id === 'target-request'));
      return { ...played, replies };
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(result.replies, [{ id: 'target-request', result: { action: 'accept', content: { target: choice, [fallback]: choice } } }]);
    const opened = result.published.map(record).find(({ event }) => record(event).type === 'request.opened');
    const evidence = opened?.evidence;
    assert.deepEqual(valueAt(evidence, ['data', 'requestedSchema']), {
      ...schema, properties: {
        ...schema.properties, target: { ...schema.properties.target, title: '[REDACTED]', description: '[REDACTED]',
          oneOf: [{ const: choice, title: '[REDACTED]' }] },
        suggested: { ...schema.properties.suggested, default: 'Native example [REDACTED]' },
      },
    });
    assert.deepEqual(seen.filter((value) => ['object', 'string', 'date', 'target', fallback, choice, 'project-[REDACTED]', 'fallback-[REDACTED]'].includes(value)), []);
    for (const label of ['Choose target.', 'Where to send it', 'The project target.']) assert.ok(seen.includes(label));
    assert.ok(!seen.some((value) => value.startsWith('Native example')));
  });

}

const SCHEMA_SECRET = 'test-value-0000-schema-secret';
const schemaText = (value: string) => ({
  $id: `https://example.test/schemas?token=${value}`,
  $schema: `https://example.test/drafts/${value}`,
  $ref: `https://example.test/field?token=${value}`,
  pattern: `^${value}$`,
  examples: [`Example using ${value} for the docs bucket`],
  contentMediaType: `application/x-${value}`,
  contentEncoding: `x-${value}`,
  'x-note': { nested: [`Use ${value} for the docs bucket`] },
});
const schemaDefault = (value: string) => `Use ${value} for the docs bucket`;
const schemaChoice = `option-${SCHEMA_SECRET}`;

for (const mode of ['openai/form', 'openaiForm', 'form'] as const) {
  test(`MCP ${mode} evidence guards free-text defaults and keywords, preserving only actual choices`, async () => {
    const schema = (text: string): CodexJsonObject => {
      const note: CodexJsonObject = mode === 'form'
        ? { type: 'string', title: 'Note', enum: ['blue', 'green'], default: schemaDefault(text) }
        : { title: 'Note', [mode === 'openai/form' ? 'anyOf' : 'oneOf']: [{ type: 'string' }, { type: 'null' }],
          default: schemaDefault(text), ...schemaText(text) };
      return {
        type: 'object',
        ...(mode === 'form' ? {} : schemaText(text)),
        properties: {
          note,
          ...(mode === 'form' ? {} : {
            freeList: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'null' }] }, default: [schemaDefault(text)] },
          }),
          match: { type: 'string', oneOf: [{ const: schemaChoice, title: 'Option' }], default: schemaChoice },
          listMatch: { type: 'array', items: { type: 'string', enum: [schemaChoice] }, default: [schemaChoice] },
          listMismatch: { type: 'array', items: { type: 'string', enum: ['blue'] }, default: ['blue', schemaDefault(text)] },
        },
      };
    };
    const turn: CodexRecordedTurn = {
      ...scriptedTurn([], false),
      approval: { method: 'mcpServer/elicitation/request', id: 'schema-defaults', params: {
        ...AT, serverName: 'test', mode, message: 'Set the note', requestedSchema: schema(SCHEMA_SECRET),
      } },
      afterApproval: [resolved(AT.threadId, 'schema-defaults'), turnCompleted(AT.threadId, AT.turnId)],
    };
    const result = await withPlantingInstance({ extraSecretValues: [SCHEMA_SECRET], turnsByPrompt: { schema: turn } }, async (codex) => {
      const played = await playTurn(codex, 'schema', (request) => {
        assert.ok(request.requestKind === 'elicitation');
        if (mode !== 'form') assert.equal(request.fields.find(({ label }) => label === 'Note')?.kind, 'text');
        return { requestKind: 'elicitation', requestId: request.requestId, disposition: 'answered', answers: [] };
      });
      const replies = codex.processes.flatMap(({ sentMessages }) =>
        sentMessages.filter((message) => 'id' in message && message.id === 'schema-defaults'));
      return { ...played, replies };
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(result.replies, [{ id: 'schema-defaults', result: { action: 'accept', content: {} } }]);
    const evidence = result.published.map(record)
      .filter(({ event }) => ['request.opened', 'turn.state_changed'].includes(String(record(event).type)))
      .flatMap(({ evidence }) => {
        const schema = valueAt(evidence, ['data', 'requestedSchema']);
        return schema === undefined ? [] : [schema];
      });
    assert.deepEqual(evidence, [schema('[REDACTED]'), schema('[REDACTED]')]);
  });
}

for (const mode of ['none', 'omit', 'throw'] as const) {
  test(`omits unknown native fields at every depth with the ${mode} display policy`, async () => {
    const digest = '4bc9e0a1'.repeat(8);
    const runId = 'hook-native-4bc9e0a1';
    const childId = 'thread-child-4bc9e0a1';
    const noise = 'Unpublished native addition';
    const fragment = { hookRunId: runId, text: 'Hook wording', futureSha256Hex: digest, futureRunId: noise };
    const hook = (id: string) => ({
      ...piece('item/completed', { futureParams: noise, item: { type: 'hookPrompt', id, futureItem: noise, fragments: [fragment] } }),
      futureEnvelope: noise,
    });
    const collaboration = piece('item/completed', { item: {
      type: 'collabAgentToolCall', id: 'spawn-newer-peer', tool: 'spawnAgent', status: 'completed', senderThreadId: AT.threadId,
      receiverThreadIds: [childId], agentsStates: { [childId]: { status: 'running', futureDigest: digest } }, prompt: 'Run tests.',
    } });
    const requestedSchema = { type: 'object', required: ['target'], futureSchema: noise, properties: {
      target: { type: 'string', oneOf: [{ const: 'native-target', title: 'Target', futureChoice: noise }] },
    } };
    const turn: CodexRecordedTurn = {
      ...scriptedTurn([hook('hook-1'), hook('hook-2'), collaboration], false),
      approval: { method: 'mcpServer/elicitation/request', id: 'newer-form', params: {
        ...AT, serverName: 'tickets', mode: 'form', message: 'Pick a target.', requestedSchema,
      } },
      afterApproval: [resolved(AT.threadId, 'newer-form'), turnCompleted(AT.threadId, AT.turnId)],
    };
    const seen: string[] = [];
    const result = await withPlantingInstance({
      extraSecretValues: ['4bc9e0a1'], turnsByPrompt: { future: turn },
      answers: { initialize: (request) => ({ id: request.id, result: { userAgent: 'codex_cli_rs/0.999.0' } }) },
      policy: mode === 'none' ? undefined : (value) => {
        seen.push(value);
        if (mode === 'throw') throw new Error('Unavailable');
        return undefined;
      },
    }, async (codex) => {
      const played = await playTurn(codex, 'future', answerAsShown('native-target'));
      return { ...played, diagnostics: codex.callbacks.map(record), replies: codex.processes.flatMap(({ sentMessages }) =>
        sentMessages.filter((message) => 'id' in message && message.id === 'newer-form')) };
    });
    assert.equal(result.failure, undefined);
    assert.equal(result.events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(result.replies, [{ id: 'newer-form', result: { action: 'accept', content: { target: 'native-target' } } }]);
    const evidence = result.published.map((output) => record(record(output).evidence));
    const hooks = evidence.filter((entry) => valueAt(entry, ['data', 'item', 'type']) === 'hookPrompt');
    assert.ok(hooks.length >= 2);
    for (const entry of hooks) assert.deepEqual(valueAt(entry, ['data', 'item', 'fragments', 0]),
      { hookRunId: runId, text: mode === 'none' ? 'Hook wording' : '[REDACTED]' });
    const spawn = evidence.find((entry) => valueAt(entry, ['data', 'item', 'id']) === 'spawn-newer-peer');
    assert.deepEqual(valueAt(spawn, ['data', 'item', 'agentsStates']), [{ threadId: childId, state: { status: 'running' } }]);
    assert.ok(!JSON.stringify(evidence).includes('future'));
    const ignored = result.diagnostics.filter(({ reasonCode }) => reasonCode === 'codex_app_server_field_ignored');
    assert.deepEqual(ignored.map(({ fieldPath }) => fieldPath), [
      ['futureEnvelope'],
      ['item/completed', 'params', 'futureParams'],
      ['item/completed', 'params', 'item', 'futureItem'],
      ['item/completed', 'params', 'item', 'fragments', '*', 'futureSha256Hex'],
      ['item/completed', 'params', 'item', 'fragments', '*', 'futureRunId'],
      ['item/completed', 'params', 'item', 'agentsStates', 'thread-child-[REDACTED]', 'futureDigest'],
      ['mcpServer/elicitation/request', 'params', 'requestedSchema', 'futureSchema'],
      ['mcpServer/elicitation/request', 'params', 'requestedSchema', 'properties', 'target', 'oneOf', '*', 'futureChoice'],
    ]);
    assert.ok(!JSON.stringify(ignored).includes(noise));
    assert.ok(!seen.some((value) => value.includes(noise) || value.includes(digest) || value.includes('[REDACTED]'.repeat(8))));
  });
}

test('every bounded copy of a large MCP choice collection marks its cut', async () => {
  const choices = Array.from({ length: 101 }, (_, index) => ({ const: `option-${index}`, title: `Choice ${index}` }));
  const turn: CodexRecordedTurn = {
    ...scriptedTurn([], false),
    approval: { method: 'mcpServer/elicitation/request', id: 'large-schema', params: {
      ...AT, serverName: 'tickets', mode: 'form', message: 'Pick an option.',
      requestedSchema: { type: 'object', properties: { target: { type: 'string', oneOf: choices } } },
    } },
    afterApproval: [resolved(AT.threadId, 'large-schema'), turnCompleted(AT.threadId, AT.turnId)],
  };
  const result = await withPlantingInstance({ turnsByPrompt: { form: turn } }, (codex) => playTurn(codex, 'form', answerAsShown('option-0')));
  assert.equal(result.failure, undefined);
  assert.equal(result.events.at(-1)?.type, 'turn.completed');
  const copies = result.published.map((output) => record(record(output).evidence)).flatMap((evidence) => {
    const options = valueAt(evidence, ['data', 'requestedSchema', 'properties', 'target', 'oneOf']);
    return Array.isArray(options) ? [[options.length, evidence.truncated, evidence.truncationReason]] : [];
  });
  assert.deepEqual(copies, Array.from({ length: 3 }, () => [100, true, 'structural_limit_exceeded']));
});

test('an unfamiliar advertised approval decision is sent verbatim and its unknown fields stay out of evidence', async () => {
  const decision = { futureDecision: { reply: 'native-value' } };
  const turn: CodexRecordedTurn = {
    ...scriptedTurn([], false),
    approval: { method: 'item/commandExecution/requestApproval', id: 'future-approval', params: {
      ...AT, itemId: 'command', command: 'true', availableDecisions: ['cancel', decision],
    } },
    afterApproval: [resolved(AT.threadId, 'future-approval'), turnCompleted(AT.threadId, AT.turnId)],
  };
  const result = await withPlantingInstance({ turnsByPrompt: { approval: turn } }, async (codex) => {
    const played = await playTurn(codex, 'approval', (request) => {
      assert.ok(request.requestKind === 'approval');
      const option = request.options.find(({ optionId }) => optionId === 'futureDecision');
      assert.ok(option);
      return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: option.optionId };
    });
    return { ...played, replies: codex.processes.flatMap(({ sentMessages }) =>
      sentMessages.filter((message) => 'id' in message && message.id === 'future-approval')) };
  });
  assert.equal(result.failure, undefined);
  assert.equal(result.events.at(-1)?.type, 'turn.completed');
  assert.deepEqual(result.replies, [{ id: 'future-approval', result: { decision } }]);
  const opened = result.published.map(record).find(({ event }) => record(event).type === 'request.opened');
  assert.deepEqual(valueAt(opened, ['evidence', 'data', 'availableDecisions']), ['cancel', {}]);
});

function plant(turn: CodexRecordedTurn, ids: ReadonlyMap<Scalar, Scalar>): CodexRecordedTurn {
  const rename = (value: unknown): unknown => {
    if (typeof value === 'string' || typeof value === 'number') return ids.get(value) ?? value;
    if (Array.isArray(value)) return value.map(rename);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [ids.get(key) ?? key, rename(entry)]));
  };
  return rename(turn) as CodexRecordedTurn;
}

function* carried(value: unknown, ids: ReadonlySet<Scalar>, path: Path = []): Generator<Readonly<{ id: Scalar; path: Path }>> {
  if ((typeof value === 'string' || typeof value === 'number') && ids.has(value)) {
    yield { id: value, path };
  } else if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) yield* carried(entry, ids, [...path, index]);
  } else if (value && typeof value === 'object') {
    for (const [field, entry] of Object.entries(value)) yield* carried(entry, ids, [...path, field]);
  }
}

function valueAt(value: unknown, path: Path): unknown {
  return path.reduce<unknown>((owner, field) => Array.isArray(owner) && typeof field === 'number'
    ? owner[field] : record(owner)[field], value);
}

const ROOT = 'thread-scripted-1';
const COUNTS: Readonly<Record<string, readonly number[]>> = {
  'native-subagent-turn': [19, 19, 192],
  'file-change-turn': [8, 8, 500],
  'runtime-events approval': [12, 11, 124],
  'runtime-events question': [4, 4, 27],
};

for (const [name, turn] of Object.entries(PLANTING_TURNS)) {
  test(`keeps every carried schema identifier byte-for-byte in ${name}`, async (t) => {
    const recorded = wireIds(messages(turn));
    const replacements = new Map<Scalar, Scalar>();
    const secrets = ['scripted-1'];
    for (const id of recorded) {
      if (typeof id === 'number' || id === turn.threadId) continue; // The fake process binds the recording to its own native thread.
      const marker = id === 'hook-run-1' ? '7694f07d' : `synth-id-${secrets.length}-x7q9`;
      replacements.set(id, id === 'hook-run-1' ? `hook-run-${marker}` : `left-${marker}-${id}-right`);
      secrets.push(marker);
    }
    const amended = plant(turn, replacements);
    // The opaque id has the same name as a schema identifier, but it is tool argument text.
    const planted = name === 'native-subagent-turn' ? {
      ...amended,
      beforeApproval: amended.beforeApproval.map((frame) => {
        if (!('method' in frame) || frame.method !== 'item/started' || record(frame.params?.item).type !== 'mcpToolCall') return frame;
        const item = record(frame.params?.item);
        return { ...frame, params: { ...frame.params, item: { ...item, arguments: { id: 'opaque 7694f07d' } } } };
      }),
    } as CodexRecordedTurn : amended;
    for (const mode of ['without a policy', 'with an omitting policy', 'with a throwing policy'] as const) {
      await t.test(mode, async () => {
        const seen: { value: string; kind: string }[] = [];
        const policy: ProviderDisplayPolicy | undefined = mode === 'without a policy' ? undefined : (value, { kind }) => {
          seen.push({ value, kind });
          if (mode === 'with a throwing policy') throw new Error('Display unavailable.');
          return undefined;
        };
        const ordinary = await withPlantingInstance({ extraSecretValues: [], policy, turnsByPrompt: { ids: turn } }, (codex) => playTurn(codex, 'ids'));
        const protectedRun = await withPlantingInstance({ extraSecretValues: secrets, policy, turnsByPrompt: { ids: planted } }, (codex) => playTurn(codex, 'ids'));
        assert.equal(ordinary.failure, undefined);
        assert.equal(protectedRun.failure, undefined);
        assert.equal(protectedRun.events.at(-1)?.type, 'turn.completed');
        assert.deepEqual(protectedRun.events.map(({ type }) => type), ordinary.events.map(({ type }) => type));

        if (name === 'native-subagent-turn') {
          const evidence = protectedRun.published.map((output) => record(record(output).evidence));
          const run = valueAt(evidence.find(({ source }) => source === 'hook/started'), ['data', 'run', 'id']);
          const fragment = evidence.find((entry) => valueAt(entry, ['data', 'item', 'type']) === 'hookPrompt');
          assert.equal(run, 'hook-run-7694f07d');
          assert.equal(valueAt(fragment, ['data', 'item', 'fragments', 0, 'hookRunId']), run);
          assert.ok(evidence.some((entry) => valueAt(entry, ['data', 'item', 'arguments', 'id']) === 'opaque [REDACTED]'));
          if (mode !== 'without a policy') {
            const child = protectedRun.events.find((event) => event.type === 'collaboration.updated');
            assert.equal(child?.payload.node.title, '[REDACTED]');
          }
        }

        const originalIds = new Set([...recorded].filter((id) => id !== turn.threadId && id !== turn.turnId));
        const originalTurn = `${turn.turnId}-1`;
        originalIds.add(ROOT);
        originalIds.add(originalTurn);
        const positions = [...carried(ordinary.published, originalIds)];
        assert.deepEqual([recorded.size, new Set(positions.map(({ id }) => id)).size, positions.length], COUNTS[name]);
        for (const { id, path } of positions) {
          const expected = id === originalTurn ? `${amended.turnId}-1` : replacements.get(id) ?? id;
          assert.equal(valueAt(protectedRun.published, path), expected, JSON.stringify([path, record(record(ordinary.published[path[0] as number]).evidence).source]));
        }
        const forbidden = new Set([...originalIds, ...replacements.values(), `${amended.turnId}-1`, 'userPromptSubmit', 'gpt-5.6-sol',
          ...[...replacements.values()].map((id) => secrets.reduce((text, secret) => text.split(secret).join('[REDACTED]'), String(id)))]);
        assert.deepEqual(seen.filter(({ value, kind }) => kind !== 'display' || forbidden.has(value)), []);
        assert.equal(protectedRun.requests.length, 1);
        const optionIds = (requests: typeof protectedRun.requests) => requests.flatMap((request) =>
          request.requestKind === 'approval' ? request.options.map(({ optionId }) => optionId) : []);
        assert.deepEqual(optionIds(protectedRun.requests), optionIds(ordinary.requests));
        assert.equal(protectedRun.events.find((event) => event.type === 'request.opened')?.providerRefs?.requestId, String(amended.approval?.id));
      });
    }
  });
}
