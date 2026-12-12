// ------------------------------------------------------------------------------------------------
//                credentialCurrentSet.test.ts - Text published after a credential was learned is judged against the set as it is then - Dependencies: credentialDifferential, credentialLateNamed
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { CodexAppServerInboundMessage, CodexAppServerRequest } from '../src/node/protocol.js';
import { replay } from './support/credentialDifferential.js';
import { AFTER, BEFORE, NATIVE, approval, command, laterNamed, ofType } from './support/credentialLateNamed.js';
import { PLANTED_CREDENTIALS, type PlantingInstanceInput } from './support/displayPlanting.js';
import { configRead, messageTurn, piece, scriptedTurn, snapshots, streams } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';

test('blank credential values leave ordinary whitespace visible across all credential sources', async (t) => {
  const raw = 'Note: run the focused tests,\tthen commit.\n Next step.';
  const value = 'credential-test-abc';
  const sources: readonly (readonly [string, (value: string) => PlantingInstanceInput])[] = [
    ['built-in variable', (value) => ({ env: { CODEX_API_KEY: value } })],
    ['model provider environment key', (value) => ({ env: { GW_KEY: value }, answers: {
      'config/read': configRead(() => ({ model_providers: { gw: { env_key: 'GW_KEY' } } })),
    } })],
    ['MCP bearer variable', (value) => ({ env: { MCP_BEARER: value }, answers: {
      'config/read': configRead(() => ({ mcp_servers: { gw: { bearer_token_env_var: 'MCP_BEARER' } } })),
    } })],
    ['network proxy variable', (value) => ({ env: { GW_PROXY: value }, answers: {
      'config/read': configRead(() => ({ features: { network_proxy: { credentials: { gw: { env: ['GW_PROXY'] } } } } })),
    } })],
    ['literal model bearer token', (value) => ({ answers: {
      'config/read': configRead(() => ({ model_providers: { gw: { experimental_bearer_token: value } } })),
    } })],
    ['application-declared value', (value) => ({ extraSecretValues: [value] })],
  ];
  for (const [source, options] of sources) await t.test(source, async () => {
    for (const credential of ['', ' ', '\t', '\n', ' \t\n ', '\u00a0', '\u0085', ` \u0085${value}\n`]) {
      const hasCredential = credential.includes(value);
      const message = hasCredential ? `Note: credentials: ${credential} or ${value}.` : raw;
      const shown = hasCredential ? 'Note: credentials: [REDACTED] or [REDACTED].' : raw;
      const run = await replay({ ...options(credential), policy: true, harnessLogin: true,
        turnsByPrompt: { key: messageTurn([message.slice(0, 12), message.slice(12)]) },
      }, async (codex) => {
        const played = await playTurn(codex, 'key');
        assert.equal(played.failure, undefined);
        assert.equal(played.events.at(-1)?.type, 'turn.completed');
        return played.published;
      });
      assert.deepEqual(Object.values(streams(run.published)), [shown]);
      assert.deepEqual(snapshots(run.published, 'Note:'), [shown]);
    }
  });
  await t.test('inherited built-in variable', async (t) => {
    const previous = process.env.CODEX_API_KEY;
    process.env.CODEX_API_KEY = ' ';
    t.after(() => {
      if (previous === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = previous;
    });
    const run = await replay({ inheritEnvironment: true, harnessLogin: true, policy: true, turnsByPrompt: { key: messageTurn([raw]) } },
      async (codex) => (await playTurn(codex, 'key')).published);
    assert.deepEqual(Object.values(streams(run.published)), [raw]);
  });
});

test("an open item's snapshot, settled when the turn ends, is judged against a credential learned after it was first shown", async () => {
  const turn = { ...scriptedTurn([piece('item/started', { item: command('command-late', NATIVE) })], false),
    approval: approval('approval-late', 'command-late', 'Run it?') as CodexAppServerInboundMessage as CodexAppServerRequest,
    afterApproval: [scriptedTurn([]).beforeApproval.at(-1)!] };
  const instance = laterNamed({ turnsByPrompt: { late: turn } });
  const run = await replay(instance.input, async (codex) => (await playTurn(codex, 'late', undefined, () => instance.learn(codex))).published);

  assert.deepEqual(snapshots(ofType(run.published, 'item.started'), 'deploy'), [BEFORE]);
  assert.deepEqual(snapshots(ofType(run.published, 'item.completed'), 'deploy'), [AFTER]);
});

test('a credential learned later that runs into a placeholder of shown text is replaced there too, since Codex could have written it', async () => {
  const native = `deploy --token ${PLANTED_CREDENTIALS.codexApiKey}-tail-synthetic-0123456789 now`;
  const turn = { ...scriptedTurn([piece('item/started', { item: command('command-late', native) })], false),
    approval: approval('approval-late', 'command-late', 'Run it?'), afterApproval: [scriptedTurn([]).beforeApproval.at(-1)!] };
  const instance = laterNamed({ turnsByPrompt: { late: turn } }, 'ED]-tail-synthetic-0123456789');
  const run = await replay(instance.input, async (codex) => (await playTurn(codex, 'late', undefined, () => instance.learn(codex))).published);

  assert.deepEqual(snapshots(ofType(run.published, 'item.started'), 'deploy'), ['deploy --token [REDACTED]-tail-synthetic-0123456789 now']);
  assert.deepEqual(snapshots(ofType(run.published, 'item.completed'), 'deploy'), ['deploy --token [REDACT[REDACTED] now']);
});

test('a request waiting behind an open one is judged, when it is published, against a credential learned meanwhile', async () => {
  const turn = { ...scriptedTurn([
    piece('item/started', { item: command('command-first', 'pnpm test') }),
    approval('approval-first', 'command-first', 'Run the tests?'),
    piece('item/started', { item: command('command-second', 'pnpm deploy') }),
  ], false), approval: approval('approval-second', 'command-second', NATIVE), afterApproval: [scriptedTurn([]).beforeApproval.at(-1)!] };
  const instance = laterNamed({ turnsByPrompt: { late: turn } });
  const run = await replay(instance.input, async (codex) => (await playTurn(codex, 'late', undefined, () => instance.learn(codex))).published);

  assert.deepEqual(snapshots(ofType(run.published, 'request.opened'), 'deploy'), [AFTER]);
});

test("the catalog's text, listed again, is judged against a credential learned after it was first listed", async () => {
  const models = (request: CodexAppServerRequest) => ({ id: request.id, result: { data: [{
    id: 'probe-model', model: 'probe-model', displayName: 'Probe Model', description: NATIVE, hidden: false, isDefault: true,
    defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium', description: 'Medium.' }],
  }], nextCursor: null } }) as CodexAppServerInboundMessage;
  const instance = laterNamed({ answers: { 'model/list': models } });
  const listed = await replay(instance.input, async (codex) => {
    const first = await codex.instance.configuration!.listConfiguration();
    await instance.learn(codex);
    return [first, await codex.instance.configuration!.listConfiguration()];
  });

  assert.deepEqual(listed.published.map((catalog) => snapshots([catalog], 'deploy')), [[BEFORE], [AFTER]]);
});

test("the key Codex's own API-key login receives is a credential of the instance from the start", async () => {
  const echoed = `Codex echoed ${PLANTED_CREDENTIALS.apiKey} back.`;
  const run = await replay({ turnsByPrompt: { login: messageTurn([echoed]) } }, async (codex) => (await playTurn(codex, 'login')).published);

  const logins = run.sent.flat().filter((message) => (message as { method?: unknown }).method === 'account/login/start');
  assert.ok(logins.length > 0);
  for (const login of logins) assert.deepEqual((login as { params: unknown }).params, { type: 'apiKey', apiKey: PLANTED_CREDENTIALS.apiKey });
  assert.deepEqual(Object.values(streams(run.published)), ['Codex echoed [REDACTED] back.']);
});
