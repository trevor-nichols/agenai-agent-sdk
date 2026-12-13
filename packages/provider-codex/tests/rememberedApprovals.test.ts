// ------------------------------------------------------------------------------------------------
//                rememberedApprovals.test.ts - Codex's own approval decisions offered and answered exactly (MS007-D4) - Dependencies: codexHarness, protocolSession
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import {
  parseAgentApprovalOptionId,
  type AgentApprovalOption,
  type AgentApprovalResolution,
  type AgentRequestId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import type { CodexAppServerOutboundMessage, CodexJsonObject, CodexJsonValue } from '../src/node/protocol.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import {
  canonicalEvents,
  completeNativeTurn,
  createProtocolSessionProcess,
  protocolTurn,
  startNativeTurn,
} from './support/protocolSession.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const THREAD = 'thread-approvals';
const EXECPOLICY = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['pnpm', 'test'] } };
const NETWORK = { applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'allow', host: 'registry.npmjs.org' } } };
const CANCELED = Symbol('canceled');

interface NativeRequest {
  readonly method: string;
  readonly params: CodexJsonObject;
}

const readTurn = async (outputs: AsyncIterable<AgentProviderOutput>) => canonicalEvents(await settleWithin(
  Array.fromAsync(readProviderOutputs(outputs)), 'the turn to wait for a request or end',
));

const commandApproval = (availableDecisions: readonly CodexJsonValue[]): NativeRequest => ({
  method: 'item/commandExecution/requestApproval',
  params: { command: 'pnpm test', cwd: '/workspace', availableDecisions },
});

/** Each turn of one session asks the next request; Codex resolves it and completes the turn after the answer was written. */
async function approvalSession(t: TestContext) {
  const queued: NativeRequest[] = [];
  const codex = createProtocolSessionProcess({
    threadId: THREAD,
    onTurnStart(process, id, turn) {
      const next = queued.shift()!;
      startNativeTurn(process, id, THREAD, `turn-${turn}`);
      process.push({ id: `request-${turn}`, method: next.method, params: {
        threadId: THREAD, turnId: `turn-${turn}`, itemId: `item-${turn}`, startedAtMs: turn, ...next.params,
      } });
    },
  });
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  let turns = 0;

  /** Opens `request` in a fresh turn, answers it with `choice`, and returns the one answer Codex received. */
  async function ask(request: NativeRequest, choice: string | typeof CANCELED) {
    queued.push(request);
    turns += 1;
    const execution = session.startTurn(protocolTurn(`codex-approval-turn-${turns}`));
    const waiting = await readTurn(execution.outputs);
    const opened = waiting.find((event) => event.type === 'request.opened');
    assert.ok(opened?.type === 'request.opened' && opened.payload.request.requestKind === 'approval');
    const requestId: AgentRequestId = opened.payload.request.requestId;
    const resolution: AgentApprovalResolution = choice === CANCELED
      ? { requestKind: 'approval', requestId, disposition: 'canceled' }
      : { requestKind: 'approval', requestId, disposition: 'selected', optionId: parseAgentApprovalOptionId(choice) };
    const sentBefore = codex.sentMessages.length;
    assert.deepEqual(await settleWithin(execution.resolveRequest({ resolution }), 'the resolution receipt'), { status: 'delivered' });
    codex.push({ method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: `request-${turns}` } });
    completeNativeTurn(codex, THREAD, `turn-${turns}`);
    const settled = await readTurn(execution.outputs);
    assert.ok(settled.at(-1)?.type === 'turn.completed');
    const answers = codex.sentMessages.slice(sentBefore).filter((message) => !('method' in message));
    assert.equal(answers.length, 1);
    return {
      options: opened.payload.request.options,
      warnings: waiting.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
      answer: answers[0]!,
      nativeRequestId: `request-${turns}`,
    };
  }
  return { ask, capabilities: harness.instance.capabilities };
}

