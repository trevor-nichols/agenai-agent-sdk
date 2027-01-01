// ------------------------------------------------------------------------------------------------
//                registry.ts - Exercise the installed validated adapter without Agent Host
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import type { ControlApproval, ControlledProvider, ControlOptions } from '@agen-ai/provider-kit';

import type { HostExample } from '../examples/native-controls/host.js';

export async function runDirect<P extends string, M, S, F extends string>(
  input: HostExample<P, S, F>,
  create: (readApproval: ControlOptions<P>['readApproval']) => ControlledProvider<P, M, S, F>,
  selection: NoInfer<S>,
  requireBeforeInput: readonly NoInfer<F>[],
  driverConfiguration: Record<string, string> = {},
) {
  const { instanceId, sessionId, workingDirectory } = input;
  const expectedScope = { instanceId, sessionId, workingDirectory };
  let approval: ControlApproval<P> | null = null;
  let approvedReads = 0;
  const provider = create(scope => {
    assert.deepEqual(scope, expectedScope);
    if (approval) approvedReads++;
    return approval;
  });
  const registry = await createAgentProviderRegistry({
    drivers: [provider.driver],
    definitions: [{ instanceId, providerKey: provider.driver.providerKey, driverConfiguration }],
  });

  async function run() {
    const discovery = await provider.discover({ instanceId, workingDirectory });
    assert.equal(discovery.kind, 'available');
    const prepared = provider.prepare({
      discovery, sessionId, selection, requireBeforeInput, expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(prepared.kind, 'ready');
    const { launch } = prepared;
    assert.deepEqual(launch.proposal.selection, selection);
    assert.equal(launch.proposal.discoveryRevision, discovery.revision);
    assert.equal(await input.review(launch.proposal), true);
    approval = launch.approval;
    const bindings: string[] = [];
    const session = await registry.requireInstance(instanceId).adapter.createSession({
      sessionId, workingDirectory, configuration: launch.sessionConfiguration,
      onBindingCreated(binding) { bindings.push(binding.conversationId); },
    });
    try {
      const openingReads = approvedReads;
      assert.ok(openingReads > 0);
      assert.deepEqual(bindings, [session.binding.conversationId]);
      const turnId = parseAgentTurnId(randomUUID());
      const turn = session.startTurn({
        turnId, interactionMode: launch.interactionMode, parts: [{ type: 'text', text: input.text }],
      });
      const terminals: string[] = [];
      for await (const output of turn.outputs) {
        await input.handlers.onOutput?.(output);
        if (output.kind !== 'event') continue;
        assert.notEqual(output.event.type, 'request.opened', 'Unexpected request in a noninteractive fixture');
        if (output.event.type === 'turn.completed') {
          assert.equal(output.event.turnId, turnId);
          terminals.push(output.event.payload.outcome);
        }
      }
      assert.deepEqual(terminals, ['completed']);
      assert.ok(approvedReads > openingReads);
      const beforeClose = launch.receipt();
      assert.equal(beforeClose.ids.sessionId, session.binding.conversationId);
      assert.equal(beforeClose.observations.filter(entry => entry.kind === 'dispatch').length, 1);
      assert.equal(beforeClose.observations.filter(entry => entry.kind === 'settle').length, 1);
      return { beforeClose, receipt: launch.receipt, outcome: terminals[0]! };
    } finally { assert.equal(await session.close({ reason: 'shutdown' }), undefined); }
  }

  const { beforeClose, receipt, outcome } = await run().finally(async () => {
    approval = null;
    assert.equal(await registry.dispose(), undefined);
  });
  await input.record(receipt());
  return { beforeClose, outcome, cleanupErrors: [] };
}
