// ------------------------------------------------------------------------------------------------
//                openingCleanup.test.ts - A failed opening releases Codex or throws a retryable cleanup error - Dependencies: codexHarness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AgentProviderSessionCleanupError } from '@agen-ai/agent-runtime';

import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';

/** A session process whose `thread/start` fails and which ignores the end of its input and signals until `release()`. */
function stubbornProcess(): { codex: ScriptedCodexProcess; release: () => void } {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', error: { code: -32603, message: 'Codex could not start the thread.' } },
  ] as CodexAppServerInboundMessage[]);
  return { codex, release: codex.ignoreShutdown() };
}

test('a failed opening whose Codex process outlives its kill throws a cleanup error whose retry closes it', async (t) => {
  const { codex, release } = stubbornProcess();
  const harness = await createCodexTestInstance({
    processes: [codex], options: { limits: { terminationGracePeriodMs: 5, terminationKillWaitMs: 5 } },
  });
  t.after(() => harness.dispose());

  const failure = await Promise.resolve(harness.adapter.createSession(codexSessionInput(harness))).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof AgentProviderSessionCleanupError, 'the opening reports that native cleanup remains');
  assert.equal(codex.killed(), false);

  release();
  await failure.retryCleanup();
  assert.equal(codex.killed(), true);
});

test('a failed opening that closes its Codex process throws its own failure', async (t) => {
  const codex = createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: {} },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', error: { code: -32603, message: 'Codex could not start the thread.' } },
  ] as CodexAppServerInboundMessage[]);
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());

  const failure = await Promise.resolve(harness.adapter.createSession(codexSessionInput(harness))).then(() => null, (error: unknown) => error);
  assert.ok(failure instanceof Error && !(failure instanceof AgentProviderSessionCleanupError));
  assert.equal(codex.killed(), true);
});