/** Option id, decision and what the option promises: `once`, or Codex's own remembrance. */
function offered(options: readonly AgentApprovalOption[]) {
  return options.map(({ optionId, decision, consequence }) => [
    optionId, decision, consequence.kind === 'scoped' ? consequence.persistence : consequence.kind,
  ]);
}

function explanation(options: readonly AgentApprovalOption[], optionId: string): string {
  const consequence = options.find((option) => option.optionId === optionId)?.consequence;
  assert.ok(consequence?.kind === 'provider_managed_remembrance');
  return consequence.explanation;
}

/** Codex reads back the decision it offered or the permissions it asked for byte for byte, key order included. */
function assertAnswer(answer: CodexAppServerOutboundMessage, id: string, result: CodexJsonObject): void {
  assert.deepEqual(answer, { id, result });
  const sent = (answer as { readonly result: CodexJsonObject }).result;
  for (const key of ['decision', 'permissions'].filter((field) => field in result)) {
    assert.equal(JSON.stringify(sent[key]), JSON.stringify(result[key]));
  }
}

// ------------------------------------------------------------------------------------------------
//                Command And File-Change Decisions
// ------------------------------------------------------------------------------------------------

test("a command approval offers Codex's six decisions in Codex's order and answers each with Codex's exact value", async (t) => {
  const { ask, capabilities } = await approvalSession(t);
  const request = commandApproval(['accept', 'acceptForSession', EXECPOLICY, NETWORK, 'decline', 'cancel']);
  for (const [choice, result] of [
    ['accept', { decision: 'accept' }],
    ['acceptForSession', { decision: 'acceptForSession' }],
    ['acceptWithExecpolicyAmendment', { decision: EXECPOLICY }],
    ['applyNetworkPolicyAmendment', { decision: NETWORK }],
    ['decline', { decision: 'decline' }],
    ['cancel', { decision: 'cancel' }],
    [CANCELED, { decision: 'cancel' }],
  ] as const) {
    const { options, warnings, answer, nativeRequestId } = await ask(request, choice);
    assert.deepEqual(offered(options), [
      ['accept', 'approved', 'once'],
      ['acceptForSession', 'approved', 'provider_managed_remembrance'],
      ['acceptWithExecpolicyAmendment', 'approved', 'provider_managed_remembrance'],
      ['applyNetworkPolicyAmendment', 'approved', 'provider_managed_remembrance'],
      ['decline', 'denied', 'once'],
      ['cancel', 'denied', 'once'],
    ]);
    assert.equal(explanation(options, 'acceptWithExecpolicyAmendment'),
      'Codex adds an exec-policy rule that allows commands starting with: pnpm test');
    assert.equal(explanation(options, 'applyNetworkPolicyAmendment'), 'Codex records a network rule to allow registry.npmjs.org.');
    assert.deepEqual(warnings, []);
    assertAnswer(answer, nativeRequestId, result);
  }
  // The runtime admits remembrance options only from an instance that declares Codex remembers them.
  const approval = capabilities.requests.approval;
  assert.equal(approval.kind === 'supported' && approval.providerManagedRemembrance, true);
});

test('an exec-policy amendment whose command spans lines is still offered, its command shown whole, and Codex gets its exact amendment', async (t) => {
  const { ask } = await approvalSession(t);
  const multiline = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['bash', '-lc', 'pnpm test\npnpm lint'] } };
  const { options, answer, nativeRequestId } = await ask(commandApproval(['accept', multiline, 'cancel']), 'acceptWithExecpolicyAmendment');
  assert.deepEqual(offered(options), [
    ['accept', 'approved', 'once'],
    ['acceptWithExecpolicyAmendment', 'approved', 'provider_managed_remembrance'],
    ['cancel', 'denied', 'once'],
  ]);
  assert.equal(explanation(options, 'acceptWithExecpolicyAmendment'),
    'Codex adds an exec-policy rule that allows commands starting with: bash -lc pnpm test\npnpm lint');
  assertAnswer(answer, nativeRequestId, { decision: multiline });
});

