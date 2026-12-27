// ------------------------------------------------------------------------------------------------
//                selectionTurn.ts - Scripted ordinary sessions and terminal selection assertions
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { parseCodexTurnSelection } from '../../src/index.js';
import { codexSessionInput } from './codexHarness.js';
import { createSeamsInstance } from './seamsInstance.js';
import { createVerificationPeer } from './verificationPeer.js';

export function report(outputs: readonly AgentProviderOutput[], outcome = 'completed') {
  const terminals = outputs.flatMap((output) =>
    output.kind === 'event' && output.event.type === 'turn.completed' ? [{ event: output.event, evidence: output.evidence }] : []);
  assert.equal(terminals.length, 1);
  const { event, evidence } = terminals[0]!;
  assert.equal(event.payload.outcome, outcome);
  const selection = parseCodexTurnSelection(evidence);
  if (selection.kind === 'reported') {
    assert.equal(selection.threadId, event.providerRefs?.conversationId);
    assert.equal(selection.turnId, event.providerRefs?.turnId);
  }
  return selection;
}

export function unavailable(outputs: readonly AgentProviderOutput[], reason: string, outcome = 'completed') {
  const selection = report(outputs, outcome);
  assert.equal(selection.kind, 'unavailable');
  assert.equal(selection.reason, reason);
}

export async function ordinary(t: TestContext, schedule: Parameters<typeof createVerificationPeer>[0], turnSelectionEvidence = true) {
  const peer = createVerificationPeer({
    opening: { model: 'gpt-6-luna', modelProvider: 'openai', reasoningEffort: null }, ...schedule,
  });
  const fixture = await createSeamsInstance({ codex: peer.codex, options: { turnSelectionEvidence, env: {} } });
  t.after(async () => {
    await fixture.dispose();
    peer.assertClosed();
  });
  const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
  const child = peer.processes.find(({ purpose }) => purpose === 'session')!.scripted;
  return { session, child, peer, fixture };
}
