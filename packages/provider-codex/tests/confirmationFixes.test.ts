// ------------------------------------------------------------------------------------------------
//                confirmationFixes.test.ts - Defects fixed in the copied Codex logic (MS007-D8) - Dependencies: codexHarness, fixesProbedInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { parseAgentProviderConversationId, parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage, CodexAppServerRequest, CodexJsonObject, CodexJsonRpcId } from '../src/node/protocol.js';
import { CODEX_EFFECTIVE_CONFIGURATION, createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { applySelection, lastParams, warnings } from './support/effectiveConfigurationInstance.js';
import {
  createProbedCodexInstance,
  materializeProbedCodexInstance,
  type CodexProbeAnswers,
} from './support/fixesProbedInstance.js';
import { readProviderOutputs } from './support/providerExecutionReader.js';
import { codexCatalogConfiguration, codexTestConfiguration } from './support/testConfiguration.js';

// ------------------------------------------------------------------------------------------------
//                Native Traffic
// ------------------------------------------------------------------------------------------------

const THREAD = 'thread-fixes';
const USER_AGENT = { userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown' };

/** Codex's answer to `turn/start` and the turn it then runs to completion. */
const completedTurn = (requestId: CodexJsonRpcId, turnId: string): CodexAppServerInboundMessage[] => [
  { id: requestId, result: { turn: { id: turnId, items: [], status: 'inProgress' } } },
  { method: 'turn/started', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'inProgress' } } },
  { method: 'turn/completed', params: { threadId: THREAD, turn: { id: turnId, items: [], status: 'completed' } } },
];

/**
 * One app-server process of a session (applying a selection restarts it): `thread` is what thread start
 * and resume report, and every `turn/start` the session sends, across processes, gets `turnStart(n)`.
 */
function threadProcesses(thread: CodexJsonObject, turnStart: (count: number, id: CodexJsonRpcId) => CodexAppServerInboundMessage[]) {
  let turnStarts = 0;
  return () => createScriptedCodexProcess([], (message, codex) => {
    if (!('id' in message) || !('method' in message)) return;
    const answers: CodexAppServerInboundMessage[] = message.method === 'turn/start' ? turnStart(++turnStarts, message.id)
      : message.method === 'thread/start' || message.method === 'thread/resume' ? [{ id: message.id, result: { thread: { id: THREAD }, ...thread } }]
        : [{ id: message.id, result: USER_AGENT }];
    for (const answer of answers) codex.push(answer);
  });
}

const sentRequests = (processes: readonly ScriptedCodexProcess[]) => processes.flatMap((codex) => codex.sentMessages.filter(
  (message): message is CodexAppServerRequest => 'method' in message && 'id' in message));

async function runTurn(session: AgentProviderSession, turnId: string): Promise<AgentEvent[]> {
  const outputs = readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId(turnId), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs);
  const events: AgentEvent[] = [];
  for await (const output of outputs) if (output.kind === 'event') events.push(output.event);
  return events;
}

// ------------------------------------------------------------------------------------------------
//                Unrestored Settings Survive A Failed Turn Start
// ------------------------------------------------------------------------------------------------

/** A resumed thread chosen `never` whose member returns it to Codex default, and a first turn Codex answers with `first`. */
async function failedFirstTurn(t: TestContext, first: (id: CodexJsonRpcId) => CodexAppServerInboundMessage[] | 'exit') {
  let turnStarts = 0;
  const harness = await materializeProbedCodexInstance({
    session: () => createScriptedCodexProcess([], (message, codex) => {
      if (!('id' in message) || !('method' in message)) return;
      if (message.method === 'turn/start' && ++turnStarts === 1) {
        const answer = first(message.id);
        if (answer === 'exit') return codex.exit(1);
        for (const reply of answer) codex.push(reply);
        return;
      }
      const answers: CodexAppServerInboundMessage[] = message.method === 'turn/start' ? completedTurn(message.id, `turn-${turnStarts}`)
        : message.method === 'thread/start' || message.method === 'thread/resume' ? [{ id: message.id, result: { thread: { id: THREAD } } }]
          : [{ id: message.id, result: USER_AGENT }];
      for (const answer of answers) codex.push(answer);
    }),
  });
  t.after(() => harness.dispose());
  const catalog = await harness.instance.configuration!.listConfiguration();
  if (harness.adapter.resumption.kind !== 'supported') throw new Error('Codex sessions must resume.');
  // The provider's own adapter: the runtime fences a session whose turn failed, so only the adapter shows the next turn.
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.resumption.resumeSession({
    sessionId, workingDirectory, configuration: codexCatalogConfiguration(catalog, 'codex-fixes', { approval_policy: 'never' }),
    binding: { conversationId: parseAgentProviderConversationId(THREAD) },
  });
  await applySelection(session, 'approval_policy', 'codex-default');
  await assert.rejects(runTurn(session, 'codex-fixes-turn-1'));
  const events = await runTurn(session, 'codex-fixes-turn-2');
  const requests = sentRequests(harness.sessions);
  const policies = (method: string) => requests.filter((request) => request.method === method).map(({ params }) => params?.approvalPolicy);
  return { events, resumes: policies('thread/resume'), turns: policies('turn/start') };
}

