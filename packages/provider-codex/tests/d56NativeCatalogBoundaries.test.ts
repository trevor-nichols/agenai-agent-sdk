import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_APPROVAL_LABEL_MAX_LENGTH, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH, type AgentConfigurationCatalog } from '@agen-ai/agent-protocol';

import { codexSessionInput } from './support/codexHarness.js';
import { laterNamed } from './support/credentialLateNamed.js';
import { d56Fit } from './support/d56Reference.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { turnCompleted } from './support/subagentTurn.js';
import { playTurn } from './support/plantedTurns.js';

const KEY = 'abcdefghijklmnopqrstuvwxyz012345';
const ENDED = KEY.slice(0, -1);

test('MCP form titles, choice labels and descriptions use their own settled display bounds', async () => {
  const native = (character: string, limit: number) => character.repeat(limit - ENDED.length) + ENDED + '!';
  const title = native('t', 200);
  const label = native('l', 200);
  const description = native('d', AGENT_PROTOCOL_SUMMARY_MAX_LENGTH);
  const form = { ...scriptedTurn([], false), approval: {
    id: 'bounded-form', method: 'mcpServer/elicitation/request', params: {
      ...AT, serverName: 'docs', mode: 'form', message: 'Choose a delivery method.', requestedSchema: {
        type: 'object', properties: { delivery: { type: 'string', title, description, oneOf: [{ const: 'a', title: label }] } },
      },
    },
  }, afterApproval: [turnCompleted(AT.threadId, AT.turnId)] };
  const values = [KEY, KEY.slice(0, 4)];
  for (const enabled of [false, true]) {
    await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, policy: true,
      turnsByPrompt: { form } }, async (codex) => {
      const run = await playTurn(codex, 'form');
      assert.equal(run.failure, undefined);
      const request = run.requests[0];
      assert.ok(request?.requestKind === 'elicitation');
      const field = request.fields[0];
      assert.ok(field?.kind === 'single_select');
      for (const [shown, raw, limit] of [[field.label, title, 200], [field.description, description, AGENT_PROTOCOL_SUMMARY_MAX_LENGTH], [field.options[0]?.label, label, 200]] as const) {
        const expected = d56Fit(raw, limit, false, enabled ? values : []);
        assert.ok(shown === expected, `unexpected form wording tail ${JSON.stringify(shown?.slice(-42))}`);
      }
    });
  }
});

function modelLabels(catalog: AgentConfigurationCatalog) {
  const model = catalog.fields.find((field) => field.key === 'model');
  assert.ok(model?.fieldKind === 'single_select');
  return model.options.map(({ optionId, label }) => [optionId, label]);
}

test('the cached model name is settled before fitting the listed and default labels', async (t) => {
  for (const limit of [150, 200]) for (const values of [[], [KEY], [KEY, KEY.slice(0, 4)]]) {
    await t.test(`cut at ${limit} with ${values.length} protected values`, async () => {
      const displayName = `${'x'.repeat(limit - ENDED.length)}${ENDED}!`;
      await withPlantingInstance({ withoutCredentials: values.length === 0, extraSecretValues: values, harnessLogin: true, policy: true,
        answers: { 'model/list': ({ id }) => ({ id, result: { data: [{ model: 'model', displayName, isDefault: true }], nextCursor: null } }) },
      }, async ({ instance }) => {
        assert.deepEqual(modelLabels(await instance.configuration!.listConfiguration()), [
          ['codex-default', `Codex default (${d56Fit(displayName, 150, true, values)})`],
          ['model', d56Fit(displayName, 200, true, values)],
        ]);
      });
    });
  }
});

