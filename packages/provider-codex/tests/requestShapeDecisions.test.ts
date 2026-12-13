// ------------------------------------------------------------------------------------------------
//                requestShapeDecisions.test.ts - Codex's approval decisions in every legal native shape - Dependencies: requestShapeSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentApprovalOptionId, type AgentApprovalOption, type AgentRequest } from '@agen-ai/agent-protocol';

import type { CodexJsonObject, CodexJsonRpcId } from '../src/node/protocol.js';
import { requestShapeSession, wire, type NativeRequest, type OpenedTurn } from './support/requestShapeSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const CANCELED = Symbol('canceled');

const commandApproval = (id: CodexJsonRpcId, params: CodexJsonObject): NativeRequest => ({
  id, method: 'item/commandExecution/requestApproval', params: { itemId: `command-${String(id)}`, startedAtMs: 1, ...params },
});

/** A legal 212-character hostname: three 63-character labels and a registry domain. */
const LONG_HOST = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.registry.example.com`;
const networkRule = (action: 'allow' | 'deny') => ({
  applyNetworkPolicyAmendment: { network_policy_amendment: { action, host: LONG_HOST } },
});

function approvalOptions(turn: OpenedTurn): readonly AgentApprovalOption[] {
  const request: AgentRequest | undefined = turn.requests[0];
  assert.ok(request?.requestKind === 'approval');
  return request.options;
}

async function decide(session: Awaited<ReturnType<typeof requestShapeSession>>, turn: OpenedTurn, choice: string | typeof CANCELED) {
  const requestId = turn.requests[0]!.requestId;
  return wire(await session.answer(turn, choice === CANCELED
    ? { requestKind: 'approval', requestId, disposition: 'canceled' }
    : { requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(choice) }));
}

const warnings = (turn: OpenedTurn) => turn.events.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []);

// ------------------------------------------------------------------------------------------------
//                Decisions Codex Lists As Null
// ------------------------------------------------------------------------------------------------

test("an approval whose decisions Codex lists as null offers Codex's documented decisions for its kind and answers with Codex's value", async (t) => {
  const session = await requestShapeSession(t);
  const cases: readonly Readonly<{ request: NativeRequest; offered: readonly string[]; choice: string | typeof CANCELED; reply: string }>[] = [
    {
      request: commandApproval('null-command', {
        command: 'pnpm test', cwd: '/workspace', availableDecisions: null, proposedExecpolicyAmendment: ['pnpm', 'test'],
      }),
      offered: ['accept', 'acceptWithExecpolicyAmendment', 'cancel'],
      choice: 'acceptWithExecpolicyAmendment',
      reply: '{"id":"null-command","result":{"decision":{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["pnpm","test"]}}}}',
    },
    {
      request: commandApproval('null-network', {
        command: 'curl https://registry.npmjs.org', availableDecisions: null,
        networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' },
        proposedNetworkPolicyAmendments: [{ action: 'deny', host: 'registry.npmjs.org' }, { action: 'allow', host: 'registry.npmjs.org' }],
      }),
      offered: ['accept', 'acceptForSession', 'applyNetworkPolicyAmendment', 'cancel'],
      choice: 'applyNetworkPolicyAmendment',
      reply: '{"id":"null-network","result":{"decision":{"applyNetworkPolicyAmendment":{"network_policy_amendment":{"action":"allow","host":"registry.npmjs.org"}}}}}',
    },
    {
      request: commandApproval('null-permissions', {
        command: 'pnpm build', cwd: '/workspace', availableDecisions: null,
        additionalPermissions: { network: { enabled: true }, fileSystem: null }, proposedExecpolicyAmendment: ['pnpm', 'build'],
      }),
      offered: ['accept', 'cancel'],
      choice: 'accept',
      reply: '{"id":"null-permissions","result":{"decision":"accept"}}',
    },
    {
      request: commandApproval('null-checkpoint', { kind: 'humanCommand', command: 'pnpm deploy', availableDecisions: null }),
      offered: ['accept', 'decline', 'cancel'],
      choice: CANCELED,
      reply: '{"id":"null-checkpoint","result":{"decision":"cancel"}}',
    },
    {
      request: { id: 7, method: 'item/fileChange/requestApproval', params: { itemId: 'file-7', grantRoot: '/workspace/src', availableDecisions: null } },
      offered: ['accept', 'acceptForSession', 'cancel'],
      choice: 'acceptForSession',
      reply: '{"id":7,"result":{"decision":"acceptForSession"}}',
    },
  ];
  for (const { request, offered, choice, reply } of cases) {
    const turn = await session.open([request]);
    assert.deepEqual(approvalOptions(turn).map(({ optionId }) => optionId), offered);
    assert.deepEqual(warnings(turn), []);
    assert.equal(await decide(session, turn, choice), reply);
    await session.settle(turn, [request.id]);
  }
});

// ------------------------------------------------------------------------------------------------
//                Labels Within The Protocol Bound
// ------------------------------------------------------------------------------------------------

test("a network rule's label stays within the label limit with both ends of the host visible, and Codex gets its own amendment", async (t) => {
  const session = await requestShapeSession(t);
  const request = commandApproval('long-host', {
    command: 'curl', networkApprovalContext: { host: LONG_HOST, protocol: 'https' },
    availableDecisions: ['accept', networkRule('allow'), networkRule('deny'), 'decline'],
  });
  for (const [choice, decision] of [
    ['applyNetworkPolicyAmendment', networkRule('allow')],
    ['applyNetworkPolicyAmendment-2', networkRule('deny')],
  ] as const) {
    const turn = await session.open([request]);
    const options = approvalOptions(turn);
    assert.deepEqual(options.map(({ optionId, label }) => [optionId, label]), [
      ['accept', 'Approve once'],
      ['applyNetworkPolicyAmendment', `Always allow ${'a'.repeat(53)}…${'c'.repeat(32)}.registry.example.com`],
      ['applyNetworkPolicyAmendment-2', `Always deny ${'a'.repeat(54)}…${'c'.repeat(32)}.registry.example.com`],
      ['decline', 'Decline'],
    ]);
    assert.deepEqual(options.map(({ label }) => label.length <= 120), [true, true, true, true]);
    assert.deepEqual(options.flatMap(({ consequence }) =>
      consequence.kind === 'provider_managed_remembrance' ? [consequence.explanation] : []), [
      `Codex records a network rule to allow ${LONG_HOST}.`,
      `Codex records a network rule to deny ${LONG_HOST}.`,
    ]);
    assert.equal(await decide(session, turn, choice), JSON.stringify({ id: 'long-host', result: { decision } }));
    await session.settle(turn, ['long-host']);
  }
});

test('a two-ended network label reuses spare width to keep another whole character', async (t) => {
  const session = await requestShapeSession(t);
  const host = '🙂'.repeat(75);
  const decision = { applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'allow', host } } };
  const request = commandApproval('wide-host', { command: 'curl', availableDecisions: [decision] });
  const turn = await session.open([request]);
  const [rule] = approvalOptions(turn);
  assert.equal(rule?.label, `Always allow ${'🙂'.repeat(27)}…${'🙂'.repeat(26)}`);
  assert.equal(rule.label.length, 120);
  assert.equal(await decide(session, turn, rule.optionId), JSON.stringify({ id: 'wide-host', result: { decision } }));
  await session.settle(turn, ['wide-host']);
});

// ------------------------------------------------------------------------------------------------
//                Decision Kinds The Provider Does Not Know
// ------------------------------------------------------------------------------------------------

const UNKNOWN_EFFECT = 'Codex applies its own decision; the provider does not know whether Codex remembers it: ';
const PROPOSED_RULE = 'Codex records the rule it proposed: ';

/** Option id, label, decision, and Codex's explanation for an option whose effect Codex keeps. */
const described = (options: readonly AgentApprovalOption[]) => options.map(({ optionId, label, decision, consequence }) =>
  [optionId, label, decision, consequence.kind === 'provider_managed_remembrance' ? consequence.explanation : consequence.persistence]);

test("an approval listing only decision kinds the provider does not know opens with each under Codex's own name and answers with Codex's exact value", async (t) => {
  const session = await requestShapeSession(t);
  const future = { futureDecision: { scope: 'repository' } };
  const request = commandApproval('unknown-command', {
    command: 'pnpm deploy', availableDecisions: [future, 'futureDecision', 'rejectForever', { a: 1, b: 2 }],
  });
  for (const [choice, decision] of [
    ['futureDecision', future],
    ['futureDecision-2', 'futureDecision'],
    ['rejectForever', 'rejectForever'],
    ['{"a":1,"b":2}', { a: 1, b: 2 }],
    // Codex listed neither its cancel nor its decline; its own decline answers a canceled request.
    [CANCELED, 'decline'],
  ] as const) {
    const turn = await session.open([request]);
    assert.deepEqual(described(approvalOptions(turn)), [
      ['futureDecision', 'futureDecision', 'approved', `${UNKNOWN_EFFECT}{"futureDecision":{"scope":"repository"}}`],
      ['futureDecision-2', 'futureDecision', 'approved', `${UNKNOWN_EFFECT}futureDecision`],
      ['rejectForever', 'rejectForever', 'denied', `${UNKNOWN_EFFECT}rejectForever`],
      ['{"a":1,"b":2}', '{"a":1,"b":2}', 'approved', `${UNKNOWN_EFFECT}{"a":1,"b":2}`],
    ]);
    assert.deepEqual(warnings(turn), []);
    assert.equal(await decide(session, turn, choice), JSON.stringify({ id: 'unknown-command', result: { decision } }));
    await session.settle(turn, ['unknown-command']);
  }
});

test('a decision refuses only under the name Codex gives it; a name differing in case is never folded into a refusal', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([commandApproval('cased', { command: 'pnpm test', availableDecisions: ['accept', 'declineOnce', 'DeclineOnce'] })]);
  assert.deepEqual(approvalOptions(turn).map(({ optionId, decision }) => [optionId, decision]),
    [['accept', 'approved'], ['declineOnce', 'denied'], ['DeclineOnce', 'approved']]);
  assert.equal(await decide(session, turn, 'DeclineOnce'), '{"id":"cased","result":{"decision":"DeclineOnce"}}');
  await session.settle(turn, ['cased']);
});

test('a file-change approval ignores undeclared options, while a command preserves every declared option', async (t) => {
  const session = await requestShapeSession(t);
  const unknownFile: NativeRequest = {
    id: 8, method: 'item/fileChange/requestApproval', params: { itemId: 'file-8', availableDecisions: ['futureDecision'] },
  };
  const known = commandApproval('known', { command: 'pnpm test', availableDecisions: ['accept', 'futureDecision', 'decline'] });
  const file = await session.open([unknownFile]);
  assert.deepEqual(approvalOptions(file).map(({ optionId }) => optionId), ['accept', 'acceptForSession', 'cancel']);
  assert.equal(await decide(session, file, 'acceptForSession'), '{"id":8,"result":{"decision":"acceptForSession"}}');
  await session.settle(file, [8]);

  const mixed = await session.open([known]);
  assert.deepEqual(approvalOptions(mixed).map(({ optionId, decision }) => [optionId, decision]),
    [['accept', 'approved'], ['futureDecision', 'approved'], ['decline', 'denied']]);
  assert.deepEqual(warnings(mixed), []);
  assert.equal(await decide(session, mixed, 'futureDecision'), '{"id":"known","result":{"decision":"futureDecision"}}');
  await session.settle(mixed, ['known']);
});

test('an unknown decision name stays exact in its label, option id and native reply', async (t) => {
  const session = await requestShapeSession(t, { displayPolicy: (value) => value.replaceAll('hidden', '[REDACTED]') });
  const turn = await session.open([commandApproval('hidden', { command: 'pnpm test', availableDecisions: ['accept', 'hiddenDecision'] })]);
  assert.deepEqual(approvalOptions(turn).map(({ optionId, label }) => [optionId, label]),
    [['accept', 'Approve once'], ['hiddenDecision', 'hiddenDecision']]);
  assert.equal(await decide(session, turn, 'hiddenDecision'), '{"id":"hidden","result":{"decision":"hiddenDecision"}}');
  await session.settle(turn, ['hidden']);
});

test("amendments in shapes the provider does not know are still offered and answered with Codex's own amendment", async (t) => {
  const session = await requestShapeSession(t);
  const execpolicy = { acceptWithExecpolicyAmendment: { execpolicy_amendment: 'pnpm test' } };
  const unaddressed = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'registry.npmjs.org' } } };
  const blocked = { applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'quarantine', host: 'registry.npmjs.org' } } };
  const denied = { applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'deny' } } };
  const request = commandApproval('amendments', { command: 'curl', availableDecisions: [execpolicy, unaddressed, blocked, denied] });
  for (const [choice, decision] of [
    ['acceptWithExecpolicyAmendment', execpolicy],
    ['applyNetworkPolicyAmendment', unaddressed],
    ['applyNetworkPolicyAmendment-2', blocked],
    ['applyNetworkPolicyAmendment-3', denied],
  ] as const) {
    const turn = await session.open([request]);
    assert.deepEqual(described(approvalOptions(turn)), [
      ['acceptWithExecpolicyAmendment', 'Approve and allow similar commands', 'approved', `${PROPOSED_RULE}{"execpolicy_amendment":"pnpm test"}`],
      ['applyNetworkPolicyAmendment', 'Apply the network rule Codex proposed', 'approved',
        `${PROPOSED_RULE}{"network_policy_amendment":{"host":"registry.npmjs.org"}}`],
      ['applyNetworkPolicyAmendment-2', 'Apply the network rule Codex proposed', 'approved',
        `${PROPOSED_RULE}{"network_policy_amendment":{"action":"quarantine","host":"registry.npmjs.org"}}`],
      ['applyNetworkPolicyAmendment-3', 'Apply the network rule Codex proposed', 'denied',
        `${PROPOSED_RULE}{"network_policy_amendment":{"action":"deny"}}`],
    ]);
    assert.deepEqual(warnings(turn), []);
    assert.equal(await decide(session, turn, choice), JSON.stringify({ id: 'amendments', result: { decision } }));
    await session.settle(turn, ['amendments']);
  }
});

test('an approval listing an empty set of decisions still opens, with only Codex\'s own decline to choose', async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([commandApproval('empty', { command: 'pnpm deploy', availableDecisions: [] })]);
  assert.deepEqual(approvalOptions(turn).map(({ optionId, decision }) => [optionId, decision]), [['decline', 'denied']]);
  assert.equal(await decide(session, turn, 'decline'), '{"id":"empty","result":{"decision":"decline"}}');
  await session.settle(turn, ['empty']);
});

test("decisions Codex lists in a shape the provider cannot read still open the prompt with Codex's documented decisions, reported once", async (t) => {
  const session = await requestShapeSession(t);
  const turn = await session.open([commandApproval('decision-map', {
    command: 'pnpm test', availableDecisions: { accept: {}, decline: {} }, proposedExecpolicyAmendment: ['pnpm', 'test'],
  })]);
  assert.deepEqual(approvalOptions(turn).map(({ optionId }) => optionId), ['accept', 'acceptWithExecpolicyAmendment', 'cancel']);
  assert.deepEqual(warnings(turn), ['codex_approval_decisions_unread']);
  assert.equal(await decide(session, turn, 'accept'), '{"id":"decision-map","result":{"decision":"accept"}}');
  await session.settle(turn, ['decision-map']);
});

test('a network protocol or permission kind the provider does not know is named as Codex sent it, and every option stays', async (t) => {
  const session = await requestShapeSession(t);
  const quic = await session.open([commandApproval('quic', {
    command: 'curl', availableDecisions: null, networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'quic' },
  })]);
  assert.equal(quic.requests[0]?.prompt, 'Approve quic network access to registry.npmjs.org.');
  assert.deepEqual(approvalOptions(quic).map(({ optionId }) => optionId), ['accept', 'acceptForSession', 'cancel']);
  assert.equal(await decide(session, quic, 'acceptForSession'), '{"id":"quic","result":{"decision":"acceptForSession"}}');
  await session.settle(quic, ['quic']);

  const permissions = { network: { enabled: true }, browser: { origins: ['https://example.com'] }, fileSystem: null };
  const browser = await session.open([{ id: 'browser', method: 'item/permissions/requestApproval', params: {
    itemId: 'tool-browser', cwd: '/workspace', startedAtMs: 1, permissions,
  } }]);
  assert.equal(browser.requests[0]?.prompt, 'Approve additional Codex permissions: network access and browser.');
  assert.deepEqual(approvalOptions(browser).map(({ optionId }) => optionId), ['turn', 'strictAutoReview', 'session', 'decline']);
  assert.equal(await decide(session, browser, 'turn'), JSON.stringify({ id: 'browser', result: { permissions, scope: 'turn' } }));
  await session.settle(browser, ['browser']);
});

test('decisions beyond the option limit are reported, and every offered option still answers with its own value', async (t) => {
  const session = await requestShapeSession(t);
  const rules = Array.from({ length: 20 }, (_, index) => ({
    applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'allow', host: `host-${index}.example.com` } },
  }));
  const request = commandApproval('many-rules', { command: 'curl', availableDecisions: ['accept', ...rules, 'cancel'] });
  const turn = await session.open([request]);
  const options = approvalOptions(turn);
  assert.equal(options.length, 16);
  assert.deepEqual(options.slice(0, 3).map(({ optionId }) => optionId), ['accept', 'applyNetworkPolicyAmendment', 'applyNetworkPolicyAmendment-2']);
  assert.equal(options.at(-1)?.label, 'Always allow host-14.example.com');
  assert.deepEqual(warnings(turn), ['codex_approval_options_limited']);
  assert.equal(await decide(session, turn, 'applyNetworkPolicyAmendment-15'),
    JSON.stringify({ id: 'many-rules', result: { decision: rules[14] } }));
  await session.settle(turn, ['many-rules']);
});