test("a decision shape the provider does not know is offered under Codex's own name, its effect left to Codex, and answered with Codex's value", async (t) => {
  const { ask } = await approvalSession(t);
  const request = commandApproval(['accept', { futureDecision: {} }, 'futureDecision', 'decline']);
  for (const [choice, result] of [
    ['futureDecision', { decision: { futureDecision: {} } }],
    ['futureDecision-2', { decision: 'futureDecision' }],
    // Without Codex's `cancel` among the decisions, its own decline answers a canceled request.
    [CANCELED, { decision: 'decline' }],
  ] as const) {
    const { options, warnings, answer, nativeRequestId } = await ask(request, choice);
    assert.deepEqual(offered(options), [
      ['accept', 'approved', 'once'],
      ['futureDecision', 'approved', 'provider_managed_remembrance'],
      ['futureDecision-2', 'approved', 'provider_managed_remembrance'],
      ['decline', 'denied', 'once'],
    ]);
    assert.equal(explanation(options, 'futureDecision'),
      'Codex applies its own decision; the provider does not know whether Codex remembers it: {"futureDecision":{}}');
    assert.deepEqual(warnings, []);
    assertAnswer(answer, nativeRequestId, result);
  }
});

test("a file-change approval offers the three answers Codex's own client offers, with no decline", async (t) => {
  const { ask } = await approvalSession(t);
  const request: NativeRequest = { method: 'item/fileChange/requestApproval', params: { grantRoot: '/workspace/src' } };
  for (const [choice, result] of [
    ['accept', { decision: 'accept' }],
    ['acceptForSession', { decision: 'acceptForSession' }],
    ['cancel', { decision: 'cancel' }],
    [CANCELED, { decision: 'cancel' }],
  ] as const) {
    const { options, answer, nativeRequestId } = await ask(request, choice);
    assert.deepEqual(offered(options), [
      ['accept', 'approved', 'once'],
      ['acceptForSession', 'approved', 'provider_managed_remembrance'],
      ['cancel', 'denied', 'once'],
    ]);
    assertAnswer(answer, nativeRequestId, result);
  }
});

// ------------------------------------------------------------------------------------------------
//                Permissions
// ------------------------------------------------------------------------------------------------

test('a permissions request grants exactly what Codex asked for, for the turn, with strict auto review, for the session, or nothing', async (t) => {
  const { ask } = await approvalSession(t);
  const permissions: CodexJsonObject = {
    network: { enabled: true },
    fileSystem: { entries: [
      { access: 'write', path: { type: 'path', path: '/workspace/dist' } },
      { access: 'read', path: { type: 'glob_pattern', pattern: '/workspace/fixtures/**/*.json' } },
      { access: 'write', path: { type: 'special', value: { kind: 'project_roots', subpath: 'coverage' } } },
    ], globScanMaxDepth: 4 },
  };
  const request: NativeRequest = { method: 'item/permissions/requestApproval', params: { cwd: '/workspace', permissions } };
  for (const [choice, result] of [
    ['turn', { permissions, scope: 'turn' }],
    ['strictAutoReview', { permissions, scope: 'turn', strictAutoReview: true }],
    ['session', { permissions, scope: 'session' }],
    ['decline', { permissions: {} }],
    [CANCELED, { permissions: {} }],
  ] as const) {
    const { options, answer, nativeRequestId } = await ask(request, choice);
    assert.deepEqual(offered(options), [
      ['turn', 'approved', 'provider_managed_remembrance'],
      ['strictAutoReview', 'approved', 'provider_managed_remembrance'],
      ['session', 'approved', 'provider_managed_remembrance'],
      ['decline', 'denied', 'once'],
    ]);
    assert.equal(explanation(options, 'turn'), 'Codex keeps these permissions for the rest of this turn.');
    assert.equal(explanation(options, 'strictAutoReview'),
      'Codex keeps these permissions for the rest of this turn and reviews every later command in it before normal sandboxed execution.');
    assertAnswer(answer, nativeRequestId, result);
  }
});
