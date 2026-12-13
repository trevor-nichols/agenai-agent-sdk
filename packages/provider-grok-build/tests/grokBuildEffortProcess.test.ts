// ------------------------------------------------------------------------------------------------
//                grokBuildEffortProcess.test.ts - Whole process menus across opening and replacement
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { parseAgentInstanceId, parseAgentOperationId, parseAgentOperationInvocationId, parseAgentProviderConversationId,
  parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';
import { createGrokBuildProviderDriver, type GrokBuildProcessFactory } from '@agen-ai/provider-grok-build/node';
import { createGrokBuildAdapterHarness, grokBuildSessionContext } from './support/grokBuildAdapterTestHarness.js';
import { grokBuildOpening, initializeWith, instanceCatalog } from './support/grokBuildReasoningEfforts.js';
import {
  A, B, PLAIN, X, OMITTED, completedTurn, configReply, effortWrite, eventTypes, modelState, newReply,
  plainModel, select, setters, turn, warnings, withoutEffort,
} from './support/grokBuildWritePaths.js';

// W9, W13, R2 (T3). Compare narrower load evidence with all the ways a load can leave the menu unknown or unchanged.
for (const kind of ['narrower list', 'no model state', 'empty list', 'missing row', 'incomplete row'] as const) {
  test(`Grok load effort uses the whole latest list (${kind})`, async (t) => {
    const narrowed = modelState(B, withoutEffort(B));
    const loaded = {
      'narrower list': narrowed,
      'no model state': undefined,
      'empty list': { currentModelId: B, availableModels: [] },
      'missing row': { currentModelId: B, availableModels: modelState(B).availableModels.filter(({ modelId }) => modelId !== B) },
      'incomplete row': modelState(B, { modelId: B, name: 'Grok 4.6', _meta: { supportsReasoningEffort: false, reasoningEfforts: [] } }),
    }[kind];
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(B, X),
      script: {
        initialize: initializeWith(kind === 'narrower list' ? modelState(B) : narrowed),
        sessionLoad: { ...configReply(B, 'low'), ...(loaded === undefined ? {} : { models: loaded }) },
      },
    });
    t.after(harness.cleanup);
    const [opened] = await Promise.allSettled([harness.openSession()]);
    const omit = kind === 'narrower list' || kind === 'no model state';
    assert.deepEqual(setters(harness.peer), omit ? [] : [effortWrite(X)]);
    if (opened.status === 'rejected') throw opened.reason;
    assert.deepEqual(warnings(await completedTurn(opened.value)).map(({ code }) => code), omit ? [OMITTED] : []);
  });
}

// W9, W13 (T15). The refresh is injected during authentication, after initialize and before the rowless load.
test('a refresh received during authenticate replaces initialize for a subsequent rowless Grok load', async (t) => {
  const harness = createGrokBuildAdapterHarness('scripted', [], [], {
    configuration: grokBuildOpening(A, X),
    script: {
      sessionLoad: configReply(A, 'high'),
      onRequest(message, notify) {
        if (message.method === 'authenticate') notify('_x.ai/models/update', modelState(A, withoutEffort(A)));
        return undefined;
      },
    },
  });
  t.after(harness.cleanup);
  const session = await harness.openSession();
  assert.deepEqual(harness.peer.received.slice(0, 3).map(({ method }) => method), ['initialize', 'authenticate', 'session/load']);
  assert.deepEqual(setters(harness.peer), []);
  assert.deepEqual(warnings(await completedTurn(session)).map(({ code }) => code), [OMITTED]);
});

// W7, W5, R1 (T5, T17). A selection carries its own collector through the replacement process.
for (const listed of [true, false]) {
  test(`a Grok permission replacement consults its new load menu (listed: ${listed})`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, X),
      script: { sessionNew: newReply(A, X),
        sessionLoad: { ...configReply(A, 'low', 'auto'), models: listed ? modelState(A) : modelState(A, withoutEffort(A)) } },
    });
    t.after(harness.cleanup);
    await instanceCatalog(harness);
    const session = await harness.createSession();
    const before = harness.peer.received.length;
    const receipt = await select(session, 'permission_mode', 'auto');
    assert.deepEqual(harness.peer.received.slice(before).filter(({ method }) => method === 'session/load').map(({ params }) =>
      (params as { sessionId: string }).sessionId), [session.binding.conversationId]);
    assert.deepEqual(setters(harness.peer, before), listed ? [effortWrite(X)] : []);
    assert.equal(receipt.status, 'completed');
    assert.deepEqual(warnings(receipt.outputs).map(({ code }) => code), listed ? [] : [OMITTED]);
    assert.deepEqual(warnings(await completedTurn(session)), []);
  });
}

