// ------------------------------------------------------------------------------------------------
//                sessionBranch.test.ts - Grok's native fork through the public runtime
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { readGrokBuildFixture, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import { createGrokBuildAdapterHarness, grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';

interface ForkRecording {
  readonly sessionInfo: GrokBuildJson[];
  readonly fork: { readonly params: GrokBuildJson; readonly result: GrokBuildJson };
  readonly load: GrokBuildJson;
}

const recorded = (cwd: string): ForkRecording => readGrokBuildFixture('v1.0.89/session-fork.json', cwd);

for (const outcome of ['native fork', 'committed max_tokens', 'method-not-found', 'wrong parent', 'unconfirmed index'] as const) {
  test(`Grok through-turn branch handles ${outcome}`, async (t) => {
    let position = 0;
    let workspace = '';
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      // The adapter calls the method on the installed peer even when its reported version changes.
      version: outcome === 'native fork' ? '1.0.99' : '1.0.89',
      script: {
        sessionNew: { sessionId: 'fork-parent' },
        onRequest(message): GrokBuildJson | undefined {
          const fixture = recorded(workspace);
          if (message.method === '_x.ai/session/info') return fixture.sessionInfo[position];
          if (message.method === '_x.ai/session/fork' && outcome !== 'method-not-found') {
            assert.deepEqual(message.params, fixture.fork.params);
            return outcome === 'wrong parent' ? { ...fixture.fork.result as object, parentSessionId: 'different-parent' } as GrokBuildJson : fixture.fork.result;
          }
        },
        async onPrompt(turn) {
          position += outcome === 'unconfirmed index' ? 2 : 1;
          return { stopReason: outcome === 'committed max_tokens' ? 'max_tokens' : 'end_turn',
            _meta: { promptId: turn.promptId } };
        },
      },
    });
    t.after(harness.cleanup);
    workspace = harness.workspaceRoot;
    const instance = await harness.instance;
    const branching = instance.adapter.branching;
    assert.equal(branching.kind, 'through_turn');
    const parent = await harness.createSession();
    const firstTurn = grokBuildTurnCommand();
    const consume = (turnId: typeof firstTurn.turnId) =>
      Array.fromAsync(parent.startTurn({ ...firstTurn, turnId }).outputs);
    const first = await consume(firstTurn.turnId);
    const completion = first.find((output) => output.kind === 'event' && output.event.type === 'turn.completed');
    const historyAnchor = completion?.kind === 'event' ? completion.event.providerRefs?.historyAnchor : undefined;
    if (outcome === 'unconfirmed index') {
      assert.ok(completion?.kind === 'event' && completion.event.type === 'turn.completed' && completion.event.payload.outcome === 'completed');
      assert.equal(historyAnchor, undefined);
      assert.equal(harness.peer.received.some(({ method }) => method === '_x.ai/session/fork'), false);
      return;
    }
    assert.ok(historyAnchor);
    await consume(parseAgentTurnId('second-fork-turn'));
    const workingDirectory = join(workspace, 'child-workspace');
    await mkdir(workingDirectory);
    const context = { ...grokBuildSessionContext(undefined, workingDirectory),
      sessionId: parseAgentSessionId('grok-fork-target'),
      source: { sessionId: grokBuildSessionContext().sessionId, binding: parent.binding, throughTurn: { turnId: firstTurn.turnId, historyAnchor } },
      onBindingCreated(binding: typeof parent.binding) { bindings.push(binding.conversationId); },
    };
    const bindings: string[] = [];
    if (outcome === 'method-not-found' || outcome === 'wrong parent') {
      await assert.rejects(async () => branching.branchSession(context), {
        reasonCode: outcome === 'method-not-found' ? 'grok_build_fork_unsupported' : 'grok_build_fork_binding_invalid',
      });
      assert.deepEqual(bindings, []);
      assert.equal(harness.peer.received.some(({ method }) => method === 'session/load'), false);
      return;
    }
    await assert.rejects(async () => branching.branchSession({
      ...context, source: { ...context.source, throughTurn: { turnId: parseAgentTurnId('second-fork-turn'), historyAnchor } },
    }), { reasonCode: 'grok_build_fork_anchor_invalid' });
    const child = await branching.branchSession(context);
    assert.notEqual(child.binding.conversationId, parent.binding.conversationId);
    assert.deepEqual(bindings, ['fork-child']);
    const calls = harness.peer.received.filter(({ method }) => method === '_x.ai/session/fork' || method === 'session/load');
    const fixture = recorded(workspace);
    assert.deepEqual(calls.map(({ method, params }) => [method, params]),
      [['_x.ai/session/fork', fixture.fork.params], ['session/load', fixture.load]]);
    await child.close({ reason: 'idle' });
  });
}

