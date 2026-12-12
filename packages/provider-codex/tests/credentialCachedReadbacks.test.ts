import { FIRST_OPTION } from './support/cachedCredentialCollaboration.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_GENERATED_RESOURCE_SUMMARY_MAX_LENGTH } from '@agen-ai/agent-protocol';

import { codexRecord, type CodexAppServerInboundMessage, type CodexAppServerRequest, type CodexJsonObject, type CodexJsonValue } from '../src/node/protocol.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE } from './support/accountQuotaNativeServer.js';
import { replay } from './support/credentialDifferential.js';
import { afterReadiness, answering, observingQuota, placed, readEnvironment } from './support/credentialDifferentialSurfaces.js';
import { AFTER, BEFORE, LATE, NATIVE, approval, command, laterNamed } from './support/credentialLateNamed.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { agentMessage, AT, piece, scriptedTurn, snapshots } from './support/displayScriptedTurns.js';
import { reviewSkill, skillsList } from './support/environmentFixture.js';
import { playTurn } from './support/plantedTurns.js';
import { turnCompleted } from './support/subagentTurn.js';

test('cached stream evidence rechecks only complete credentials after its text was fitted', async () => {
  for (const whole of [false, true]) {
    const value = whole ? LATE : LATE.slice(0, -1);
    const padding = 'x'.repeat(8_000 - value.length);
    const body = `${padding}${value}!`;
    const id = 'bounded-message';
    const turn = {
      ...scriptedTurn([
        piece('item/started', { item: agentMessage(id, '') }),
        piece('item/agentMessage/delta', { itemId: id, delta: body }),
        piece('item/started', { item: command('command-cached', 'date') }),
      ], false), approval: approval('approval-cached', 'command-cached', 'Run it?'),
      afterApproval: [piece('item/completed', { item: agentMessage(id, body) }), turnCompleted(AT.threadId, AT.turnId)],
    };
    const instance = laterNamed({ turnsByPrompt: { bounded: turn } });
    await withPlantingInstance(instance.input, async (codex) => {
      const run = await playTurn(codex, 'bounded', FIRST_OPTION, () => instance.learn(codex));
      assert.equal(run.failure, undefined);
      const completed = run.published.map(codexRecord).find((output) =>
        codexRecord(output.event).type === 'item.completed' && codexRecord(codexRecord(output.event).payload).itemKind === 'assistant_message');
      const item = codexRecord(codexRecord(codexRecord(completed?.evidence).data).item);
      const expected = padding + (whole ? '[REDACTED]' : value);
      assert.ok(typeof item.text === 'string');
      assert.equal(item.text.slice(-value.length), expected.slice(-value.length));
      assert.equal(item.text.length, expected.length);
    });
  }
});

test('bounded environment and resource text keeps a diverging prefix through publication and inspection', async () => {
  const prefix = LATE.slice(0, -1);
  const clipped = (limit: number) => 'x'.repeat(limit - prefix.length) + prefix;
  const summary = clipped(AGENT_GENERATED_RESOURCE_SUMMARY_MAX_LENGTH);
  const skill = clipped(2_000);
  const turn = scriptedTurn([piece('item/completed', { item: {
    id: 'bounded-image', type: 'imageGeneration', status: 'failed', revisedPrompt: `${summary}!`, failure: { type: 'other' },
  } })]);
  await withPlantingInstance({ extraSecretValues: [LATE], harnessLogin: true, turnsByPrompt: { bounded: turn },
    answers: { 'skills/list': (request: CodexAppServerRequest, cwd: string) => ({ id: request.id,
      result: placed(skillsList('{{cwd}}', [reviewSkill('{{cwd}}', { description: `${skill}!` })]), cwd) }) as CodexAppServerInboundMessage },
  }, async (codex) => {
    const environment = codexRecord((await readEnvironment(codex))[0]);
    const catalog = codexRecord(codexRecord(environment.content).catalog);
    assert.ok(Array.isArray(catalog.content));
    assert.ok(codexRecord(catalog.content[0]).summary === skill);
    let inspected: string | undefined;
    const run = await playTurn(codex, 'bounded', FIRST_OPTION, undefined, async (session, events) => {
      const event = events.find(({ type }) => type === 'resource.updated');
      assert.ok(event?.type === 'resource.updated');
      assert.equal(event.payload.resource.summary, summary);
      assert.equal(session.generatedResources.kind, 'supported');
      inspected = (await session.generatedResources.getGeneratedResource({ resourceId: event.payload.resource.resourceId })).descriptor.summary;
    });
    assert.equal(run.failure, undefined);
    assert.ok(inspected === summary);
  });
});

test("an environment's skill text, read again, is judged against a credential learned after the first read", async () => {
  const skills = (request: CodexAppServerRequest, cwd: string) => ({ id: request.id,
    result: placed(skillsList('{{cwd}}', [reviewSkill('{{cwd}}', { description: NATIVE })]), cwd) }) as CodexAppServerInboundMessage;
  const instance = laterNamed({ answers: { 'skills/list': skills } });
  const run = await replay(instance.input, async (codex) => {
    const [first] = await readEnvironment(codex);
    await instance.learn(codex);
    return [first, ...await readEnvironment(codex)];
  });

  assert.deepEqual(run.published.map((environment) => snapshots([environment], 'deploy')), [[BEFORE], [AFTER]]);
});

test("a quota pool's label, held for the quota observation, is judged against a credential learned after it was read", async () => {
  const full = CODEX_ACCOUNT_QUOTA_FIXTURE.examples.full as { rateLimitsByLimitId: Record<string, CodexJsonObject> };
  const labeled = { ...full, rateLimitsByLimitId: { ...full.rateLimitsByLimitId,
    'synthetic-model-pool': { ...full.rateLimitsByLimitId['synthetic-model-pool'], limitName: NATIVE } } } as unknown as CodexJsonValue;
  const account = { account: { type: 'chatgpt', email: 'member@example.com', planType: 'plus' }, requiresOpenaiAuth: true };
  const instance = laterNamed({ harnessLogin: true,
    answers: { ...answering('account/read')(account).answers, ...answering('account/rateLimits/read')(labeled).answers } });
  const run = await replay(instance.input, afterReadiness(observingQuota(async (codex) => {
    await instance.learn(codex);
    return [];
  })));

  const labels = (snapshot: unknown) => [...new Set(snapshots([snapshot], 'deploy').map((label) => label.replace(/ \((?:primary|secondary)\)$/u, '')))];
  assert.deepEqual(run.published.slice(1).map(labels), [[BEFORE], [AFTER]]);
});
