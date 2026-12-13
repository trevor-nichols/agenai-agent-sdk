// ------------------------------------------------------------------------------------------------
//                grokBuildEffortHandoff.test.ts - Omission delivery at the direct driver interface
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver, type GrokBuildProviderOptions } from '@agen-ai/provider-grok-build/node';
import { createScriptedGrokBuildProcess, writeScriptedGrokBuildExecutable, type GrokBuildPeerScript } from '@agen-ai/provider-grok-build/testing';
import { createCleanupScope } from '@agen-ai/provider-kit';
import { grokBuildSessionContext, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import { grokBuildOpening } from './support/grokBuildReasoningEfforts.js';
import { A, X, OMITTED, completedTurn, configReply, effortWrite, modelState, newReply, select, setters, warnings,
  withoutEffort } from './support/grokBuildWritePaths.js';

async function openDirect(t: TestContext, script: GrokBuildPeerScript, options: Pick<GrokBuildProviderOptions, 'displayPolicy' | 'credentials'>) {
  const cwd = await mkdtemp(join(tmpdir(), 'grok-effort-handoff-'));
  const cleanup = createCleanupScope();
  t.after(cleanup.dispose);
  cleanup.defer(() => rm(cwd, { recursive: true, force: true }));
  const peer = createScriptedGrokBuildProcess(script);
  const binaryPath = await writeScriptedGrokBuildExecutable({ directory: cwd });
  const driver = createGrokBuildProviderDriver({ ...options, binaryPath, processFactory: peer.processFactory,
    catalogWorkingDirectory: cwd, env: { HOME: cwd, PATH: '/usr/bin:/bin' }, limits: { cancelGraceMs: 50 },
  });
  const instance = await driver.materialize({
    instanceId: parseAgentInstanceId('grok-effort-handoff'), providerKey: driver.providerKey, driverConfiguration: {},
  });
  cleanup.defer(async () => { await instance.dispose?.(); });
  const session = await instance.adapter.createSession({ ...grokBuildSessionContext(grokBuildOpening(A, X), cwd), onBindingCreated() {} });
  cleanup.defer(async () => { await session.close({ reason: 'idle' }); });
  return { session, peer };
}

const narrow = () => modelState(A, withoutEffort(A));
const credential = { apiKey: 'fixture-handoff-key' } as const;
const refreshEffortMenu: GrokBuildPeerScript = {
  sessionNew: newReply(A, X),
  async onPrompt({ notify }) {
    // Injected schedule: the model menu narrows while the session still holds its selected effort.
    notify('_x.ai/models/update', narrow());
    return { stopReason: 'end_turn' };
  },
};

// W2, R1: an immediately aborted no-write selection, and a wait withdrawn as its warning is built.
for (const withdrawal of ['immediate', 'during publication'] as const) {
  test(`a withdrawn Grok selection leaves its first warning available (${withdrawal})`, async (t) => {
    const canceled = new AbortController();
    const { session, peer } = await openDirect(t, refreshEffortMenu, withdrawal === 'immediate' ? {} : {
      credentials: credential,
      displayPolicy(value, { field }) {
        if (field === 'setting.kept') canceled.abort();
        return value;
      },
    });
    assert.deepEqual(warnings(await completedTurn(session)), []);
    const control = session.configuration;
    assert.equal(control.kind, 'selectable');
    const selection = { key: 'model', expectedCatalogRevision: 1, expectedFieldRevision: 1,
      value: { fieldKind: 'single_select', optionId: A } } as const;
    const first = Promise.resolve(control.applyConfigurationSelection({ selection, signal: canceled.signal }));
    let handed = 0;
    if (withdrawal === 'immediate') {
      canceled.abort();
      await assert.rejects(first, { name: 'AbortError' });
    } else {
      handed = warnings((await first).outputs).length;
      assert.equal(canceled.signal.aborted, true);
    }
    const retry = await control.applyConfigurationSelection({ selection });
    const repeat = await control.applyConfigurationSelection({ selection });
    assert.deepEqual({ handed, retry: retry.status, warnings: warnings(retry.outputs).map(({ code }) => code),
      repeat: repeat.status, repeated: warnings(repeat.outputs), setters: setters(peer),
    }, { handed: 0, retry: 'completed', warnings: [OMITTED], repeat: 'completed', repeated: [], setters: [] });
  });
}

// W11, R1: only committing an explicit effort ends the default interval that already reported its restore omission.
test('an aborted no-write effort selection preserves the delivered Grok default restore warning', async (t) => {
  const { session, peer } = await openDirect(t, refreshEffortMenu, {});
  await completedTurn(session);
  assert.equal((await select(session, 'reasoning_effort', 'low')).status, 'completed');
  const first = await select(session, 'reasoning_effort', 'grok-default');
  assert.equal(first.status, 'completed');
  assert.deepEqual(warnings(first.outputs).map(({ code }) => code), [OMITTED]);
  assert.deepEqual(setters(peer), [effortWrite('low')]);
  const before = peer.received.length;

  const control = session.configuration;
  assert.equal(control.kind, 'selectable');
  const canceled = new AbortController();
  const attempt = Promise.resolve(control.applyConfigurationSelection({ signal: canceled.signal, selection: {
    key: 'reasoning_effort', expectedCatalogRevision: 1, expectedFieldRevision: 1,
    value: { fieldKind: 'single_select', optionId: 'low' },
  } }));
  canceled.abort();
  await assert.rejects(attempt, { name: 'AbortError' });
  const repeated = await select(session, 'model', A);
  assert.equal(repeated.status, 'completed');
  assert.deepEqual(setters(peer, before), []);
  assert.deepEqual(warnings(repeated.outputs), []);

  assert.equal((await select(session, 'reasoning_effort', 'low')).status, 'completed');
  const second = await select(session, 'reasoning_effort', 'grok-default');
  assert.equal(second.status, 'completed');
  assert.deepEqual(warnings(second.outputs).map(({ code }) => code), [OMITTED]);
  assert.deepEqual(setters(peer, before), []);
});

// W1, R2: withdraw the provider reader while its first warning is being prepared, before next() resolves.
test('a Grok turn reader that withdraws during warning publication leaves the opening warning pending', async (t) => {
  let withdraw: (() => void) | undefined;
  let closing: Promise<IteratorResult<AgentProviderOutput>> | undefined;
  const { session, peer } = await openDirect(t, { sessionNew: newReply(A, X, narrow()),
    sessionLoad: { ...configReply(A, X), models: narrow() },
  }, {
    credentials: credential,
    displayPolicy(value, { field }) {
      if (field === 'setting.kept') withdraw?.();
      return value;
    },
  });
  const reader = session.startTurn(grokBuildTurnCommand()).outputs[Symbol.asyncIterator]();
  for (;;) {
    const step = await reader.next();
    assert.equal(step.done, false);
    if (step.value.kind === 'event' && step.value.event.type === 'turn.started') break;
  }
  withdraw = () => {
    withdraw = undefined;
    closing = Promise.resolve(reader.return!());
  };
  let abandoned = await reader.next();
  while (!closing && !abandoned.done) abandoned = await reader.next();
  assert.ok(closing, 'The caller must withdraw while its omission pull is pending.');
  await closing;
  const next = await completedTurn(session, 'after-withdrawal');
  const again = await completedTurn(session, 'after-delivery');
  assert.deepEqual({ withdrawn: abandoned.done, next: warnings(next).map(({ code }) => code), again: warnings(again), setters: setters(peer) },
    { withdrawn: true, next: [OMITTED], again: [], setters: [] });
});