for (const privatePath of [false, true]) {
  test(privatePath ? 'a credential-bearing Grok workspace forks with an opaque anchor'
    : 'a confirmed turn in a hashed Grok workspace bucket forks into a different workspace',
  (t) => forkStoredWorkspace(t, privatePath));
}

async function forkStoredWorkspace(t: TestContext, privatePath: boolean) {
  const key = 'fixture-private-workspace-key';
  const sourceSessionId = 'grok-long-path-source';
  let position = 0;
  let sourceCwd = '';
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    ...(privatePath ? { provider: { credentials: { apiKey: key } } } : {}),
    script: {
      sessionNew: { sessionId: sourceSessionId },
      onRequest(message): GrokBuildJson | undefined {
        if (message.method === '_x.ai/session/info') return { sessionId: sourceSessionId, cwd: sourceCwd, turnIndex: position };
        if (message.method === '_x.ai/session/fork') {
          const { newCwd } = message.params as { newCwd: string };
          assert.deepEqual(message.params, { sourceSessionId, sourceCwd, newCwd, targetPromptIndex: 0 });
          return { newSessionId: 'grok-long-path-child', parentSessionId: sourceSessionId, newCwd };
        }
      },
      async onPrompt() { position += 1; return { stopReason: 'end_turn' }; },
    },
  });
  t.after(harness.cleanup);
  const root = dirname(harness.workspaceRoot);
  sourceCwd = privatePath ? join(root, `workspace-${key}`)
    : join(root, 'x'.repeat(200), 'y'.repeat(200), 'z'.repeat(100));
  const target = join(root, 'child-workspace');
  const storage = join(root, '.grok', 'sessions', 'native-hashed-bucket', sourceSessionId);
  await Promise.all([mkdir(sourceCwd, { recursive: true }), mkdir(target), mkdir(storage, { recursive: true })]);
  await writeFile(join(storage, 'summary.json'), JSON.stringify({ info: { id: sourceSessionId, cwd: sourceCwd } }));
  const { adapter } = await harness.instance;
  const context = grokBuildSessionContext(undefined, sourceCwd);
  const parent = await adapter.createSession({ ...context, onBindingCreated() {} });
  t.after(() => parent.close({ reason: 'idle' }));
  const turn = grokBuildTurnCommand();
  const outputs = await Array.fromAsync(parent.startTurn(turn).outputs);
  const terminal = outputs.find((output) => output.kind === 'event' && output.event.type === 'turn.completed');
  const historyAnchor = terminal?.kind === 'event' ? terminal.event.providerRefs?.historyAnchor : undefined;
  assert.match(historyAnchor ?? '', /^grok-fork-v1:0:[\w-]{43}$/u);
  assert.ok(historyAnchor);
  if (privatePath) {
    assert.ok(!JSON.stringify(outputs).includes(key));
    const guessedScope = createHash('sha256').update(JSON.stringify([sourceSessionId, turn.turnId, 0, sourceCwd])).digest('base64url');
    assert.notEqual(historyAnchor, `grok-fork-v1:0:${guessedScope}`);
  }
  assert.equal(adapter.branching.kind, 'through_turn');
  const child = await adapter.branching.branchSession({
    ...grokBuildSessionContext(undefined, target), sessionId: parseAgentSessionId('grok-long-path-target'),
    onBindingCreated() {},
    source: { sessionId: context.sessionId, binding: parent.binding, throughTurn: { turnId: turn.turnId, historyAnchor } },
  });
  assert.equal(child.binding.conversationId, 'grok-long-path-child');
  await child.close({ reason: 'idle' });
}
