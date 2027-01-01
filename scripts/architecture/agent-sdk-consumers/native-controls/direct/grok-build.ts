// ------------------------------------------------------------------------------------------------
//                grok-build.ts - One private opening decision, one revoked attempt and Agent Host refusal
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { parseAgentInstanceId, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { parseGrokBuildControlReceipt, type GrokBuildControlReceipt } from '@agen-ai/provider-grok-build';
import { createGrokBuildControlledProvider, type GrokBuildControlledProviderOptions } from '@agen-ai/provider-grok-build/node';

import { runGrokBuildExample } from '../examples/native-controls/grok-build.js';
import { grokFixture } from '../provider-grok-build/controls.js';

type Scenario = 'granted' | 'revoked' | 'standalone';
const text = 'Complete the private opening fixture.';
const model = 'grok-code';
const effort = 'effort-low';

async function fixture(root: string, scenario: Scenario) {
  const home = join(root, scenario);
  const workingDirectory = join(home, 'trial');
  const homePath = join(home, '.grok');
  await mkdir(workingDirectory, { recursive: true });
  await mkdir(homePath);
  const instanceId = parseAgentInstanceId('grok-' + scenario);
  const sessionId = parseAgentSessionId(randomUUID());
  const replies: { result?: unknown; error?: unknown }[] = [];
  const cli = await grokFixture(home, 'cached_token', workingDirectory, { trust: reply => replies.push(reply) });
  let authority = 'approved-account-revision';
  return {
    scope: { instanceId, sessionId, workingDirectory },
    options: {
      homePath, binaryPath: cli.binaryPath, processFactory: cli.processFactory, credentials: 'harness-login',
      clientInfo: { name: 'example', version: '1.0.0' }, env: { HOME: home },
      readAuthority: id => id === instanceId ? authority : null,
    } satisfies Omit<GrokBuildControlledProviderOptions, 'version' | 'readApproval'>,
    revoke() { authority = 'changed-account-revision'; },
    verify(receipt: GrokBuildControlReceipt) {
      const json = JSON.stringify(receipt);
      for (const value of [root, text, authority, '_x.ai/folder_trust/request']) assert.equal(json.includes(value), false);
      const final = parseGrokBuildControlReceipt(JSON.parse(json));
      assert.equal(cli.opened.length, 2);
      assert.notEqual(cli.opened[0], cli.opened[1]);
      assert.deepEqual(cli.closed, cli.opened);
      assert.equal(cli.terminations.length, 2);
      assert.equal(replies.length, 1);
      if (scenario === 'standalone') {
        assert.deepEqual(replies[0]?.error, { code: -32800, message: 'Request cancelled' });
      } else assert.deepEqual(replies[0]?.result, { outcome: 'trust' });
      const prompts = cli.received.filter(frame => frame.method === 'session/prompt');
      assert.equal(final.cleanup, 'confirmed');
      if (scenario === 'granted') {
        assert.equal(prompts.length, 1);
        assert.equal(final.send, 'settled');
        assert.equal(final.terminal, 'completed');
        assert.equal(final.invalidation, undefined);
        assert.equal(final.ids.requestId, prompts[0]?.id);
        assert.equal(final.ids.sessionId, cli.opened[1]);
      } else {
        assert.equal(prompts.length, 0);
        assert.equal(final.send, 'refused');
        assert.equal(final.refusal?.phase, scenario === 'standalone' ? 'open' : 'send');
        assert.equal(final.terminal, undefined);
        assert.deepEqual(final.ids, { sessionId: cli.opened[1] });
      }
    },
  };
}

async function direct(root: string, scenario: 'granted' | 'revoked') {
  const peer = await fixture(root, scenario);
  const { instanceId, sessionId, workingDirectory } = peer.scope;
  let approval: ReturnType<GrokBuildControlledProviderOptions['readApproval']> = null;
  let approvedReads = 0;
  const provider = createGrokBuildControlledProvider({
    ...peer.options, version: 1,
    readApproval(scope) {
      assert.deepEqual(scope, peer.scope);
      if (approval) approvedReads++;
      return approval;
    },
  });
  const registry = await createAgentProviderRegistry({
    drivers: [provider.driver], definitions: [{ instanceId, providerKey: provider.driver.providerKey, driverConfiguration: {} }],
  });
  async function run() {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    assert.equal(discovery.kind, 'available');
    const selection = { reservationId: randomUUID(), model, effort };
    const result = provider.prepare({
      discovery, sessionId, selection, requireBeforeInput: ['reservationId', 'model', 'effort', 'samplingModel'],
      expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    assert.equal(launch.proposal.discoveryRevision, discovery.revision);
    assert.deepEqual(launch.proposal.scope, peer.scope);
    assert.deepEqual(launch.proposal.selection, selection);
    approval = launch.approval;

    const bindings: string[] = [];
    const answers: string[] = [];
    const session = await registry.requireInstance(instanceId).adapter.createSession({
      sessionId, workingDirectory, configuration: launch.sessionConfiguration,
      onBindingCreated(binding) { bindings.push(binding.conversationId); },
      interactions: {
        limits: { requestTimeoutMs: 5_000 },
        async onRequest({ request, respond, terminal }) {
          // Explicitly authorize only this synthetic peer's persistent workspace grant.
          assert.equal(request.kind, 'decision');
          assert.equal(request.sessionId, sessionId);
          assert.deepEqual(request.target, { kind: 'workspace', path: workingDirectory });
          const trust = request.choices.find(choice => choice.choiceId === 'trust');
          assert.ok(trust && trust.consequence.kind === 'grant');
          assert.equal(trust.consequence.persistence.duration, 'persistent');
          assert.equal(trust.consequence.persistence.mayAffectOtherSessions, true);
          const answer = await respond({ kind: 'decision', choiceId: trust.choiceId });
          assert.equal(answer.status, 'delivered');
          answers.push((await terminal).kind);
        },
      },
    });
    try {
      const openingReads = approvedReads;
      assert.ok(openingReads > 0);
      assert.deepEqual(answers, ['answered']);
      assert.deepEqual(bindings, [selection.reservationId]);
      assert.equal(session.binding.conversationId, selection.reservationId);
      const turnId = parseAgentTurnId('scripted-turn');
      // The validated adapter starts the native execution on the reader's first pull.
      const turn = session.startTurn({ turnId, interactionMode: launch.interactionMode, parts: [{ type: 'text', text }] });
      const terminals: string[] = [];
      async function drain() {
        for await (const output of turn.outputs) {
          if (output.kind !== 'event') continue;
          if (output.event.type === 'turn.completed') {
            assert.equal(output.event.turnId, turnId);
            terminals.push(output.event.payload.outcome);
          }
        }
      }
      if (scenario === 'revoked') {
        peer.revoke();
        await assert.rejects(drain(), { reason: { code: 'stale', phase: 'send', action: 'rediscover' } });
        assert.deepEqual(terminals, []);
        assert.equal(launch.receipt().refusal?.code, 'stale');
      } else {
        await drain();
        assert.deepEqual(terminals, ['completed']);
        assert.equal(launch.receipt().ids.turnId, 'agenai-turn-' + turnId);
        assert.equal(launch.receipt().observations.filter(entry => entry.kind === 'dispatch').length, 1);
        assert.equal(launch.receipt().observations.filter(entry => entry.kind === 'settle').length, 1);
      }
      assert.ok(approvedReads > openingReads);
      return { beforeClose: launch.receipt(), receipt: launch.receipt };
    } finally { assert.equal(await session.close({ reason: 'shutdown' }), undefined); }
  }
  const { beforeClose, receipt } = await run().finally(async () => {
    approval = null;
    assert.equal(await registry.dispose(), undefined);
  });
  assert.equal(beforeClose.cleanup, 'pending');
  assert.deepEqual(beforeClose.ids, receipt().ids);
  assert.equal(beforeClose.send, receipt().send);
  peer.verify(receipt());
}

async function standalone(root: string) {
  const peer = await fixture(root, 'standalone');
  const receipts: GrokBuildControlReceipt[] = [];
  // Agent Host cannot service this opening request. A turn handler is deliberately insufficient.
  let requests = 0;
  await assert.rejects(runGrokBuildExample({
    ...peer.scope, options: peer.options, text, model, effortId: effort,
    handlers: { async onRequest() { requests++; return null; } },
    async review(proposal) { assert.deepEqual(proposal.scope, peer.scope); return true; },
    record(receipt) { receipts.push(receipt); },
  }));
  assert.equal(requests, 0);
  assert.equal(receipts.length, 1);
  peer.verify(receipts[0]!);
}

export async function verifyGrokOpening(root: string) {
  await direct(root, 'granted');
  await direct(root, 'revoked');
  await standalone(root);
}
