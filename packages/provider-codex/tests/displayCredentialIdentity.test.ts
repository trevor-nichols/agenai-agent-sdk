// ------------------------------------------------------------------------------------------------
//                displayCredentialIdentity.test.ts - Machine identities round-trip verbatim even when a credential matches part of them - Dependencies: displayPlanting
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentProviderConversationId, parseAgentSessionId, parseAgentTurnId, type AgentConfigurationField, type AgentSessionBinding } from '@agen-ai/agent-protocol';

import type { CodexAppServerInboundMessage, CodexAppServerRequest } from '../src/node/protocol.js';
import { codexSessionInput } from './support/codexHarness.js';
import { laterNamed } from './support/credentialLateNamed.js';
import { withPlantingInstance, type PlantingInstance } from './support/displayPlanting.js';
import { AT, scriptedTurn } from './support/displayScriptedTurns.js';
import { applySelection } from './support/effectiveConfigurationInstance.js';
import { readEventsUntil, readOutputsEnd, readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { turnCompleted, turnStarted } from './support/subagentTurn.js';
import { threadUsage } from './support/tokenUsageTraffic.js';

test('turn and event identities preserve application-owned session and turn ids', async () => {
  await withPlantingInstance({ extraSecretValues: ['tailcredential0123456789abcdef'], turnsByPrompt: { 'Ordinary text': scriptedTurn([]) } }, async (codex) => {
    const sessionId = parseAgentSessionId('codex-planting-tailcredential01');
    const turnId = parseAgentTurnId('app-turn-tailcredential01');
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex, { sessionId }));
    try {
      const execution = session.startTurn({ turnId, interactionMode: 'default', parts: [{ type: 'text', text: 'Ordinary text' }] });
      assert.equal(execution.turnId, turnId);
      const events = [];
      for await (const output of readProviderOutputs(execution.outputs)) if (output.kind === 'event') events.push(output.event);
      assert.equal(events.at(-1)?.type, 'turn.completed');
      for (const event of events) assert.deepEqual([event.sessionId, event.turnId], [sessionId, turnId]);
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});

test('a native thread id containing a credential survives resume through a replacement registry', async () => {
  const credential = 'zqzq';
  const threadId = 'thread-zqzq-original';
  const started = (request: CodexAppServerRequest) => ({
    id: request.id, result: { thread: { id: threadId, sessionId: 'native-session' } },
  }) as CodexAppServerInboundMessage;
  const binding = await withPlantingInstance({ extraSecretValues: [credential], answers: { 'thread/start': started } }, async (codex) => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex, {
      onBindingCreated: (saved) => { codex.callbacks.push(saved); },
    }));
    const saved = session.binding;
    await session.close({ reason: 'other' });
    assert.ok(codex.callbacks.some((value) => JSON.stringify(value) === JSON.stringify(saved)));
    return JSON.stringify(saved);
  });
  const resumed: unknown[] = [];
  await withPlantingInstance({
    extraSecretValues: [credential],
    answers: { 'thread/resume': (request) => {
      resumed.push(request.params?.threadId);
      return request.params?.threadId === threadId
        ? started(request) : { id: request.id, error: { code: -32602, message: 'No matching saved thread.' } };
    } },
  }, async (codex) => {
    const resumption = codex.instance.adapter.resumption;
    assert.equal(resumption.kind, 'supported');
    const saved = { conversationId: parseAgentProviderConversationId(JSON.parse(binding).conversationId) };
    const restored = await resumption.resumeSession({ ...codexSessionInput(codex), binding: saved });
    assert.deepEqual(restored.binding, { conversationId: threadId });
    assert.deepEqual(resumed, [threadId]);
    await restored.close({ reason: 'other' });
  });
});