const NEVER_KEPT = ['codex_default_not_restored', "Codex's own approval policy for this thread is unknown, so the thread keeps Never until another value is chosen."];

test('a turn Codex refuses drops the Codex default it carried: the next turn sends the intent again and warns of nothing', async (t) => {
  const { events, resumes, turns } = await failedFirstTurn(t, (id) => [{ id, error: { code: -32603, message: 'Codex could not start the turn.' } }]);

  assert.deepEqual({ resumes, turns, warnings: warnings(events) }, { resumes: ['never'], turns: [undefined, 'never'], warnings: [] });
  assert.equal(events.at(-1)?.type, 'turn.completed');
});

test('a Codex default warning taken before a turn whose answer was lost is reported on the next turn', async (t) => {
  const { events, resumes, turns } = await failedFirstTurn(t, () => 'exit');

  // The selection waits for an answer: the new process's resume and turn carry it, and the warning moves to that turn.
  assert.deepEqual({ resumes, turns, warnings: warnings(events) }, { resumes: ['never', undefined], turns: [undefined, undefined], warnings: [NEVER_KEPT] });
  assert.equal(events.at(-1)?.type, 'turn.completed');
});

// ------------------------------------------------------------------------------------------------
//                A Request Codex Resolved Before It Was Read
// ------------------------------------------------------------------------------------------------

test('a request Codex resolved before the provider read it never opens and gets no answer', async (t) => {
  const [answer, started, completed] = completedTurn('agenai-codex-5', 'turn-1');
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: USER_AGENT },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: THREAD } } },
    answer!,
    started!,
    { method: 'serverRequest/resolved', params: { threadId: THREAD, requestId: 'approval-resolved' } },
    { id: 'approval-resolved', method: 'item/commandExecution/requestApproval', params: {
      threadId: THREAD, turnId: 'turn-1', itemId: 'command-1', startedAtMs: 1, command: 'pnpm test',
      availableDecisions: ['accept', 'decline', 'cancel'],
    } },
    completed!,
  ]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  const events = await runTurn(session, 'codex-fixes-resolved-turn');
  await session.close({ reason: 'other' });

  assert.deepEqual(events.map(({ type }) => type), ['turn.started', 'usage.observed', 'turn.completed']);
  const terminal = events.at(-1);
  assert.equal(terminal?.type === 'turn.completed' && terminal.payload.outcome, 'completed');
  assert.deepEqual(codex.sentMessages.filter((message) => !('method' in message)), []);
});

// ------------------------------------------------------------------------------------------------
//                Effort Restored Only For A Model Codex Lists
// ------------------------------------------------------------------------------------------------

const UNSET = CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead;

/**
 * The model in effect is one `model/list` does not name, with an effort Codex resolved or the member configured, and
 * the effort the thread keeps: the change returns the effort Codex reported creating the thread with, when it did.
 */
const UNLISTED_MODEL_EFFORTS: readonly (readonly [string, CodexProbeAnswers, CodexJsonObject, string])[] = [
  ['resolved by thread/start', {}, { model: 'gpt-retired', reasoningEffort: 'high' }, 'xhigh'],
  ['configured in config.toml', {
    'config/read': { ...UNSET, config: { ...UNSET.config, model: 'gpt-retired', model_reasoning_effort: 'high' } },
  }, {}, 'xhigh'],
];

test('returning effort to Codex default restores no effort for a model model/list does not name', async (t) => {
  for (const [name, probeAnswers, thread, kept] of UNLISTED_MODEL_EFFORTS) {
    await t.test(name, async (t) => {
      const harness = await createProbedCodexInstance({
        probeAnswers, session: threadProcesses(thread, (count, id) => completedTurn(id, `turn-${count}`)),
      });
      t.after(() => harness.dispose());
      const session = await harness.adapter.createSession(codexSessionInput(harness, {
        configuration: codexTestConfiguration('codex-fixes-effort', { reasoning_effort: 'xhigh' }),
      }));
      await runTurn(session, 'codex-fixes-effort-1');
      assert.equal(lastParams(sentRequests(harness.sessions), 'turn/start').effort, 'xhigh');

      await applySelection(session, 'reasoning_effort', 'codex-default');
      const events = await runTurn(session, 'codex-fixes-effort-2');
      const turnStart = lastParams(sentRequests(harness.sessions), 'turn/start');
      assert.deepEqual([turnStart.model, turnStart.effort], [undefined, undefined]);
      assert.deepEqual(warnings(events), [[
        'codex_default_not_restored',
        `Codex's own reasoning effort for this thread is unknown, so the thread keeps ${kept} until another value is chosen.`,
      ]]);
      await session.close({ reason: 'other' });
    });
  }
});
