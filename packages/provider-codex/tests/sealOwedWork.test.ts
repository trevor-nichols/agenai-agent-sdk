// ------------------------------------------------------------------------------------------------
//                sealOwedWork.test.ts - A disposal that failed to release a session home leaves admission open, its seal included - Dependencies: sessionModelCodex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentProviderConversationId, parseAgentTurnId } from '@agen-ai/agent-protocol';

import { codexSessionInput } from './support/codexHarness.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { notRestored } from './support/movedSession.js';
import { settleWithin } from './support/providerExecutionReader.js';
import { createModelCodex, MODEL_THREAD } from './support/sessionModelCodex.js';
import { codexTestConfiguration } from './support/testConfiguration.js';

for (const failures of [1, 2]) {
  test(`after ${failures} whole instance disposal${failures === 1 ? '' : 's'} failed to release a session home, the session's close still reaches Codex again and restores`, async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'codex-sealed-owed-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const world = createModelCodex();
    const reasons: string[] = [];
    let leases = 0;
    let released = 0;
    const harness = await materializeProbedCodexInstance({
      session: () => world.spawn(),
      options: { limits: { requestTimeoutMs: 650, terminationGracePeriodMs: 750, terminationKillWaitMs: 100 },
        onDiagnostic: ({ reasonCode }) => reasons.push(reasonCode),
        async sessionHome() {
          const lease = ++leases;
          return { path: home, async release() {
            if (lease === 1 && ++released <= failures) throw new Error('The session home could not be released.');
          } };
        } },
    });
    try {
      assert.equal(harness.adapter.resumption.kind, 'supported');
      const { sessionId, workingDirectory } = codexSessionInput(harness);
      const session = await harness.adapter.resumption.resumeSession({ sessionId, workingDirectory,
        binding: { conversationId: parseAgentProviderConversationId(MODEL_THREAD) },
        configuration: codexTestConfiguration('sealed-owed', { approval_policy: 'codex-default' }) });
      await applySelection(session, 'approval_policy', 'never');
      await Array.fromAsync(session.startTurn({ turnId: parseAgentTurnId('move-setting'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }] }).outputs);
      // Each whole disposal, its seal included, stops the session's process and fails to release its home.
      for (let attempt = 0; attempt < failures; attempt += 1) {
        await assert.rejects(settleWithin(Promise.resolve(harness.instance.dispose()), 'a failing disposal'), /cleanup|release/u);
      }
      assert.equal(released, failures);
      const outcome = await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the close');
      assert.deepEqual({ outcome, processes: world.processes.length, approval: world.thread().approval, notRestored: notRestored(reasons) },
        { outcome: undefined, processes: 2, approval: 'on-request', notRestored: 0 });
    } finally { await harness.dispose(); }
  });
}