test('credentials learned after binding publication do not invalidate resume or a held selection', async (t) => {
  const threadId = 'thread-zq7k-0001';
  const profileId = 'profile-zq7k-0001';
  const reply = (request: CodexAppServerRequest) => ({ id: request.id, result: { thread: { id: threadId, sessionId: 'native-session' } } });
  const answers = {
    'thread/start': reply,
    'thread/resume': (request: CodexAppServerRequest) => request.params?.threadId === threadId
      ? reply(request) : { id: request.id, error: { code: -32602, message: 'No matching saved thread.' } },
    'permissionProfile/list': (request: CodexAppServerRequest) => ({ id: request.id, result: {
      data: [{ id: profileId, description: null, allowed: true }], nextCursor: null,
    } }),
  };
  const save = async (codex: PlantingInstance) => {
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
    const binding = session.binding;
    await session.close({ reason: 'other' });
    assert.deepEqual(binding, { conversationId: threadId });
    return binding;
  };
  const resume = async (codex: PlantingInstance, binding: AgentSessionBinding) => {
    const resumption = codex.instance.adapter.resumption;
    assert.equal(resumption.kind, 'supported');
    const session = await resumption.resumeSession({ ...codexSessionInput(codex), binding });
    assert.deepEqual(session.binding, binding);
    const resumed = codex.processes.flatMap(({ sentMessages }) => sentMessages.flatMap((message) =>
      'method' in message && message.method === 'thread/resume' && 'params' in message ? [message.params?.threadId] : []));
    assert.deepEqual(resumed, [threadId]);
    return session;
  };
  await t.test('replacement registry learns a substring of the saved binding', async () => {
    const binding = await withPlantingInstance({ extraSecretValues: ['unrelated-fixture-secret'], answers }, save);
    await withPlantingInstance({ extraSecretValues: ['zq7k'], answers }, async (codex) => {
      const session = await resume(codex, binding);
      await session.close({ reason: 'other' });
    });
  });
  await t.test('config/read names an env_key on the same registry after publication', async () => {
    let now = Date.parse('2026-11-22T00:00:00Z');
    const fixture = laterNamed({ now: () => new Date(now), answers }, 'zq7k-0001');
    await withPlantingInstance(fixture.input, async (codex) => {
      const binding = await save(codex);
      const before = await codex.instance.configuration!.listConfiguration();
      const held = before.fields.find(({ key }) => key === 'permission_profile');
      assert.equal(held?.fieldKind, 'single_select');
      assert.deepEqual(held.options.find(({ optionId }) => optionId === profileId), { optionId: profileId, label: profileId });
      now += 3_600_000;
      await fixture.learn(codex, 'configuration');
      const session = await resume(codex, binding);
      try {
        assert.equal(session.configuration.kind, 'selectable');
        const published = await session.configuration.listConfiguration();
        const field = published.fields.find(({ key }) => key === held.key);
        assert.equal(field?.fieldKind, 'single_select');
        assert.equal(field.revision, held.revision);
        assert.deepEqual(field.options.find(({ optionId }) => optionId === profileId), { optionId: profileId, label: 'profile-[REDACTED]' });
        await applySelection(session, held.key, profileId);
        const selected = (await session.configuration.listConfiguration()).fields.find(({ key }) => key === held.key);
        assert.equal(selected?.currentValue, profileId);
      } finally {
        await session.close({ reason: 'other' });
      }
    });
  });
});

