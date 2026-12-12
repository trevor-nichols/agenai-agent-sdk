import assert from 'node:assert/strict';
import test from 'node:test';

import { codexRecord } from '../src/node/protocol.js';
import { CODEX_ACCOUNT_QUOTA_FIXTURE } from './support/accountQuotaNativeServer.js';
import { d56Reference } from './support/d56Reference.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { SPAWN_CHILD, child, turnCompleted, turnStarted } from './support/subagentTurn.js';

const KEY = 'test-value-0000-ABCDEFGHIJKLMNOPQ';
const STEMS = Array.from({ length: KEY.length + 1 }, (_, end) => KEY.slice(0, end)).flatMap((text) => [text, `${text}!`]);
type Fragment = string | { literal: string };
const fixed = (literal: string) => ({ literal });

function oracle(values: readonly string[], ...parts: Fragment[]): string {
  return d56Reference(parts.map((part, value) => typeof part === 'string' ? { value, text: part }
    : { value, text: part.literal, literal: true }), values).stream;
}

test('composed child plans and tool names preserve each native boundary and their complete public field', async () => {
  const suffix = ' ordinary';
  const partials = STEMS.map((text) => `preview ${text}`);
  assert.ok('params' in SPAWN_CHILD);
  const spawn = piece('item/completed', { item: SPAWN_CHILD.params?.item ?? null });
  const turnsByPrompt = Object.fromEntries(partials.map((text, index) => [`case-${index}`, scriptedTurn([
    spawn,
    turnStarted('thread-child', 'turn-child'),
    child('turn/plan/updated', 'turn-child', { explanation: text, plan: [{ step: text, status: 'inProgress' }, { step: suffix, status: 'pending' }] }),
    piece('item/completed', { item: { type: 'dynamicToolCall', id: 'tool', namespace: text, tool: 'show', arguments: {}, success: true } }),
  ])]));
  turnsByPrompt.union = scriptedTurn([piece('item/completed', { item: {
    type: 'dynamicToolCall', id: 'tool', namespace: 'scope', tool: 'port', arguments: {}, success: true,
  } })]);
  let checked = 0;
  for (const enabled of [false, true]) {
    const values = enabled ? [KEY, 'scope.port'] : [];
    await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, policy: true,
      turnsByPrompt }, async (codex) => {
      for (const [index, text] of partials.entries()) {
        const result = await playTurn(codex, `case-${index}`);
        assert.equal(result.failure, undefined);
        const plan = result.events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'plan_text'
          ? [event.payload.delta] : []).join('');
        const expected = oracle(values, text, fixed('\n- [~] '), text, fixed('\n- [ ] '), suffix);
        assert.equal(plan, expected);
        assert.ok(codex.callbacks.includes(expected));
        const tool = result.events.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'dynamic_tool_call');
        assert.ok(tool?.type === 'item.completed' && tool.payload.itemKind === 'dynamic_tool_call');
        assert.equal(tool.payload.details?.toolName, oracle(values, text, fixed('.'), 'show'));
        assert.equal(result.events.at(-1)?.type, 'turn.completed');
        checked += 2;
      }
      const result = await playTurn(codex, 'union');
      assert.equal(result.failure, undefined);
      const tool = result.events.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'dynamic_tool_call');
      assert.ok(tool?.type === 'item.completed' && tool.payload.itemKind === 'dynamic_tool_call');
      assert.equal(tool.payload.details?.toolName, oracle(values, 'scope', fixed('.'), 'port'));
      checked++;
    });
  }
  assert.equal(checked, 274);
});