const branchId = 'grok-write-paths-child';

async function openBranch(harness: ReturnType<typeof createGrokBuildAdapterHarness>): Promise<AgentProviderSession> {
  const { adapter } = await harness.instance;
  const branching = adapter.branching;
  assert.equal(branching.kind, 'through_turn');
  const { workspaceRoot } = harness;
  const conversationId = parseAgentProviderConversationId('grok-write-paths-source');
  const turnId = parseAgentTurnId('grok-fork-anchor');
  const scope = createHash('sha256').update(JSON.stringify([conversationId, turnId, 0, workspaceRoot])).digest('base64url');
  const historyAnchor = parseAgentProviderHistoryAnchor(`grok-fork-v1:0:${scope}:${Buffer.from(workspaceRoot).toString('base64url')}`);
  return branching.branchSession({
    ...grokBuildSessionContext(grokBuildOpening(PLAIN, X), workspaceRoot),
    sessionId: parseAgentSessionId('grok-effort-branch'),
    source: {
      sessionId: parseAgentSessionId('grok-effort-source'),
      binding: { conversationId },
      throughTurn: { turnId, historyAnchor },
    },
    onBindingCreated() {},
  });
}

// W1, W9, W10, W13, R2 (T10). The child session uses its own freshly reported model rows.
for (const route of ['new with rows', 'new without rows', 'resume', 'fork-then-load'] as const) {
  test(`a Grok ${route} opening omits effort on a native non-reasoning model and reports it on its first turn`, async (t) => {
    const native = modelState(PLAIN, plainModel());
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(PLAIN, X),
      script: {
        initialize: initializeWith(route === 'new without rows' ? native : modelState(A)),
        sessionNew: route === 'new without rows'
          ? { sessionId: newReply(PLAIN, undefined, native).sessionId, ...configReply(PLAIN, undefined) } : newReply(PLAIN, undefined, native),
        sessionLoad: { ...configReply(PLAIN, undefined), models: native },
        onRequest(message) {
          if (message.method !== '_x.ai/session/fork') return;
          // Source-derived fork reply (Grok Build 1.0.45 source, session/fork.rs:38-46,153-161).
          const { sourceSessionId, newCwd } = message.params as { sourceSessionId: string; newCwd: string };
          return { newSessionId: branchId, parentSessionId: sourceSessionId, newCwd };
        },
      },
    });
    t.after(harness.cleanup);
    const [opened] = await Promise.allSettled([route === 'fork-then-load' ? openBranch(harness)
      : route === 'resume' ? harness.openSession() : harness.createSession()]);
    if (opened.status === 'fulfilled' && route === 'fork-then-load') t.after(() => opened.value.close({ reason: 'idle' }));
    assert.deepEqual(setters(harness.peer), []);
    if (opened.status === 'rejected') throw opened.reason;
    if (route === 'fork-then-load') {
      assert.equal(opened.value.binding.conversationId, branchId);
      assert.deepEqual(harness.peer.received.filter(({ method }) => method === '_x.ai/session/fork' || method === 'session/load')
        .map(({ method }) => method), ['_x.ai/session/fork', 'session/load']);
    }
    assert.deepEqual(warnings(await completedTurn(opened.value)).map(({ code }) => code), [OMITTED]);
    assert.deepEqual(warnings(await completedTurn(opened.value, 'write-path-second')), []);
  });
}