for (const match of ['substring', 'whole-value'] as const) test(`a native history anchor with a ${match} credential match is published and round-trips through a fork`, async () => {
  const nativeTurnBase = 'turn-zqzq';
  const turnId = `${nativeTurnBase}-1`;
  const childId = 'thread-zqzq-fork';
  const parentId = 'thread-scripted-1';
  const turn = {
    ...scriptedTurn([]),
    turnId: nativeTurnBase,
    beforeApproval: [
      turnStarted(AT.threadId, nativeTurnBase),
      threadUsage(AT.threadId, nativeTurnBase, { input: 20, output: 10, cached: 0, reasoning: 0 }),
      turnCompleted(AT.threadId, nativeTurnBase),
    ],
  };
  const forks: unknown[] = [];
  const child = { id: childId, sessionId: 'fork-session', forkedFromId: parentId, turns: [{ id: turnId, status: 'completed' }] };
  const parent = { id: parentId, sessionId: 'parent-session', forkedFromId: null, turns: child.turns };
  await withPlantingInstance({
    extraSecretValues: [match === 'whole-value' ? turnId : 'zqzq'], turnsByPrompt: { fork: turn },
    answers: {
      'thread/read': (request) => ({ id: request.id, result: { thread: request.params?.threadId === childId ? child : parent } }),
      'thread/fork': (request) => {
        forks.push([request.params?.threadId, request.params?.lastTurnId]);
        return { id: request.id, result: { thread: child } };
      },
    },
  }, async (codex) => {
    const sessionId = parseAgentSessionId('app-fork-source');
    const appTurnId = parseAgentTurnId('app-fork-turn');
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex, { sessionId }));
    try {
      const execution = session.startTurn({ turnId: appTurnId, interactionMode: 'default', parts: [{ type: 'text', text: 'fork' }] });
      const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(execution.outputs)), 'the completed turn');
      const usage = outputs.flatMap((output) => {
        if (output.kind !== 'event' || output.event.type !== 'usage.observed' && output.event.type !== 'context.usage.updated') return [];
        const data = output.evidence?.data as { turnId?: string } | undefined;
        return [[output.event.type, data?.turnId]];
      });
      assert.deepEqual(usage, [['usage.observed', turnId], ['context.usage.updated', turnId]]);
      const last = outputs.at(-1);
      const completed = last?.kind === 'event' ? last.event : undefined;
      assert.equal(completed?.type, 'turn.completed');
      const historyAnchor = completed.providerRefs?.historyAnchor;
      assert.equal(historyAnchor, turnId);
      assert.equal(completed.providerRefs?.turnId, match === 'whole-value' ? undefined : historyAnchor);
      const warning = outputs.at(-2);
      if (match === 'whole-value') {
        assert.ok(warning?.kind === 'event' && warning.event.type === 'runtime.warning');
        assert.equal(warning.event.payload.code, 'codex_credential_optional_reference_omitted');
        assert.equal(warning.event.payload.context?.operation, 'turnId');
        assert.ok(!JSON.stringify(warning).includes(turnId));
      }
      const branching = codex.instance.adapter.branching;
      assert.equal(branching.kind, 'through_turn');
      const forked = await branching.branchSession({
        ...codexSessionInput(codex, { sessionId: 'app-fork-target' }),
        source: { sessionId, binding: session.binding, throughTurn: { turnId: appTurnId, historyAnchor } },
      });
      try {
        assert.equal(forked.binding.conversationId, childId);
        assert.deepEqual(forks, [[session.binding.conversationId, turnId]]);
      } finally {
        await forked.close({ reason: 'other' });
      }
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});

test('a permission profile and the ID formerly used for its alias both list and select', async () => {
  const native = ':read-only';
  let profiles = [{ id: native, description: null, allowed: true }];
  let now = Date.parse('2026-11-22T00:00:00Z');
  const permissions: string[] = [];
  await withPlantingInstance({
    extraSecretValues: [native],
    now: () => new Date(now),
    turnsByPrompt: { run: scriptedTurn([]) },
    answers: { 'permissionProfile/list': (request) => ({ id: request.id, result: { data: profiles, nextCursor: null } }) },
    react(message) {
      if ('method' in message && 'params' in message && typeof message.params?.permissions === 'string') permissions.push(message.params.permissions);
      return undefined;
    },
  }, async (codex) => {
    const configuration = codex.instance.configuration!;
    const original = (await configuration.listConfiguration()).fields.find(({ key }) => key === 'permission_profile');
    assert.equal(original?.fieldKind, 'single_select');
    const first = original.options.find(({ label }) => label === '[REDACTED]')!.optionId;
    const other = first === native ? 'codex-alias-0123456789abcdef01234567' : first;
    profiles = [...profiles, { id: other, description: null, allowed: true }];
    now += 60 * 60 * 1_000;
    const catalog = await configuration.listConfiguration();
    const field = catalog.fields.find(({ key }) => key === 'permission_profile');
    assert.equal(field?.fieldKind, 'single_select');
    assert.deepEqual(field.options.map(({ optionId }) => optionId), [native, other, 'codex-default']);
    const session = await codex.instance.adapter.createSession(codexSessionInput(codex));
    try {
      assert.equal(session.configuration.kind, 'selectable');
      for (const [index, optionId] of [native, other].entries()) {
        await applySelection(session, field.key, optionId);
        const selected: AgentConfigurationField | undefined = (await session.configuration.listConfiguration()).fields.find(({ key }) => key === field.key);
        assert.equal(selected?.currentValue, optionId);
        const execution = session.startTurn({
          turnId: parseAgentTurnId(`app-profile-turn-${index}`), interactionMode: 'default', parts: [{ type: 'text', text: 'run' }],
        });
        await readEventsUntil(execution.outputs, (event) => event.type === 'turn.completed', 'the completed turn');
        await readOutputsEnd(execution.outputs);
        assert.equal(permissions.at(-1), optionId);
      }
    } finally {
      await session.close({ reason: 'other' });
    }
  });
});