test('cached model wording retains the actual native ending when an existing session learns a credential', async () => {
  const model = { model: 'model', displayName: `Native model ${ENDED}`, isDefault: true };
  const ordinary = { model: 'ordinary', displayName: `${'x'.repeat(150 - ENDED.length)}${ENDED}!` };
  const planted = laterNamed({ policy: true, harnessLogin: true, answers: {
    'model/list': ({ id }) => ({ id, result: { data: [model, ordinary], nextCursor: null } }),
  } }, KEY);
  await withPlantingInstance(planted.input, async (codex) => {
    const instance = codex.instance;
    const before = modelLabels(await instance.configuration!.listConfiguration());
    assert.deepEqual(before, [
      ['codex-default', `Codex default (${model.displayName})`], ['model', model.displayName], ['ordinary', ordinary.displayName],
    ]);
    const session = await instance.adapter.createSession(codexSessionInput(codex));
    try {
      const observedName = () => codex.callbacks.filter((entry) => entry === model.displayName || entry === 'Native model [REDACTED]');
      const observedBeforeLearning = observedName();
      assert.ok(observedBeforeLearning.length > 0);
      await planted.learn(codex);
      const expected = [
        ['codex-default', 'Codex default (Native model [REDACTED])'], ['model', 'Native model [REDACTED]'],
        ['ordinary', ordinary.displayName],
      ];
      assert.equal(session.configuration.kind, 'selectable');
      assert.deepEqual(modelLabels(await session.configuration.listConfiguration()), expected);
      assert.deepEqual(modelLabels(await instance.configuration!.listConfiguration()), expected);
      assert.deepEqual(observedName(), observedBeforeLearning);
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});

test('independent field descriptions with colliding display text retain the same fitting prefix', async () => {
  const probe = async (first: string, second: string) => {
    const properties = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`field_${index}`, {
      type: 'string', description: index === 0 ? first : index === 1 ? second : 'x'.repeat(2000),
    }]));
    const form = { ...scriptedTurn([], false), approval: {
      id: 'dense-boundary', method: 'mcpServer/elicitation/request', params: {
        ...AT, serverName: 'docs', mode: 'form', message: 'Fill in the form.',
        requestedSchema: { type: 'object', properties },
      },
    }, afterApproval: [turnCompleted(AT.threadId, AT.turnId)] };
    return withPlantingInstance({ extraSecretValues: [KEY, KEY.slice(0, 4)], harnessLogin: true,
      turnsByPrompt: { form } }, async (codex) => {
        const run = await playTurn(codex, 'form');
        assert.equal(run.failure, undefined);
        const request = run.requests[0];
        assert.ok(request?.requestKind === 'elicitation');
        return request.fields.map((field) => field.description ?? '');
    });
  };
  const filler = 'x'.repeat(2000);
  const baseline = await probe(filler, filler);
  const limit = baseline[0]!.length;
  assert.ok(limit < 2000 && limit > 1000, String(limit));
  const suffix = ENDED.slice(4);
  const padding = 'x'.repeat(limit - suffix.length - '[REDACTED]'.length);
  const after = '!' + 'z'.repeat(2000 - limit - 1);
  const collisions = await probe(padding + ENDED + after, padding + '[REDACTED]' + suffix + after);
  const expected = d56Fit(padding + ENDED + after, limit, false, [KEY, KEY.slice(0, 4)]);
  assert.ok(collisions[0] === expected, `unexpected protected tail ${JSON.stringify(collisions[0]?.slice(-42))}`);
  assert.ok(collisions[1] === padding + '[REDACTED]' + suffix, 'the literal twin keeps its own text');
});