// W7, W9b, W9c, R2 (T11). No consumer drains the pending notice until it can emit turn.started.
for (const route of ['turn restart', 'restart before turn.started', 'idle compaction'] as const) {
  test(`a Grok ${route} keeps omissions for the next started turn`, async (t) => {
    let restarted = false;
    let failAuthorityOnce = route === 'restart before turn.started';
    const configuration = grokBuildOpening(A, X);
    const processFactory: GrokBuildProcessFactory = (launch) => {
      const child = harness.peer.processFactory(launch);
      return { ...child, assertAlive() {
        child.assertAlive();
        if (restarted && failAuthorityOnce) {
          failAuthorityOnce = false;
          // Injected failure after settings have settled, before the turn can acquire its reservation.
          throw new Error('fixture restart authority check failed');
        }
      } };
    };
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration,
      provider: { processFactory },
      script: { sessionNew: newReply(A, X), sessionLoad: { ...configReply(A, 'low'), models: modelState(A, withoutEffort(A)) } },
    });
    t.after(harness.cleanup);
    const session = route !== 'restart before turn.started' ? await harness.createSession() : await (async () => {
      // The runtime fences a handle whose entered turn throws. The provider SPI can observe its queued warning on reuse.
      const driver = createGrokBuildProviderDriver({ binaryPath: harness.binaryPath, processFactory,
        catalogWorkingDirectory: harness.workspaceRoot, env: { HOME: harness.workspaceRoot, PATH: '/usr/bin:/bin' } });
      const instance = await driver.materialize({
        instanceId: parseAgentInstanceId('grok-effort-failed-restart'), providerKey: driver.providerKey, driverConfiguration: {},
      });
      const raw = await instance.adapter.createSession({ ...grokBuildSessionContext(configuration, harness.workspaceRoot), onBindingCreated() {} });
      t.after(async () => { try { await raw.close({ reason: 'idle' }); } finally { await instance.dispose?.(); } });
      return raw;
    })();
    // Injected exit of the already settled process.
    harness.peer.exit(1);
    await setImmediate();
    restarted = true;
    const before = harness.peer.received.length;
    let outputs: readonly AgentProviderOutput[];
    if (route === 'idle compaction') {
      assert.equal(session.operations.kind, 'supported');
      const invocationId = parseAgentOperationInvocationId('effort-idle-compact');
      const observed: AgentProviderOutput[] = [];
      const [compacted] = await Promise.allSettled([session.operations.invokeOperation({
        invocation: { invocationId, operationId: parseAgentOperationId('compact-context'), expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('effort-compaction'),
        onOutput(output) { observed.push(output); },
      })]);
      assert.deepEqual(setters(harness.peer, before), []);
      if (compacted.status === 'rejected') throw compacted.reason;
      assert.deepEqual(compacted.value, { invocationId, status: 'completed' });
      assert.deepEqual(warnings(observed), []);
      outputs = await completedTurn(session);
    } else if (route === 'restart before turn.started') {
      const observed: AgentProviderOutput[] = [];
      const [first] = await Promise.allSettled([(async () => {
        for await (const output of session.startTurn({
          turnId: parseAgentTurnId('effort-before-start'), interactionMode: 'default', parts: [{ type: 'text', text: 'Prepare turn' }],
        }).outputs) observed.push(output);
      })()]);
      assert.deepEqual(setters(harness.peer, before), []);
      assert.equal(first.status, 'rejected');
      assert.match(String(first.reason), /fixture restart authority check failed/u);
      assert.deepEqual(eventTypes(observed), []);
      outputs = await completedTurn(session);
    } else {
      const [first] = await Promise.allSettled([completedTurn(session)]);
      assert.deepEqual(setters(harness.peer, before), []);
      if (first.status === 'rejected') throw first.reason;
      outputs = first.value;
    }
    assert.equal(harness.peer.received.slice(before).filter(({ method }) => method === 'session/load').length, 1);
    assert.deepEqual(warnings(outputs).map(({ code }) => code), [OMITTED]);
  });
}

// R1, R2, R3 (T13). The pending opening warning survives an unrelated idle selection and both start paths.
for (const failedStart of [false, true]) {
  test(`the opening omission belongs to the first started Grok turn (failed start: ${failedStart})`, async (t) => {
    const harness = createGrokBuildAdapterHarness('scripted', [], [], {
      configuration: grokBuildOpening(A, X),
      script: { sessionNew: newReply(A, X, modelState(A, withoutEffort(A))),
        requestError: (message) => failedStart && message.method === 'session/set_mode' ? -32602 : undefined },
    });
    t.after(harness.cleanup);
    await instanceCatalog(harness);
    const session = await harness.createSession();
    const receipt = await select(session, 'model', A);
    assert.equal(receipt.status, 'completed');
    assert.deepEqual(warnings(receipt.outputs), []);
    const outputs = failedStart ? await turn(session, 'effort-failed-start', 'plan') : await completedTurn(session);
    const events = eventTypes(outputs);
    assert.deepEqual(events.filter((type) => ['turn.started', 'runtime.warning', 'turn.completed'].includes(type)),
      ['turn.started', 'runtime.warning', 'turn.completed']);
    assert.deepEqual(warnings(outputs).map(({ code }) => code), [OMITTED]);
    const terminal = outputs.findLast((output) => output.kind === 'event' && output.event.type === 'turn.completed');
    assert.equal(terminal?.kind === 'event' && terminal.event.type === 'turn.completed' && terminal.event.payload.outcome,
      failedStart ? 'failed' : 'completed');
  });
}
