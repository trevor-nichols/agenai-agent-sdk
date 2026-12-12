import assert from 'node:assert/strict';
import test from 'node:test';

import { type AgentCollaborationNode } from '@agen-ai/agent-protocol';

import { codexSessionInput } from './support/codexHarness.js';
import { replay } from './support/credentialDifferential.js';
import { AFTER, BEFORE, LATE, NATIVE, approval, command, laterNamed, ofType } from './support/credentialLateNamed.js';
import { withPlantingInstance } from './support/displayPlanting.js';
import { AT, piece, playTurns, scriptedTurn, snapshots } from './support/displayScriptedTurns.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { turnCompleted } from './support/subagentTurn.js';

import { CHILD, collab, child, FIRST_OPTION, collaborationNodes, inspectNode, startCachedTurn, readCachedEvents, publishedCollaboration } from './support/cachedCredentialCollaboration.js';

test('late learning leaves the published collaboration observation intact and the session usable', async (t) => {
  const cases = [
    { label: 'terminal progress between turns', during: false, status: 'completed', completesChild: false },
    { label: 'terminal outcome between turns', during: false, status: 'errored', completesChild: false },
    { label: 'the reader already waiting for an approval', during: true, status: 'completed', completesChild: false },
    { label: 'the next native completion after an approval', during: true, status: 'running', completesChild: true },
  ] as const;
  for (const { label, during, status, completesChild } of cases) await t.test(label, async () => {
    const withApproval = publishedCollaboration('Worker');
    const terminal = turnCompleted(AT.threadId, AT.turnId);
    const wait = collab('wait-cached', 'wait', { [CHILD]: { status, message: `Done ${LATE}` } });
    const childStart = child('item/started', { item: command('child-command', 'date') });
    const childEnd = turnCompleted(CHILD, 'turn-child-cached');
    const before = [
      ...withApproval.beforeApproval.slice(0, 2),
      collab('spawn-cached', 'spawnAgent', { [CHILD]: { status: 'running' } }, { prompt: 'Run the checks.' }),
      wait,
    ];
    const source = during
      ? { ...withApproval,
        beforeApproval: [...before, ...(completesChild ? [childStart] : []), withApproval.beforeApproval.at(-1)!],
        afterApproval: completesChild ? [childEnd, terminal] : [terminal] }
      : { ...withApproval, approval: undefined, beforeApproval: [...before, terminal], afterApproval: [] };
    let now = Date.parse('2026-11-21T00:00:00Z');
    const instance = laterNamed({ turnsByPrompt: { progress: source, next: scriptedTurn([]) }, now: () => new Date(now) });
    await withPlantingInstance(instance.input, async (codex) => {
      const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
      try {
        const execution = startCachedTurn(session, 'progress');
        const initial = await readCachedEvents(execution.outputs);
        const previous = collaborationNodes(initial).at(-1)!;
        assert.equal(previous.progress, `Done ${LATE}`);
        if (status === 'errored') {
          assert.equal(previous.outcome?.kind, 'failed');
          assert.equal(previous.outcome.error.message, `Done ${LATE}`);
        }
        let beforeNode: AgentCollaborationNode | undefined;
        const waiting = during ? readCachedEvents(execution.outputs, async (event) => {
          if (event.type === 'item.completed' && event.providerRefs?.conversationId === CHILD) {
            beforeNode = await inspectNode(session, previous);
          }
        }) : undefined;
        void waiting?.catch(() => {});
        now += 60 * 60 * 1000;
        await instance.learn(codex, 'configuration');
        const inspected = await inspectNode(session, previous);
        const diagnostics = codex.callbacks.filter((entry) =>
          (entry as { collaborationId?: string } | null)?.collaborationId === previous.collaborationId);
        const fields = status === 'errored' ? ['progress', 'outcome.error.message'] : ['progress'];
        let latest = previous;
        if (during) {
          const opened = initial.find((event) => event.type === 'request.opened');
          assert.ok(opened);
          await execution.resolveRequest({ resolution: FIRST_OPTION(opened.payload.request) });
          const settled = await settleWithin(waiting!, 'the turn after the approval');
          assert.equal(settled.at(-1)?.type, 'turn.completed');
          const nodes = collaborationNodes(settled);
          if (completesChild) {
            const completion = nodes[0];
            assert.deepEqual(nodes.map((node) => [node.status, node.progress]), [['completed', 'Done [REDACTED]']]);
            assert.deepEqual(beforeNode, previous);
            const itemEnd = settled.findIndex((event) => event.type === 'item.completed' && event.providerRefs?.conversationId === CHILD);
            assert.ok(itemEnd >= 0 && itemEnd < settled.findIndex((event) => event.type === 'collaboration.updated'));
            const warnings = settled.filter((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_collaboration_observation_credential_learned');
            assert.equal(warnings.length, 1);
            assert.ok(warnings[0]?.type === 'runtime.warning' && warnings[0].payload.context?.operation === 'progress');
            assert.ok(!JSON.stringify(warnings).includes(LATE));
            assert.ok(completion && Date.parse(completion.updatedAt) > Date.parse(previous.updatedAt));
            latest = completion;
          } else assert.deepEqual(nodes, []);
        } else assert.equal(initial.at(-1)?.type, 'turn.completed');
        const next = await readCachedEvents(startCachedTurn(session, 'next').outputs);
        assert.equal(next.at(-1)?.type, 'turn.completed');
        assert.deepEqual(inspected, previous);
        assert.deepEqual(await inspectNode(session, previous), latest);
        assert.deepEqual(diagnostics, fields.map((field) => ({
          reasonCode: 'codex_collaboration_observation_credential_learned', collaborationId: previous.collaborationId,
          field, exitCode: null, signal: null, stderrBytes: 0,
        })));
      } finally {
        await session.close({ reason: 'other' });
      }
    });
  });
});

test('later native observations retain the first published child outcome after credential learning', async (t) => {
  const cases = [
    { label: 'failed wait before an approval', timing: 'approval', status: 'errored', value: LATE },
    { label: 'failed wait between turns without inspection', timing: 'between', status: 'errored', value: LATE },
    { label: 'failed wait inspected between turns', timing: 'inspect', status: 'errored', value: LATE },
    { label: 'failed child turn followed by a native close', timing: 'approval', status: 'turn error', value: LATE },
    { label: 'ordinary failed message', timing: 'approval', status: 'errored', value: 'late-plain-ordinary-01234567890' },
    { label: 'completed wait', timing: 'approval', status: 'completed', value: LATE },
  ] as const;
  for (const { label, timing, status, value } of cases) await t.test(label, async () => {
    const message = `Failed ${value}`;
    const failure = status === 'turn error' ? child('turn/completed', {
      turn: { id: 'turn-child-cached', items: [], status: 'failed', error: { message } },
    }) : collab('wait-failed', 'wait', { [CHILD]: { status, message } });
    const initial = [collab('spawn-failed', 'spawnAgent', { [CHILD]: { status: 'running' } }, { prompt: 'Run the checks.' }), failure];
    const close = collab('close-failed', 'closeAgent', { [CHILD]: { status: 'shutdown' } });
    const terminal = turnCompleted(AT.threadId, AT.turnId);
    const during = timing === 'approval';
    const first = during ? {
      ...scriptedTurn([...initial, piece('item/started', { item: command('command-cached', 'pnpm test') })], false),
      approval: approval('approval-cached', 'command-cached', 'Run the tests?'), afterApproval: [close, terminal],
    } : scriptedTurn(initial);
    let now = Date.parse('2026-11-21T00:00:00Z');
    const instance = laterNamed({ turnsByPrompt: { first, next: scriptedTurn(during ? [] : [close]) }, now: () => new Date(now) });
    await withPlantingInstance(instance.input, async (codex) => {
      const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
      try {
        const execution = startCachedTurn(session, 'first');
        const before = await readCachedEvents(execution.outputs);
        const published = collaborationNodes(before).at(-1)!;
        assert.equal(published.progress, message);
        if (status === 'completed') assert.deepEqual(published.outcome, { kind: 'completed' });
        else {
          assert.equal(published.outcome?.kind, 'failed');
          assert.equal(published.outcome.error.message, message);
        }

        now += 60 * 60 * 1000;
        await instance.learn(codex, 'configuration');
        if (timing === 'inspect') assert.deepEqual(await inspectNode(session, published), published);
        if (during) {
          const opened = before.find((event) => event.type === 'request.opened');
          assert.ok(opened);
          await execution.resolveRequest({ resolution: FIRST_OPTION(opened.payload.request) });
        } else assert.equal(before.at(-1)?.type, 'turn.completed');

        const after = await readCachedEvents((during ? execution : startCachedTurn(session, 'next')).outputs);
        assert.equal(after.at(-1)?.type, 'turn.completed');
        const nodes = collaborationNodes(after);
        assert.equal(nodes.length, 1);
        const observed = nodes[0]!;
        assert.equal(observed.collaborationId, published.collaborationId);
        assert.equal(observed.status, published.status);
        assert.deepEqual(observed.outcome, published.outcome);
        assert.equal(observed.terminalAt, published.terminalAt);
        assert.equal(observed.closedAt, observed.updatedAt);
        assert.ok(Date.parse(observed.updatedAt) > Date.parse(published.updatedAt));
        assert.equal(observed.progress, value === LATE ? 'Failed [REDACTED]' : message);

        const fields = value !== LATE ? [] : status === 'completed' ? ['progress'] : ['progress', 'outcome.error.message'];
        const warnings = after.filter((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_collaboration_observation_credential_learned');
        assert.deepEqual(warnings.map((event) => event.type === 'runtime.warning' ? event.payload.context?.operation : undefined), fields);
        assert.ok(!JSON.stringify(warnings).includes(LATE));
        const diagnostics = codex.callbacks.filter((entry) =>
          (entry as { collaborationId?: string } | null)?.collaborationId === published.collaborationId);
        assert.deepEqual(diagnostics, fields.map((field) => ({
          reasonCode: 'codex_collaboration_observation_credential_learned', collaborationId: published.collaborationId,
          field, exitCode: null, signal: null, stderrBytes: 0,
        })));
        if (during) assert.equal((await readCachedEvents(startCachedTurn(session, 'next').outputs)).at(-1)?.type, 'turn.completed');
      } finally {
        await session.close({ reason: 'other' });
      }
    });
  });
});

test("a subagent's item carried into the parent's next turn is announced there against a credential learned between the turns", async () => {
  const first = scriptedTurn([
    collab('spawn-carried', 'spawnAgent', { [CHILD]: { status: 'running' } }, { prompt: 'Look around.' }),
    child('item/started', { item: command('command-carried', NATIVE) }),
  ]);
  const second = { ...scriptedTurn([], false), approval: { ...approval('approval-carried', 'command-carried', 'Run it?'),
    params: { threadId: CHILD, turnId: 'turn-child-cached', itemId: 'command-carried', reason: 'Run it?', availableDecisions: ['accept', 'decline'] } } };
  const instance = laterNamed({ turnsByPrompt: { first, second } });
  const run = await replay(instance.input, (codex) => playTurns(codex, ['first', 'second'], () => instance.learn(codex)));

  const [opened, carried] = run.published as unknown[][];
  assert.deepEqual(snapshots(ofType(opened!, 'item.started'), 'deploy'), [BEFORE]);
  assert.deepEqual(snapshots(ofType(carried!, 'item.updated'), 'deploy'), [AFTER]);
  assert.equal(ofType(carried!, 'request.opened').length, 1);
});
