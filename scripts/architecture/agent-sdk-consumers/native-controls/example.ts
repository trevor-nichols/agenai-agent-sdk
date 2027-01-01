// ------------------------------------------------------------------------------------------------
//                example.ts - One approved text task through the public host or validating registry
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';

import { createAgentHost, type AgentHostSession } from '@agen-ai/agent-host';
import {
  parseAgentSessionId, parseAgentTurnId, type AgentRequest, type AgentRequestResolution,
} from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderSession } from '@agen-ai/agent-runtime';

import { scriptedProvider, type Options } from './provider.js';

export { parseFakeReceipt } from './provider.js';

const workingDirectory = realpathSync.native(process.cwd());
const sessionId = parseAgentSessionId('controls-session');
const parts = [{ type: 'text', text: 'Read the fixture.' }] as const;

async function answer(request: AgentRequest): Promise<AgentRequestResolution> {
  assert.equal(request.requestKind, 'approval');
  const once = request.options.find((option) => option.optionId === 'approval:allow-once');
  assert.ok(once);
  return { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: once.optionId };
}

function principal() {
  let authority = 'account:1';
  let consent: ReturnType<Options['readApproval']> = null;
  const provider = scriptedProvider({
    version: 1,
    readAuthority: () => authority,
    readApproval: (scope) => scope.instanceId === instanceId && scope.sessionId === sessionId
      && scope.workingDirectory === workingDirectory ? consent : null,
  });
  const { fake, controlled } = provider;
  const { instanceId } = fake.definition;
  async function prepare() {
    const discovery = await controlled.discover({ instanceId, workingDirectory });
    assert.equal(discovery.kind, 'available');
    const model = discovery.menu.fields.find((field) => field.key === 'model');
    assert.ok(model?.fieldKind === 'single_select' && model.options.some((option) => option.optionId === 'fake-model-2'));
    const result = controlled.prepare({
      discovery, sessionId, selection: { model: 'fake-model-2' }, requireBeforeInput: ['model'],
      expiresAtMs: Date.now() + 60_000,
    });
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    // A real host presents the complete proposal to this principal before storing the opaque handle.
    return {
      launch,
      approve() {
        assert.deepEqual(launch.proposal.scope, { instanceId, sessionId, workingDirectory });
        assert.deepEqual(launch.proposal.selection, { model: 'fake-model-2' });
        consent = launch.approval;
      },
      changeAccount() { authority = 'account:2'; },
    };
  }
  return { ...provider, instanceId, prepare };
}

// ------------------------------------------------------------------------------------------------
//                Standard host. The host projects selectors into a fresh configuration revision.
// ------------------------------------------------------------------------------------------------

export async function hostExample() {
  const owner = principal();
  const host = await createAgentHost({ drivers: [owner.controlled.driver], instances: [owner.fake.definition] });
  try {
    assert.equal(owner.counts.discoveries, 0);
    const prepared = await owner.prepare();
    const { launch } = prepared;
    const input = { instanceId: owner.instanceId, sessionId, cwd: workingDirectory, configuration: launch.configuration };
    return {
      ...owner, ...prepared, host, input,
      open: () => host.openSession(input),
      async run(session: AgentHostSession) {
        let terminals = 0;
        const result = await session.run({ parts, interactionMode: launch.interactionMode }, {
          onRequest: answer,
          onOutput(output) {
            if (output.kind === 'event' && output.event.type === 'turn.completed') terminals += 1;
          },
        });
        assert.equal(terminals, 1);
        assert.equal(result.outcome, 'completed');
        return result.turnId;
      },
      close: (session: AgentHostSession) => session.close(),
      dispose: () => host.dispose(),
    };
  } catch (error) {
    await host.dispose();
    throw error;
  }
}

// ------------------------------------------------------------------------------------------------
//                Direct adapter. Supply the prepared configuration intact and answer on the one reader.
// ------------------------------------------------------------------------------------------------

export async function registryExample() {
  const owner = principal();
  const registry = await createAgentProviderRegistry({
    drivers: [owner.controlled.driver], definitions: [owner.fake.definition],
  });
  try {
    assert.equal(owner.counts.discoveries, 0);
    const prepared = await owner.prepare();
    const { launch } = prepared;
    const instance = registry.requireInstance(owner.instanceId);
    let sequence = 0;
    const input = { sessionId, workingDirectory, configuration: launch.sessionConfiguration, onBindingCreated() {} };
    return {
      ...owner, ...prepared, instance, input,
      open: async () => instance.adapter.createSession(input),
      async run(session: AgentProviderSession) {
        const turnId = parseAgentTurnId(`controls-turn:${++sequence}`);
        const turn = session.startTurn({ parts, turnId, interactionMode: launch.interactionMode });
        let terminals = 0;
        for await (const output of turn.outputs) {
          if (output.kind !== 'event') continue;
          if (output.event.type === 'request.opened') {
            const resolution = await answer(output.event.payload.request);
            const result = await turn.resolveRequest({ resolution });
            assert.equal(result.status, 'delivered');
          }
          if (output.event.type === 'turn.completed') {
            terminals += 1;
            assert.equal(output.event.payload.outcome, 'completed');
          }
        }
        assert.equal(terminals, 1);
        return turnId;
      },
      close: (session: AgentProviderSession) => session.close({ reason: 'shutdown' }),
      dispose: () => registry.dispose(),
    };
  } catch (error) {
    await registry.dispose();
    throw error;
  }
}