test('a divergent final must restate the pending run at its original position', async () => {
  const id = 'positional-plan';
  const prefix = KEY.slice(0, 8);
  const suffix = KEY.slice(8);
  const start = piece('item/started', { item: { id, type: 'plan', text: '' } });
  const delta = (text: string) => piece('item/plan/delta', { itemId: id, delta: text });
  const complete = (text: string) => piece('item/completed', { item: { id, type: 'plan', text } });
  const warning = piece('error', { willRetry: true, error: { message: 'Reconnecting...' } });
  const shifted = `${'x'.repeat(`Use ${prefix}`.length)}${suffix} elsewhere`;
  const reasoningRestatement = scriptedTurn([
    piece('item/started', { item: { id, type: 'reasoning', summary: [], content: [] } }),
    piece('item/reasoning/summaryTextDelta', { itemId: id, summaryIndex: 0, delta: `Use ${prefix.slice(0, 4)}` }),
    piece('item/reasoning/summaryTextDelta', { itemId: id, summaryIndex: 1, delta: prefix.slice(4) }),
    piece('item/completed', { item: { id, type: 'reasoning', summary: [`Use ${KEY}`, ' now'], content: [] } }),
  ]);
  const turnsByPrompt = {
    displaced: scriptedTurn([start, delta(`Use ${prefix}`), complete(`${suffix} elsewhere`)]),
    shifted: scriptedTurn([start, delta(`Use ${prefix}`), complete(shifted)]),
    unrelated: scriptedTurn([start, delta(`Use ${prefix}`), complete(`Other text ${KEY}`)]),
    restated: scriptedTurn([start, delta('First draft.'), warning, start, delta(`Use ${prefix}`), complete(`Use ${KEY} now`)]),
    publicRestatement: reasoningRestatement,
  };
  await withPlantingInstance({ extraSecretValues: [KEY], harnessLogin: true, turnsByPrompt }, async (codex) => {
    for (const [prompt, streamed, final] of [
      // A divergent final is a copy published apart from the stream: its start, the key's last 24 characters, is replaced (rule (4)).
      ['displaced', `Use ${prefix}`, '[REDACTED] elsewhere'],
      ['shifted', `Use ${prefix}`, shifted],
      ['unrelated', `Use ${prefix}`, 'Other text [REDACTED]'],
      ['restated', 'First draft.Use [REDACTED]', 'Use [REDACTED] now'],
      ['publicRestatement', 'Use [REDACTED]', ' now'],
    ] as const) {
      const run = await playTurn(codex, prompt);
      assert.equal(run.failure, undefined);
      assert.equal(run.events.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''), streamed, prompt);
      const item = run.events.find((event) => event.type === 'item.completed');
      assert.ok(item?.type === 'item.completed');
      assert.equal(item.payload.finalContent?.map((entry) => entry.text).join(''), final, prompt);
    }
  });
});

test('the final chunk-count marker follows a settled reasoning cut', async () => {
  const id = 'reasoning-count';
  const key = `${KEY}AB`;
  const near = key.slice(0, 30);
  const ending = `${'x'.repeat(4000 - near.length - 2)}…${near}Z`;
  const parts = Array.from({ length: 1025 }, (_, index) => index === 1023 ? ending : 'Retained text.');
  const turn = scriptedTurn([
    piece('item/started', { item: { id, type: 'reasoning', summary: [], content: [] } }),
    ...parts.map((_, summaryIndex) => piece('item/reasoning/summaryTextDelta', { itemId: id, summaryIndex, delta: 'Draft.' })),
    piece('item/completed', { item: { id, type: 'reasoning', summary: parts, content: [] } }),
  ]);
  await withPlantingInstance({ extraSecretValues: [key], harnessLogin: true, turnsByPrompt: { count: turn } }, async (codex) => {
    const run = await playTurn(codex, 'count');
    assert.equal(run.failure, undefined);
    const item = run.events.find((event) => event.type === 'item.completed');
    assert.ok(item?.type === 'item.completed');
    assert.equal(item.payload.finalContent?.length, 1024);
    assert.equal(item.payload.finalContent?.at(-1)?.partIndex, 1023);
    assert.equal(item.payload.finalContent?.at(-1)?.text, ending.slice(0, -1) + '…');
  });
});

test('the approval label marker follows the head of the settled value', async () => {
  const labelPrefix = 'Always allow ';
  const headRoom = Math.ceil((AGENT_APPROVAL_LABEL_MAX_LENGTH - labelPrefix.length - 1) / 2);
  const key = `${KEY}AB`;
  const near = key.slice(0, 30);
  const head = `${'x'.repeat(headRoom - near.length - 1)}…${near}`;
  const host = `${head}Z ${'t'.repeat(500)}`;
  const approval = {
    id: 'bounded-label', method: 'item/commandExecution/requestApproval', params: {
      ...AT, itemId: 'network-call', command: 'printf hello', reason: 'Review the network policy.',
      availableDecisions: [{ applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'allow', host } } }],
    },
  };
  const turn = { ...scriptedTurn([], false), approval, afterApproval: [turnCompleted(AT.threadId, AT.turnId)] };
  await withPlantingInstance({ extraSecretValues: [key], harnessLogin: true, turnsByPrompt: { label: turn } }, async (codex) => {
    const run = await playTurn(codex, 'label');
    assert.equal(run.failure, undefined);
    const request = run.requests[0];
    assert.ok(request?.requestKind === 'approval');
    const guardedHead = d56Fit(host, headRoom, true, [key]);
    assert.ok(request.options[0]?.label.startsWith(`${labelPrefix}${guardedHead}…`));
    assert.ok(request.options[0]?.label.endsWith('t'));
  });
});
