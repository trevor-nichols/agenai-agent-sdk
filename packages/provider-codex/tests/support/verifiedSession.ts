// ------------------------------------------------------------------------------------------------
//                verifiedSession.ts - Session-scoped host choices and observed task dispatches
// ------------------------------------------------------------------------------------------------

import './requireHomeGuard.js';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentSessionId, parseAgentTurnId, type AgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import { ProviderTurnNotStartedError } from '@agen-ai/provider-kit';

import type { CodexApproval } from '../../src/node/index.js';
import { settleWithin } from './providerExecutionReader.js';
import { codexCatalogConfiguration } from './testConfiguration.js';
import { createVerifiedInstance } from './verifiedInstance.js';

type Fixture = NonNullable<Parameters<typeof createVerifiedInstance>[1]>;
const pair = { model: 'gpt-5.6-luna', reasoningEffort: 'low' };

export async function admissionHost(t: TestContext, fixture: Fixture = {}) {
  const approvals = new Map<AgentSessionId, CodexApproval>();
  const host: { authority: string | null } = { authority: 'private-revision' };
  const run = await createVerifiedInstance(t, {
    opening: { model: 'gpt-6-luna', reasoningEffort: null },
    ...fixture,
    options: {
      readAuthority: () => host.authority,
      readApproval: ({ instanceId, workingDirectory, sessionId }) =>
        instanceId === run.instanceId && workingDirectory === run.workingDirectory ? approvals.get(sessionId) ?? null : null,
      ...fixture.options,
    },
  });
  const { adapter } = run.instance;
  async function approve(sessionId = 'session-one', selection = pair) {
    const result = await run.discover();
    assert.equal(result.kind, 'verified');
    const { model, reasoningEffort } = selection;
    const input = {
      sessionId: parseAgentSessionId(sessionId), workingDirectory: run.workingDirectory,
      onBindingCreated: () => undefined,
      configuration: codexCatalogConfiguration(result.catalog, 'chosen', { model, reasoning_effort: reasoningEffort }),
    };
    const approval = { binding: result.binding, ...selection, expiresAtMs: Date.now() + 60_000 };
    approvals.set(input.sessionId, approval);
    return { approval, input };
  }
  function process(index = 0) {
    const child = run.peer.processes.filter(({ purpose }) => purpose === 'session')[index];
    assert.ok(child, 'Expected a scripted session process');
    return child.scripted;
  }
  return { ...run, host, approvals, adapter, approve, process };
}

export async function approvedSession(t: TestContext, fixture?: Fixture) {
  const run = await admissionHost(t, fixture);
  const choice = await run.approve();
  const session = await run.adapter.createSession(choice.input);
  return { ...run, ...choice, session };
}

export const task = {
  turnId: parseAgentTurnId('verified-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
} as const;

export async function submit(session: AgentProviderSession, overrides: Partial<AgentProviderStartTurnInput> = {}) {
  const execution = session.startTurn({ ...task, ...overrides });
  return settleWithin(Array.fromAsync(execution.outputs), 'the verified turn to settle');
}

export async function assertUnsent(run: Pick<Awaited<ReturnType<typeof approvedSession>>, 'peer' | 'session'>) {
  let starts = 0;
  const before = run.peer.writes('turn/start').length;
  await assert.rejects(submit(run.session, {
    turnId: parseAgentTurnId('blocked-turn'), onProviderExecutionStarted: () => { starts++; },
  }), (error: unknown) => {
    assert.ok(error instanceof ProviderTurnNotStartedError);
    assert.equal(error.outcome, 'failed');
    assert.doesNotMatch(String(error.cause), /private host error|private-revision|user-one|workspace-one|sk-synthetic/u);
    return true;
  });
  assert.equal(starts, 0);
  assert.equal(run.peer.writes('turn/start').length, before);
}
