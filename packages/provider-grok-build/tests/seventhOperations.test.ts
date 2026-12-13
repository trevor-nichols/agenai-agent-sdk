// ------------------------------------------------------------------------------------------------
//                seventhOperations.test.ts - Definitive native Grok operation receipts
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { Transform } from 'node:stream';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';
import type { ProviderDiagnostic } from '@agen-ai/provider-kit';
import type { GrokBuildProcess } from '@agen-ai/provider-grok-build/node';
import { GROK_BUILD_RECORDED_INITIALIZE, grokBuildConfigOption, type GrokBuildJson } from '@agen-ai/provider-grok-build/testing';
import { grokBuildModelState } from '../src/node/effectiveSettings.js';
import { createGrokBuildAdapterHarness, GROK_BUILD_TEST_THREAD_ID as sessionId, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { done } from './support/grokBuildRequestTestSupport.js';

function rejectReply(child: GrokBuildProcess, target: () => string | number | undefined, code: number, message: string) {
  const stdout = child.stdout.pipe(new Transform({ transform(chunk, _encoding, callback) {
    const { id } = JSON.parse(String(chunk));
    callback(null, id !== undefined && id === target() ? `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n` : chunk);
  } }));
  return { ...child, stdout };
}

function invokeCompact(session: AgentProviderSession, signal?: AbortSignal, onOutput?: Parameters<
  Extract<AgentProviderSession['operations'], { kind: 'supported' }>['invokeOperation']
>[0]['onOutput']) {
  assert.equal(session.operations.kind, 'supported');
  return Promise.resolve(session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId('compact'), operationId: parseAgentOperationId('compact-context'),
      expectedRevision: 1, values: [] },
    observationTurnId: parseAgentTurnId('compact-observation'), signal, onOutput,
  }));
}

test('a Grok compaction observed complete stays completed after a correlated internal error', async (t) => {
  let rejectedId: string | number | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { processFactory(launch) {
    return rejectReply(harness.peer.processFactory(launch), () => rejectedId, -32603, 'Fixture errored after compaction');
  } }, script: {
    async onPrompt(turn) {
      rejectedId = turn.prompt.id;
      turn.notify('_x.ai/session_notification', { sessionId, update: {
        sessionUpdate: 'auto_compact_completed', tokens_before: 100, tokens_after: 50,
      } });
      return done(turn);
    },
  } });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  const completed: string[] = [];
  const result = await invokeCompact(session, undefined, (output) => {
    if (output.kind === 'event' && output.event.type === 'item.completed'
      && output.event.payload.itemKind === 'context_compaction') completed.push(output.event.payload.status);
  });
  assert.deepEqual(completed, ['completed']);
  assert.equal(result.status, 'completed');
});

for (const canceled of [false, true]) {
  test(`an ACP authentication rejection settles Grok compaction with cancellation ${canceled}`, async (t) => {
    let rejectedId: string | number | undefined;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
      limits: { cancelGraceMs: 800 }, processFactory(launch) {
        return rejectReply(harness.peer.processFactory(launch), () => rejectedId, -32000, 'Fixture authentication required');
      },
    }, script: {
      async onPrompt(turn) {
        const { prompt } = turn.prompt.params as { prompt: { text?: string }[] };
        if (prompt[0]?.text === '/compact') {
          rejectedId = turn.prompt.id;
          entered.resolve();
          if (canceled) await release.promise;
        }
        return done(turn);
      },
      onCancel() { release.resolve(); },
    } });
    t.after(async () => { release.resolve(); await harness.cleanup(); });
    const session = await harness.openSession();
    const controller = new AbortController();
    const operation = invokeCompact(session, controller.signal);
    await entered.promise;
    if (canceled) controller.abort();
    const result = await operation;
    assert.equal(result.status, 'failed');
    assert.deepEqual([result.error?.category, result.error?.code], ['authentication', 'provider_authentication_required']);
    const after = (await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs)).at(-1);
    assert.equal(after?.kind === 'event' && after.event.type === 'turn.completed' && after.event.payload.outcome, 'completed');
    assert.equal(harness.peer.received.filter(({ method }) => method === 'session/cancel').length, canceled ? 1 : 0);
    assert.equal(harness.peer.launches.length, 1);
  });
}

test('Grok reports an entered compaction cancellation timeout once', async (t) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const diagnostics: ProviderDiagnostic[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: {
    limits: { cancelGraceMs: 300 }, onDiagnostic: (event) => diagnostics.push(event),
  }, script: { async onPrompt(turn) { entered.resolve(); await release.promise; return done(turn); } } });
  t.after(async () => { release.resolve(); await harness.cleanup(); });
  const session = await harness.openSession();
  const controller = new AbortController();
  const operation = invokeCompact(session, controller.signal);
  await entered.promise;
  controller.abort();
  await assert.rejects(operation, (error) => error instanceof Error
    && error.cause instanceof Error && 'reasonCode' in error.cause
    && error.cause.reasonCode === 'grok_build_compaction_cancellation_unconfirmed');
  assert.deepEqual(diagnostics.map(({ reasonCode }) => reasonCode), ['grok_build_compaction_cancel_timeout']);
  assert.equal(harness.peer.received.filter(({ method }) => method === 'session/cancel').length, 1);
});