test('approval descriptions with joined arguments and serialized metadata follow the native-value oracle', async () => {
  const short = 'shared-start';
  const crossing = `${short}","next":"tail`;
  const escaped = 'quote:" newline:\n nul:\u0000 emoji:🙂 ordinary-rest';
  const rawPrefix = 'quoted " and tab\t 🙂 ';
  const encodedPrefix = JSON.stringify(rawPrefix).slice(1, -1);
  const escapedPrefix = escaped.slice(0, -1);
  const turnsByPrompt = Object.fromEntries(STEMS.flatMap((text, index) => {
    const turn = scriptedTurn([], false);
    return [
      [`mcp-${index}`, { ...turn, approval: { id: 'mcp', method: 'mcpServer/elicitation/request', params: {
        ...AT, serverName: 'tickets', mode: 'form', message: 'Allow the MCP tool?', requestedSchema: { type: 'object', properties: {} },
        _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'check', tool_params: { direct: text, data: { [text]: text } } },
      } }, afterApproval: [turnCompleted(AT.threadId, AT.turnId)] }],
      [`command-${index}`, { ...turn, approval: { id: 'approve-command', method: 'item/commandExecution/requestApproval', params: {
        ...AT, itemId: 'command', command: 'echo ordinary', cwd: '/workspace', availableDecisions: [
          'cancel', { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['echo', text, 'ordinary'] } },
          { futureDecision: { [text]: text } },
        ],
      } }, afterApproval: [turnCompleted(AT.threadId, AT.turnId)] }],
    ];
  }));
  turnsByPrompt['mcp-encoded'] = { ...scriptedTurn([], false), approval: { id: 'mcp', method: 'mcpServer/elicitation/request', params: {
    ...AT, serverName: 'tickets', mode: 'form', message: 'Allow the MCP tool?', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'check',
      tool_params: { data: { first: rawPrefix + short, next: 'tail suffix' }, check: { item: escapedPrefix } } },
  } }, afterApproval: [turnCompleted(AT.threadId, AT.turnId)] };
  let checked = 0;
  for (const enabled of [false, true]) {
    const values = enabled ? [KEY, short, crossing, escaped] : [];
    await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, policy: true,
      turnsByPrompt }, async (codex) => {
      for (const [index, text] of STEMS.entries()) {
        const guarded = oracle(values, text);
        const mcp = await playTurn(codex, `mcp-${index}`);
        assert.equal(mcp.failure, undefined);
        const request = mcp.requests[0];
        assert.ok(request?.requestKind === 'approval' && request.subject.kind === 'tool');
        const expected = oracle(values, fixed('direct: '), text, fixed(`\ndata: ${JSON.stringify({ [guarded]: guarded })}`));
        assert.equal(request.subject.description, expected);
        assert.ok(codex.callbacks.includes(expected));
        const command = await playTurn(codex, `command-${index}`);
        assert.equal(command.failure, undefined);
        const approval = command.requests[0];
        assert.ok(approval?.requestKind === 'approval');
        const rule = approval.options.find(({ optionId }) => optionId === 'acceptWithExecpolicyAmendment')?.consequence;
        assert.ok(rule?.kind === 'provider_managed_remembrance');
        const preview = oracle(values, 'echo', fixed(' '), text, fixed(' '), 'ordinary');
        assert.equal(rule.explanation, `Codex adds an exec-policy rule that allows commands starting with: ${preview}`);
        assert.ok(codex.callbacks.includes(preview));
        const future = approval.options.find(({ optionId }) => optionId === 'futureDecision')?.consequence;
        assert.ok(future?.kind === 'provider_managed_remembrance');
        const decision = JSON.stringify({ futureDecision: { [guarded]: guarded } });
        assert.equal(future.explanation, `Codex applies its own decision; the provider does not know whether Codex remembers it: ${decision}`);
        assert.ok(codex.callbacks.includes(decision));
        checked += 3;
      }
      const replay = await playTurn(codex, 'mcp-encoded');
      assert.equal(replay.failure, undefined);
      const request = replay.requests[0];
      assert.ok(request?.requestKind === 'approval' && request.subject.kind === 'tool');
      const publicJson = oracle(values, fixed(`data: {"first":"${encodedPrefix}`), short, fixed('","next":"'), 'tail suffix', fixed('"}'));
      const nativeString = oracle(values, escapedPrefix);
      const description = `${publicJson}\ncheck: ${JSON.stringify({ item: nativeString })}`;
      assert.equal(request.subject.description, description);
      assert.ok(codex.callbacks.includes(description));
      checked++;
    });
  }
  assert.equal(checked, 410);
});

test('readiness and quota end native values before appending their labels', async () => {
  const version = '9.167.2-beta';
  const versionKey = version + '-test-build';
  const quotaLabel = `Quota ${KEY.slice(0, -1)}`;
  let checked = 0;
  for (const enabled of [false, true]) {
    const values = enabled ? [KEY, versionKey] : [];
    const quota = CODEX_ACCOUNT_QUOTA_FIXTURE.examples.noMultiPool;
    await withPlantingInstance({ withoutCredentials: !enabled, extraSecretValues: values, harnessLogin: true, answers: {
      initialize: ({ id }) => ({ id, result: { userAgent: `codex_cli_rs/${version} client` } }),
      'account/read': ({ id }) => ({ id, result: { account: { type: 'chatgpt', planType: 'plus' }, requiresOpenaiAuth: true } }),
      'account/rateLimits/read': ({ id }) => ({ id, result: { ...quota, rateLimits: {
        ...codexRecord(quota.rateLimits), limitName: quotaLabel,
      } } }),
    } }, async ({ instance }) => {
      const readiness = await instance.checkReadiness();
      assert.equal(readiness.status, 'ready');
      const advisory = codexRecord(codexRecord(readiness.diagnostics.data).compatibilityAdvisory);
      assert.equal(advisory.message, oracle(values, fixed('Codex '), version,
        fixed(' is newer than 0.172.0, the newest release whose app-server schema this adapter recorded; unrecognized items map to unknown.')));
      assert.equal(instance.accountQuota.kind, 'query_and_observe');
      if (instance.accountQuota.kind !== 'query_and_observe') return;
      const snapshot = await instance.accountQuota.query({ signal: new AbortController().signal });
      assert.equal(snapshot.state, 'available');
      if (snapshot.state !== 'available') return;
      assert.deepEqual(snapshot.windows.map(({ label }) => label), [oracle(values, quotaLabel, fixed(' (primary)'))]);
      checked += 2;
    });
  }
  assert.equal(checked, 4);
});
