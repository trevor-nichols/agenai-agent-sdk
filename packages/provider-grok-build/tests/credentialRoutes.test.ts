// ------------------------------------------------------------------------------------------------
//                credentialRoutes.test.ts - Credential selection and preservation at the public driver
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentProviderKey } from '@agen-ai/agent-protocol';
import {
  AgentProviderSessionCleanupError, createAgentProviderSessionCleanupError, isAgentProviderSessionCleanupErrorFor,
  type AgentProviderCreateSessionInput,
} from '@agen-ai/agent-runtime';
import { readGrokBuildFixture, replayGrokBuildTurn, type GrokBuildJson, type GrokBuildRecordedStep } from '@agen-ai/provider-grok-build/testing';
import { GROK_BUILD_PROVIDER_KEY } from '../src/identity.js';
import { createGrokBuildCredentialGuard } from '../src/node/credentials.js';
import {
  createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildSessionContext, grokBuildTurnCommand,
} from './support/grokBuildAdapterTestHarness.js';

const key = 'test-value-0000';
const ordinary = 'Tokens expire after 30 minutes. Use cache in /srv/app/service-account.json and password length 8.';
const declared = { MODEL_AUTH: key };
const configEnv = {
  PATH: '/usr/bin:/bin', HOME: '/tmp',
  GCM_CREDENTIAL_STORE: 'cache', ACCESS_TOKEN_EXPIRE_MINUTES: '30',
  GOOGLE_APPLICATION_CREDENTIALS: '/srv/app/service-account.json', PASSWORD_MIN_LENGTH: '8',
};

for (const masked of [false, true]) {
  test(`Grok returns cleanup to the exact caller after a ${masked ? 'masked' : 'clean'} opening failure`, async () => {
    const guard = createGrokBuildCredentialGuard({ XAI_API_KEY: key })!;
    const caller = { ...grokBuildSessionContext(), onBindingCreated() {} };
    let attempts = 0;
    const ports = guard.protectPorts({ adapter: {
      createSession(input: AgentProviderCreateSessionInput) {
        assert.notEqual(input.onBindingCreated, caller.onBindingCreated);
        const failure = createAgentProviderSessionCleanupError({
          providerKey: GROK_BUILD_PROVIDER_KEY, openingInput: input,
          errors: [new Error('opening failed'), new Error(masked ? key : 'cleanup failed')],
          retryCleanup() { if (++attempts === 1) throw new Error(key); },
        });
        if (masked) throw failure;
        return Promise.reject(failure);
      },
    } });
    const failure = await Promise.resolve().then(() => ports.adapter.createSession(caller)).catch((error: unknown) => error);
    assert.ok(isAgentProviderSessionCleanupErrorFor(failure, caller));
    assert.equal(isAgentProviderSessionCleanupErrorFor(failure, { ...caller }), false);
    assert.equal(failure.providerKey, GROK_BUILD_PROVIDER_KEY);
    assert.equal(failure.errors[0].message, 'opening failed');
    guard.verify(failure);
    assert.equal(attempts, 0);
    await assert.rejects(failure.retryCleanup(), { name: 'GrokBuildPrivateCredentialError' });
    await Promise.all([failure.retryCleanup(), failure.retryCleanup()]);
    await failure.retryCleanup();
    assert.equal(attempts, 2);
  });
}

test('Grok never adopts cleanup from a different opening, provider or port', async () => {
  const caller = { ...grokBuildSessionContext(), onBindingCreated() {} };
  for (const source of ['other input', 'other provider', 'other port']) {
    const guard = createGrokBuildCredentialGuard({ XAI_API_KEY: key })!;
    async function fail(input: AgentProviderCreateSessionInput): Promise<never> {
      throw createAgentProviderSessionCleanupError({
        providerKey: source === 'other provider' ? parseAgentProviderKey('other') : GROK_BUILD_PROVIDER_KEY,
        openingInput: source === 'other input' ? { ...input } : input,
        errors: [new Error('original failure')], retryCleanup() { assert.fail('foreign cleanup'); },
      });
    }
    const { adapter, other } = guard.protectPorts({ adapter: { createSession: fail }, other: { createSession: fail } });
    const port = source === 'other port' ? other : adapter;
    await assert.rejects(port.createSession(caller), error => {
      assert.ok(error instanceof AgentProviderSessionCleanupError);
      assert.equal(isAgentProviderSessionCleanupErrorFor(error, caller), false);
      return true;
    });
  }
});

for (const [name, value] of Object.entries(configEnv).slice(2)) {
  test(`Grok preserves ordinary text, IDs and menus with ${name} configured`, async (t) => {
    const nativeToolId = `tool-${value.replaceAll('/', '_')}-8`;
    let nativeAnswer: GrokBuildJson | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      provider: { env: { PATH: configEnv.PATH, HOME: configEnv.HOME, [name]: value } },
      script: { async onPrompt(turn) {
        turn.notify('session/update', { sessionId, update: {
          sessionUpdate: 'tool_call', toolCallId: nativeToolId, kind: 'execute', title: 'Inspect configuration',
        } });
        nativeAnswer = (await turn.request('session/request_permission', {
          sessionId, toolCall: { toolCallId: nativeToolId, title: 'Inspect configuration' },
          options: [{ optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }],
        })).result;
        turn.notify('session/update', { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ordinary } } });
        return { stopReason: 'end_turn' };
      } },
    });
    t.after(harness.cleanup);
    assert.equal((await (await harness.instance).checkReadiness()).version, '1.0.88');
    const session = await harness.createSession();
    assert.equal(session.binding.conversationId, sessionId);
    const execution = session.startTurn(grokBuildTurnCommand());
    let transcript = '';
    for await (const output of execution.outputs) {
      if (output.kind !== 'event') continue;
      if (output.event.type === 'content.delta') transcript += output.event.payload.delta;
      if (output.event.type !== 'request.opened' || output.event.payload.request.requestKind !== 'approval') continue;
      const request = output.event.payload.request;
      assert.equal(output.event.providerRefs?.itemId, nativeToolId);
      assert.equal((await execution.resolveRequest({ resolution: {
        requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: request.options[0]!.optionId,
      } })).status, 'delivered');
    }
    assert.equal(transcript, ordinary);
    assert.deepEqual(nativeAnswer, { outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });
}