for (const [code, independent, note] of [
  [-32602, false, 'an ACP invalid-params setter rejection leaves the Grok model and session usable'],
  [-32602, true, 'an ACP invalid-params setter rejection preserves an independent Grok model change'],
  [-32603, false, 'an ACP internal setter error must verify rollback of a possibly applied Grok model'],
] as const) test(note, async (t) => {
  const partial = code === -32603;
  let nativeModel = 'grok-4.7';
  let rejectedId: string | number | undefined;
  const setters: string[] = [];
  const prompts: string[] = [];
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { provider: { processFactory(launch) {
    return rejectReply(harness.peer.processFactory(launch), () => rejectedId, code, 'Fixture rejected model setter');
  } }, script: {
    sessionNew: { sessionId, configOptions: [grokBuildConfigOption('model', 'grok-4.7')] },
    onRequest(message, notify) {
      if (message.method !== 'session/set_config_option') return undefined;
      const { value } = message.params as { value: string };
      setters.push(value);
      if (value === 'grok-4.5') {
        rejectedId = message.id;
        if (partial || independent) nativeModel = 'grok-4.6';
        if (independent) notify('session/update', { sessionId, update: {
          sessionUpdate: 'config_option_update', configOptions: [grokBuildConfigOption('model', nativeModel)],
        } });
      } else nativeModel = value;
      return { configOptions: [grokBuildConfigOption('model', nativeModel)] };
    },
    async onPrompt(turn) { prompts.push(nativeModel); return done(turn); },
  } });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const result = await session.configuration.applyConfigurationSelection({ selection: { key: 'model', expectedCatalogRevision: 1,
    expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'grok-4.5' } } });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, partial ? 'provider_failed' : 'provider_invalid_request');
  const after = (await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs)).at(-1);
  assert.equal(after?.kind === 'event' && after.event.type === 'turn.completed' && after.event.payload.outcome, 'completed');
  assert.deepEqual(prompts, [independent ? 'grok-4.6' : 'grok-4.7']);
  assert.deepEqual(setters, partial ? ['grok-4.5', 'grok-4.7'] : ['grok-4.5']);
  assert.equal(harness.peer.launches.length, 1);
});

const recorded = GROK_BUILD_RECORDED_INITIALIZE().initialize as { _meta: { modelState: unknown } };
const settings = { ...grokBuildModelState(recorded._meta.modelState), permissionModes: ['default', 'acceptEdits', 'dontAsk', 'plan'] };

for (const [version, reported] of [['1.0.77', undefined], ['1.0.88', 'default'], ['1.0.99', 'plan']] as const) {
  test(`Grok ${version} permission mode receipt depends on native evidence`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { version, effectiveSettings: settings, script: {
      initialize: (advertised) => ({ ...advertised, _meta: { ...advertised._meta as Record<string, GrokBuildJson>, agentVersion: version } }),
      sessionLoad: reported === undefined ? {} : { configOptions: [grokBuildConfigOption('permission_mode', reported)] },
    } });
    t.after(harness.cleanup);
    const session = await harness.createSession();
    assert.equal(session.configuration.kind, 'selectable');
    const result = await session.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode', expectedCatalogRevision: 1,
      expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'plan' } } });
    const confirmed = reported === 'plan';
    assert.deepEqual([result.status, result.error?.code], confirmed
      ? ['completed', undefined] : ['failed', 'grok_build_permission_mode_not_confirmed']);
    assert.deepEqual(harness.peer.launches[1]?.args, ['--permission-mode', 'plan', 'agent', 'stdio']);
    const after = (await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs)).at(-1);
    assert.equal(after?.kind === 'event' && after.event.type === 'turn.completed' && after.event.payload.outcome, 'completed');
    assert.deepEqual(harness.peer.launches.at(-1)?.args, confirmed ? ['--permission-mode', 'plan', 'agent', 'stdio'] : ['agent', 'stdio']);
  });
}

test('a correlated Grok session-load rejection settles the permission selection and preserves reuse', async (t) => {
  let loadId: string | number | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { effectiveSettings: { ...settings, permissionModes: ['default', 'auto'] },
    provider: { processFactory(launch) {
      const child = harness.peer.processFactory(launch);
      return launch.args.includes('--permission-mode')
        ? rejectReply(child, () => loadId, -32000, 'Fixture refused the replacement session') : child;
    } },
    script: { onRequest(message) {
      if (message.method !== 'session/load') return undefined;
      loadId = message.id;
      return {};
    } },
  });
  t.after(harness.cleanup);
  const session = await harness.createSession();
  assert.equal(session.configuration.kind, 'selectable');
  const result = await session.configuration.applyConfigurationSelection({ selection: { key: 'permission_mode', expectedCatalogRevision: 1,
    expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'auto' } } });
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.code, 'provider_authentication_required');
  const after = (await Array.fromAsync(session.startTurn(grokBuildTurnCommand()).outputs)).at(-1);
  assert.equal(after?.kind === 'event' && after.event.type === 'turn.completed' && after.event.payload.outcome, 'completed');
  assert.deepEqual(harness.peer.launches.map(({ args }) => args), [
    ['agent', 'stdio'], ['--permission-mode', 'auto', 'agent', 'stdio'], ['agent', 'stdio'],
  ]);
});
