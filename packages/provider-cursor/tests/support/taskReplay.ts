// ------------------------------------------------------------------------------------------------
//                taskReplay.ts - Replay Task model notices and compare them with the observation oracle
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { createCursorCollaboration } from '../../src/node/collaboration.js';
import { createCursorCredentialGuard } from '../../src/node/credentials.js';
import { createCursorDisplay } from '../../src/node/display.js';
import { createCursorIngress } from '../../src/node/ingress.js';
import { createCursorNative } from '../../src/node/native.js';
import { startCursorRun } from '../../src/node/turn.js';
import { events, sessionInput, turn } from '../support.js';
import { agentId, context, expected, nestedAgent, sources, type Exit, type Notice, type Source } from './taskModel.js';

export function taskReplay(t: TestContext) {
  let provisionalCount = 0;
  let ended = false;
  const options = { onDiagnostic({ reasonCode }: { reasonCode: string }) {
    if (reasonCode === 'cursor_task_identity_provisional') provisionalCount++;
  } };
  const display = createCursorDisplay(createCursorCredentialGuard({ kind: 'stored_login', inheritedApiKey: undefined }, options), options);
  const native = createCursorNative(options, display);
  t.after(() => native.release());

  async function actual(notices: readonly Notice[], exit: Exit, small: boolean) {
    provisionalCount = 0;
    ended = false;
    const ingress = createCursorIngress();
    const controller = new AbortController();
    const collaboration = createCursorCollaboration(display);
    const execution = startCursorRun({
      sessionId: sessionInput.sessionId, turnId: turn.turnId, cwd: sessionInput.workingDirectory,
      expectedAgentId: context.agent_id,
      manual: false, display, native, collaboration, ingress, signal: controller.signal, ...(small ? { limits: { maximumQueuedItems: 8 } } : {}),
      start: async (delta, _signal, connection) => {
        const settle = Promise.withResolvers<void>();
        return {
          async *stream() {
            try {
              for (const event of notices) {
                if (event.source === 'callback') await delta({ update: event.value });
                else if (event.source === 'connection') connection(event.value);
                else yield event.value;
              }
              ended = true;
              if (exit === 'cancel') controller.abort();
              if (exit === 'interrupt') void execution.interrupt();
              if (exit === 'close' || exit === 'dispose') {
                ingress.beginClose(false);
                execution.requestClose();
              }
            } finally { settle.resolve(); }
          },
          async wait() {
            await settle.promise;
            if (exit === 'crash') throw new Error('native executor failed');
            return { id: context.run_id, status: exit === 'end' ? 'finished' : 'cancelled' };
          },
          async cancel() {},
          async steer() { return 'revert_to_followup'; },
        };
      },
    });
    try {
      const frames: AgentProviderOutput[] = [];
      const reader = execution.outputs[Symbol.asyncIterator]();
      async function read() {
        for await (const frame of { [Symbol.asyncIterator]: () => reader }) {
          if (frame.kind === 'event' && frame.event.type === 'collaboration.updated' && frame.event.payload.node.outcome) assert(ended);
          frames.push(frame);
        }
      }
      if (exit === 'cancel') {
        await assert.rejects(read(), { name: 'AbortError' });
        await assert.rejects(reader.next(), { name: 'AbortError' });
        assert(!events(frames).some(event => event.type === 'turn.completed'));
        assert(ended);
        assert.equal(await execution.done, 'canceled');
        return undefined;
      }
      await read();
      assert(ended);
      return events(frames);
    } finally {
      await ingress.close();
      collaboration.close();
    }
  }

  async function assertTrace(symbols: readonly Source[], exit: Exit, small: boolean, key: string) {
    const target = expected(symbols, small);
    const output = await actual(symbols.flatMap((symbol, index) => sources[symbol](index)), exit, small);
    if (output === undefined) return undefined;
    const graph = output.filter((event) => event.type === 'collaboration.updated');
    const emitted = output.filter((event) => event.type === 'content.delta');
    const projections = emitted.map(({ payload }) => payload.delta).join('');
    assert.equal(projections, target.allText, key);
    assert.equal(new Set(graph.map(({ payload }) => payload.node.collaborationId)).size, target.nodes + target.nestedNodes, key);
    assert.equal(provisionalCount, target.diagnosticCount, key);
    if (target.provisionalText !== undefined) {
      const agentText = emitted.filter(({ providerRefs }) => providerRefs?.conversationId === agentId)
        .map(({ payload }) => payload.delta).join('');
      assert.equal(agentText, target.provisionalText, key);
    }
    const provisional = target.provisional
      ? graph.find(({ providerRefs }) => providerRefs?.conversationId === agentId) : undefined;
    if (target.provisionalAttached) {
      const nativeRef = graph.find(({ payload, providerRefs }) =>
        payload.node.collaborationId !== provisional?.payload.node.collaborationId && providerRefs?.conversationId === agentId)?.providerRefs?.itemId;
      const attached = graph.findLast(({ payload }) => payload.node.collaborationId === provisional?.payload.node.collaborationId);
      assert(nativeRef && provisional?.providerRefs?.itemId !== nativeRef, key);
      assert.equal(attached?.providerRefs?.itemId, nativeRef, key);
    }
    const settlements = graph.filter(({ payload }) => payload.node.outcome);
    const nestedOutcomes = settlements.filter(({ providerRefs }) => providerRefs?.conversationId === nestedAgent);
    assert.deepEqual(nestedOutcomes.map(({ payload }) => payload.node.outcome?.kind), target.nestedOutcome ? [target.nestedOutcome] : [], key);
    const callOutcome = settlements.filter(({ payload, providerRefs }) =>
      payload.node.collaborationId !== provisional?.payload.node.collaborationId && providerRefs?.conversationId !== nestedAgent);
    const provisionalOutcome = settlements.filter(({ payload }) => payload.node.collaborationId === provisional?.payload.node.collaborationId);
    assert.deepEqual(callOutcome.map(({ payload }) => payload.node.outcome?.kind), target.callOutcome ? [target.callOutcome] : [], key);
    assert.deepEqual(provisionalOutcome.map(({ payload }) => payload.node.outcome?.kind),
      target.provisionalOutcome ? [target.provisionalOutcome] : [], key);
    for (const settlement of settlements) {
      const isNested = settlement.providerRefs?.conversationId === nestedAgent;
      const last = emitted.findLast(({ providerRefs }) => (providerRefs?.conversationId === nestedAgent) === isNested);
      if (last) assert(output.indexOf(settlement) > output.indexOf(last), key);
    }
    const started = output.filter((event) => event.type === 'item.started');
    const completed = output.filter((event) => event.type === 'item.completed');
    assert.deepEqual(started.map(({ payload }) => payload.itemId).sort(), completed.map(({ payload }) => payload.itemId).sort(), key);
    return output;
  }

  return { actual, assertTrace, provisionalCount: () => provisionalCount };
}
