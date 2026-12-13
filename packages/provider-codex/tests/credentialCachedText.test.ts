// ------------------------------------------------------------------------------------------------
//                credentialCachedText.test.ts - Text the provider keeps and publishes again is judged against the credentials known then - Dependencies: credentialLateNamed, credentialDifferentialSurfaces
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { BEFORE, LATE, approval, command, laterNamed } from './support/credentialLateNamed.js';
import { PLANTED_CREDENTIALS, withPlantingInstance } from './support/displayPlanting.js';
import { AT, configRead, piece, scriptedTurn } from './support/displayScriptedTurns.js';
import { playTurn } from './support/plantedTurns.js';
import { turnCompleted } from './support/subagentTurn.js';

import { CHILD, collab, FIRST_OPTION, collaborationNodes, inspectNode, publishedCollaboration } from './support/cachedCredentialCollaboration.js';

test('a credential learned mid-turn leaves the first-published collaboration identity and warns without native text', async () => {
  const title = `Worker ${LATE}`;
  const base = publishedCollaboration(title);
  const turn = {
    ...base,
    afterApproval: [
      collab(`wait-${PLANTED_CREDENTIALS.codexApiKey}`, 'wait', { [CHILD]: { status: 'completed', message: `Done ${LATE}` } }),
      ...base.afterApproval.slice(1),
    ],
  };
  const instance = laterNamed({ turnsByPrompt: { cached: turn } });
  await withPlantingInstance(instance.input, async (codex) => {
    const run = await playTurn(codex, 'cached', FIRST_OPTION, () => instance.learn(codex));
    const nodes = run.events.flatMap((event) => event.type === 'collaboration.updated' ? [event.payload.node] : []);
    assert.deepEqual([nodes[0]?.title, nodes[0]?.objective], [title, BEFORE]);
    assert.equal(run.failure, undefined);
    assert.deepEqual(nodes.map((node) => [node.title, node.objective, node.status]), [
      [title, BEFORE, 'running'], [title, BEFORE, 'completed'],
    ]);
    assert.equal(nodes[1]?.progress, 'Done [REDACTED]');
    const warnings = run.events.filter((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_collaboration_identity_credential_learned');
    assert.deepEqual(warnings.map((event) => event.type === 'runtime.warning' ? event.payload.context?.operation : undefined), ['title', 'objective']);
    const notices = run.published.flatMap((value) => {
      const output = value as Partial<import('@agen-ai/agent-runtime').AgentProviderEventOutput> | null;
      return output?.event?.type === 'runtime.warning' && output.event.payload.code === 'codex_collaboration_identity_credential_learned'
        ? [output] : [];
    });
    assert.deepEqual(notices.map((notice) => notice.evidence?.data), ['title', 'objective'].map((field) => ({
      collaborationId: nodes[0]!.collaborationId, field,
    })));
    const terminal = run.events.findIndex((event) => event.type === 'collaboration.updated' && event.payload.node.status === 'completed');
    const refs = run.events[terminal]?.providerRefs;
    assert.equal(refs?.itemId, `wait-${PLANTED_CREDENTIALS.codexApiKey}`);
    for (const warning of warnings) {
      assert.deepEqual(warning.providerRefs, refs);
      assert.ok(!JSON.stringify(warning).includes(LATE));
      assert.ok(run.events.indexOf(warning) < terminal);
    }
    assert.equal(run.events.at(-1)?.type, 'turn.completed');
  });
});

test('collaboration inspect returns the same immutable identity with and without late credential learning', async () => {
  for (const learn of [false, true]) {
    const turn = publishedCollaboration(`Worker ${LATE}`);
    const instance = laterNamed({ turnsByPrompt: { cached: turn } });
    await withPlantingInstance(instance.input, async (codex) => {
      const run = await playTurn(codex, 'cached', FIRST_OPTION, learn ? () => instance.learn(codex) : undefined,
        (session, events) => inspectNode(session, collaborationNodes(events)[0]!));
      assert.equal(run.failure, undefined, `inspect after learning=${learn}`);
      assert.deepEqual(run.published.at(-1), collaborationNodes(run.events).at(-1));
    });
  }
});

test('learning after the node and turn end immediately reports affected identity fields', async () => {
  const instance = laterNamed({ turnsByPrompt: { cached: publishedCollaboration(`Worker ${LATE}`, 'Done.') } });
  await withPlantingInstance(instance.input, async (codex) => {
    const run = await playTurn(codex, 'cached', FIRST_OPTION, undefined, async (session, events) => {
      assert.equal(events.at(-1)?.type, 'turn.completed');
      const last = collaborationNodes(events).at(-1)!;
      await instance.learn(codex);
      await instance.learn(codex);
      const diagnostics = codex.callbacks.filter((entry) =>
        (entry as { reasonCode?: string } | null)?.reasonCode === 'codex_collaboration_identity_credential_learned');
      assert.deepEqual(diagnostics, ['title', 'objective'].map((field) => ({
        reasonCode: 'codex_collaboration_identity_credential_learned', collaborationId: last.collaborationId,
        field, exitCode: null, signal: null, stderrBytes: 0,
      })));
      return inspectNode(session, last);
    });
    assert.equal(run.failure, undefined);
    assert.deepEqual(run.published.at(-1), collaborationNodes(run.events).at(-1));
  });
});
test('successive refreshes report each new credential for a collaboration field once', async () => {
  const later = 'another-late-synthetic-0123456789';
  const title = `Worker ${LATE} ${later}`;
  let named = 0;
  let now = Date.parse('2026-11-21T00:00:00Z');
  await withPlantingInstance({
    turnsByPrompt: { cached: publishedCollaboration(title, 'Done.') },
    env: { FIRST_KEY: LATE, SECOND_KEY: later },
    now: () => new Date(now),
    answers: { 'config/read': configRead(() => ({ model_providers: Object.fromEntries(
      ['FIRST_KEY', 'SECOND_KEY'].slice(0, named).map((env_key) => [env_key, { name: env_key, env_key }]),
    ) })) },
  }, async (codex) => {
    const observed: string[][] = [];
    const run = await playTurn(codex, 'cached', FIRST_OPTION, async () => {
      const catalog = codex.instance.configuration!;
      for (const count of [1, 2, 2]) {
        named = count;
        now += 3_600_000;
        await catalog.listConfiguration();
        observed.push(codex.callbacks.flatMap((entry) => {
          const notice = entry as { collaborationId?: string; field?: string } | null;
          return notice?.collaborationId && notice.field ? [notice.field] : [];
        }));
      }
    }, (session, events) => inspectNode(session, collaborationNodes(events).at(-1)!));
    assert.equal(run.failure, undefined);
    assert.deepEqual(observed, [['title', 'objective'], ['title', 'objective', 'title'], ['title', 'objective', 'title']]);
    const warnings = run.events.flatMap((event) => event.type === 'runtime.warning'
      && event.payload.code === 'codex_collaboration_identity_credential_learned' ? [event] : []);
    assert.deepEqual(warnings.map(({ payload }) => payload.context?.operation), ['title', 'objective', 'title']);
    assert.ok(warnings.every((event) => !JSON.stringify(event).includes(LATE) && !JSON.stringify(event).includes(later)));
    assert.deepEqual(run.published.at(-1), collaborationNodes(run.events).at(-1));
  });
});

test('a first-published collaboration identity fits raw cached text after late learning', async (t) => {
  const cases = [
    { secret: 'tv0000', route: 'proxy', titleSize: 197, objectiveSize: 40 },
    { secret: 'tv-00000', route: 'model', titleSize: 199, objectiveSize: 40 },
    { secret: 'tv-00000', route: 'model', titleSize: 200, objectiveSize: 40 },
    { secret: 'tv0000', route: 'proxy', titleSize: 40, objectiveSize: 3_997 },
  ] as const;
  for (const { secret, route, titleSize, objectiveSize } of cases) {
    await t.test(`${route} route, title ${titleSize}, objective ${objectiveSize}`, async () => {
      const title = `Worker ${secret} `.padEnd(titleSize, 'w');
      const objective = `Nested work ${secret} `.padEnd(objectiveSize, 'g');
      const nested = 'thread-nested-cached';
      const turn = {
        ...scriptedTurn([
          piece('thread/started', { threadId: CHILD, thread: { id: CHILD, agentNickname: title } }),
          collab('nested-spawn', 'spawnAgent', { [nested]: { status: 'running' } }, {
            senderThreadId: CHILD, receiverThreadIds: [nested], prompt: objective,
          }),
          piece('item/started', { item: command('command-cached', 'pnpm test') }),
        ], false),
        approval: approval('approval-cached', 'command-cached', 'Run the tests?'),
        afterApproval: [
          collab('spawn-cached', 'spawnAgent', { [CHILD]: { status: 'running' } }, { prompt: 'Main task' }),
          collab('wait-cached', 'wait', { [CHILD]: { status: 'completed' }, [nested]: { status: 'completed' } }),
          turnCompleted(AT.threadId, AT.turnId),
        ],
      };
      const instance = laterNamed({ turnsByPrompt: { cached: turn } }, secret, route);
      await withPlantingInstance(instance.input, async (codex) => {
        const run = await playTurn(codex, 'cached', FIRST_OPTION, () => instance.learn(codex), async (session, events) =>
          Promise.all(collaborationNodes(events).filter((node) => node.status === 'completed').map((node) => inspectNode(session, node))));
        assert.equal(run.failure, undefined);
        const nodes = collaborationNodes(run.events);
        const root = nodes.find((node) => node.parentCollaborationId === undefined);
        const descendant = nodes.find((node) => node.parentCollaborationId === root?.collaborationId && node !== root);
        assert.ok(root && descendant && descendant.parentCollaborationId === root.collaborationId);
        assert.equal(root.title, title.replace(secret, '[REDACTED]').slice(0, 200));
        assert.equal(descendant.objective, objective.replace(secret, '[REDACTED]').slice(0, 4_000));
        assert.ok(nodes.some((node) => node.collaborationId === descendant.collaborationId && node.status === 'completed'));
        assert.deepEqual(run.published.at(-1), nodes.filter((node) => node.status === 'completed'));
        assert.equal(run.events.at(-1)?.type, 'turn.completed');
        assert.ok(!run.events.some((event) => event.type === 'runtime.warning' && event.payload.code === 'codex_collaboration_identity_credential_learned'));
      });
    });
  }
});

test('identity diagnostics contain thrown and rejected callbacks and do not wait for them', async (t) => {
  for (const mode of ['throw', 'reject', 'pending'] as const) await t.test(mode, async () => {
    const observed: string[] = [];
    let now = Date.parse('2026-11-21T00:00:00Z');
    const instance = laterNamed({
      turnsByPrompt: { cached: publishedCollaboration(`Worker ${LATE}`, 'Done.') },
      now: () => new Date(now),
      onDiagnostic(diagnostic) {
        if (!diagnostic.collaborationId) return;
        observed.push(diagnostic.field!);
        const unavailable = new Error('diagnostic observer unavailable');
        if (mode === 'throw') throw unavailable;
        if (mode === 'reject') return Promise.reject(unavailable);
        return new Promise<void>(() => {});
      },
    });
    await withPlantingInstance(instance.input, async (codex) => {
      const run = await playTurn(codex, 'cached', FIRST_OPTION, undefined, async (session, events) => {
        assert.equal(events.at(-1)?.type, 'turn.completed');
        now += 60 * 60 * 1000;
        await instance.learn(codex, 'configuration');
        assert.deepEqual(observed, ['title', 'objective']);
        return inspectNode(session, collaborationNodes(events).at(-1)!);
      });
      assert.equal(run.failure, undefined);
      assert.deepEqual(run.published.at(-1), collaborationNodes(run.events).at(-1));
      await new Promise<void>(setImmediate);
    });
  });
});

test('a late nickname cut drops the separator with the replacement and keeps all fitting text', async () => {
  for (const [length, suffix] of [[190, 'tv0000'], [197, 'tv0000'], [190, 'ab0000']] as const) {
    const ordinary = 'w'.repeat(length);
    const title = `${ordinary} ${suffix}`;
    const turn = publishedCollaboration(title);
    const [started, named, spawned, commandStarted] = turn.beforeApproval;
    const delayed = { ...turn, beforeApproval: [started!, named!, commandStarted!], afterApproval: [spawned!, ...turn.afterApproval] };
    const instance = laterNamed({ turnsByPrompt: { cached: delayed } }, 'tv0000', 'proxy');
    await withPlantingInstance(instance.input, async (codex) => {
      const run = await playTurn(codex, 'cached', FIRST_OPTION, () => instance.learn(codex));
      assert.equal(run.failure, undefined);
      const nodes = collaborationNodes(run.events);
      assert.ok(nodes.length > 0);
      assert.ok(nodes.every((node) => node.title === (suffix === 'tv0000' ? ordinary : title)));
      assert.equal(run.events.at(-1)?.type, 'turn.completed');
    });
  }
});

test('nickname bounds retain ordinary placeholder spelling and diverging credential prefixes', async (t) => {
  for (const [length, suffix, checked] of [[195, '[REDACTED] more', ' [RED'], [196, 'tv00xx', ' tv0']] as const) {
    await t.test(suffix, async () => {
      const prefix = 'w'.repeat(length);
      const turn = publishedCollaboration(`${prefix} ${suffix}`, 'Done.');
      await withPlantingInstance({ extraSecretValues: ['tv0000'], turnsByPrompt: { cached: turn } }, async (codex) => {
        const run = await playTurn(codex, 'cached', FIRST_OPTION);
        assert.equal(run.failure, undefined);
        assert.equal(collaborationNodes(run.events).at(-1)?.title, prefix + checked);
        assert.equal(run.events.at(-1)?.type, 'turn.completed');
      });
    });
  }
});