test('a credential-only guard preserves the recorded plan and sends the chosen approval', async (t) => {
  const file = readGrokBuildFixture<{ turn: GrokBuildRecordedStep[] }>('v1.0.77/plan-mode.json');
  let original = '';
  let reply: import('@agen-ai/provider-grok-build/testing').GrokBuildPeerMessage | undefined;
  const steps = file.turn.map((step) => {
    if (!('request' in step) || step.request.method !== '_x.ai/exit_plan_mode') return step;
    const params = step.request.params as { planContent: string };
    original = params.planContent + `\n\nThe failing call used key ${key}. Native session ${sessionId}.\n`;
    return { request: { ...step.request, params: { ...params, planContent: original } } };
  });
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: key } },
    script: { onPrompt: (turn) => replayGrokBuildTurn(turn, steps, (_request, answer) => { reply = answer; }) },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  const turn = session.startTurn({ ...grokBuildTurnCommand(), interactionMode: 'plan' });
  const events = [];
  let markdown;
  for await (const output of turn.outputs) {
    if (output.kind === 'artifact' && output.candidate.source.kind === 'bytes') markdown = Buffer.from(output.candidate.source.bytes).toString();
    if (output.kind !== 'event') continue;
    events.push(output.event.type);
    if (output.event.type !== 'request.opened' || output.event.payload.request.requestKind !== 'approval') continue;
    const request = output.event.payload.request;
    const option = request.options.find(({ optionId }) => optionId === 'approve')!;
    assert.equal((await turn.resolveRequest({ resolution: { requestKind: 'approval', requestId: request.requestId,
      disposition: 'selected', optionId: option.optionId } })).status, 'delivered');
  }
  assert.ok(events.includes('turn.plan.proposed'));
  assert.equal(markdown, original.replace(key, '[REDACTED]'));
  assert.deepEqual(reply?.result, { outcome: 'approved' });
});

test('credential-only protection retains the rest of native tool titles, file paths and subagent descriptions', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    provider: { credentials: { apiKey: key } },
    script: { async onPrompt(turn) {
      turn.notify('session/update', { sessionId, update: {
        sessionUpdate: 'tool_call', toolCallId: 'edit-credential-example', kind: 'edit', status: 'completed',
        title: `Edit fixture with ${key} in its name`,
        content: [{ type: 'diff', path: `notes-${key}.md`, oldText: 'old', newText: 'new' }],
      } });
      turn.notify('_x.ai/session_notification', { sessionId, update: {
        sessionUpdate: 'subagent_spawned', subagent_id: 'child-private-example', child_session_id: 'child-private-example',
        parent_session_id: sessionId, description: `Review ${key}\nin the fixture`,
      } });
      return { stopReason: 'end_turn' };
    } },
  });
  t.after(harness.cleanup);
  const execution = (await harness.createSession()).startTurn(grokBuildTurnCommand());
  const outputs = await Array.fromAsync(execution.outputs);
  const serialized = JSON.stringify(outputs);
  assert.ok(serialized.includes('Edit fixture with [REDACTED] in its name'));
  assert.ok(serialized.includes('notes-[REDACTED].md'));
  assert.ok(serialized.includes('Review [REDACTED]\\nin the fixture'));
  assert.ok(!serialized.includes(key));
});

test('a custom per-instance credential reaches the harness but is absent from CLI version and model probes', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    driverConfiguration: { credentialEnvKeys: ['MODEL_AUTH'] }, provider: { env: { ...configEnv, ...declared } },
  });
  t.after(harness.cleanup);
  const { readFileSync, writeFileSync } = await import('node:fs');
  const trackingPath = harness.binaryPath + '.seen';
  writeFileSync(trackingPath, '');
  const original = readFileSync(harness.binaryPath, 'utf8');
  writeFileSync(harness.binaryPath, original.replace('case "$1" in',
    `if [ -n "${'\u0024'}{MODEL_AUTH:-}" ]; then printf '%s\\n' "$1" >> '${trackingPath}'; fi\ncase "$1" in`));
  const instance = await harness.instance;
  await instance.checkReadiness();
  await instance.authenticationState?.read();
  assert.equal(harness.peer.launches[0]?.env.MODEL_AUTH, key);
  assert.equal(readFileSync(trackingPath, 'utf8'), '');
});

test('stderr forwarding scrubs a split credential and preserves invalid UTF-8 bytes', async (t) => {
  const chunks: Buffer[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    credentials: { apiKey: key }, stderr: (bytes) => chunks.push(Buffer.from(bytes)),
    processFactory(launch) {
      const process = harness.peer.processFactory(launch);
      assert.equal(typeof launch.stderr, 'function');
      if (typeof launch.stderr === 'function') {
        launch.stderr(Buffer.concat([Buffer.from([0xff, 0x80]), Buffer.from(key.slice(0, 5))]));
        launch.stderr(Buffer.concat([Buffer.from(key.slice(5)), Buffer.from([0xfe])]));
      }
      return process;
    },
  } });
  t.after(harness.cleanup);
  await harness.createSession();
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([
    Buffer.from([0xff, 0x80]), Buffer.from('[REDACTED]'), Buffer.from([0xfe]),
  ]));
});
