// ------------------------------------------------------------------------------------------------
//                mcpAuthHoldTurns.test.ts - Held MCP results publish in their own turn
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgentTurnId, type AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { InteractionUpdate } from '@cursor/sdk';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk, type CursorSdkFixtureRow } from '../src/testing/index.js';
import { collect, definition, events, sessionInput, turn } from './support.js';
import { pausedReader, smallQueue } from './support/cutReplay.js';
import { local } from './support/installed.js';
import { slowStore } from './support/mcpAuthStore.js';
import { compatibility } from './support/recordings.js';

const args = { providerIdentifier: 'file-server', toolName: 'probe', args: {} };
const result = (callId: string) => ({ status: 'success', value: { content: [{ text: { text: 'result of ' + callId } }], isError: false } });
const mcpResult = (callId: string) => ({ type: 'tool-call-completed', callId, modelCallId: 'model',
  toolCall: { type: 'mcp', args, result: result(callId) } }) as unknown as InteractionUpdate;
const turnOf = (index: number) => ({ ...turn, turnId: parseAgentTurnId(`turn:held-mcp-${index}`) });
const text = (rows: readonly AgentEvent[]) => rows.flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join('');
const mcpCalls = (rows: readonly AgentEvent[]) => rows.flatMap((row) => row.type === 'item.completed'
  && row.payload.itemKind === 'mcp_tool_call' ? [row.providerRefs?.itemId] : []);
const outcome = (rows: readonly AgentEvent[]) => rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome;

// The reader takes the first output, then waits before reading the rest.
async function readPausing(outputs: AsyncIterable<AgentProviderOutput>, pause: number) {
  const rows: AgentProviderOutput[] = [];
  for await (const output of outputs) {
    rows.push(output);
    if (rows.length === 1) await delay(pause);
  }
  return events(rows);
}

test('an MCP result publishes in its own turn while the reader is paused', { timeout: 20_000 }, async (t) => {
  await slowStore(t, 300);
  let turns = 0;
  const installed = await local(t, async (send) => {
    const index = ++turns;
    await send({ type: 'text-delta', text: `Turn ${index}. ` });
    await send(mcpResult(`call-${index}`));
    await send({ type: 'text-delta', text: `END ${index}` });
  }, undefined, { limits: { maximumQueuedItems: 8 } });
  const session = await installed.instance.adapter.createSession(installed.input);
  for (const index of [1, 2]) {
    const rows = await readPausing(session.startTurn(turnOf(index)).outputs, 1_500);
    assert.deepEqual(mcpCalls(rows), [`call-${index}`], `turn ${index}`);
    assert.match(text(rows), new RegExp(`END ${index}$`, 'u'), `turn ${index}`);
    assert.equal(rows.at(-1)?.type, 'turn.completed');
    assert.equal(outcome(rows), 'completed');
  }
});

test("a later re-read never publishes ahead of an earlier one's results the reader has not taken", { timeout: 20_000 }, async (t) => {
  const store = await slowStore(t, 300);
  const native = ['A0,', ...Array.from({ length: 12 }, (_, part) => `A${part + 1},`), ...Array.from({ length: 4 }, (_, part) => `B${part + 1},`), 'END'];
  const installed = await local(t, async (send) => {
    await send({ type: 'text-delta', text: native[0]! });
    const reread = store.next();
    await send(mcpResult('call-a'));
    await reread;
    // More text than the eight-item bound, then a second call, all while the first call's re-read runs.
    for (const part of native.slice(1, 13)) await send({ type: 'text-delta', text: part });
    await send(mcpResult('call-b'));
    for (const part of native.slice(13)) await send({ type: 'text-delta', text: part });
  }, undefined, { limits: { maximumQueuedItems: 8 } });
  const session = await installed.instance.adapter.createSession(installed.input);
  const rows = await readPausing(session.startTurn(turnOf(1)).outputs, 1_500);
  assert.equal(text(rows), native.join(''));
  assert.deepEqual(mcpCalls(rows), ['call-a', 'call-b']);
  assert.equal(rows.at(-1)?.type, 'turn.completed');
});

test('two MCP results in a turn both publish before it completes', { timeout: 20_000 }, async (t) => {
  await slowStore(t, 300);
  let turns = 0;
  const installed = await local(t, async (send) => {
    const index = ++turns;
    await send(mcpResult(`call-${index}-a`));
    await send(mcpResult(`call-${index}-b`));
    await send({ type: 'text-delta', text: `END ${index}` });
  }, undefined, { limits: { maximumQueuedItems: 2 } });
  const session = await installed.instance.adapter.createSession(installed.input);
  for (const index of [1, 2, 3]) {
    const rows = events(await collect(session.startTurn(turnOf(index)).outputs));
    assert.deepEqual(mcpCalls(rows), [`call-${index}-a`, `call-${index}-b`], `turn ${index}`);
    assert.match(text(rows), new RegExp(`END ${index}$`, 'u'));
    assert.equal(rows.at(-1)?.type, 'turn.completed');
  }
});

test('an MCP result queued behind an observation waiting for its identity publishes before the turn completes', { timeout: 20_000 }, async (t) => {
  await slowStore(t, 150);
  for (const ordered of [false, true]) {
    const callId = 'behind-unattributed';
    const sdk = createScriptedCursorSdk({ ...compatibility, result: { id: compatibility.result.id, status: 'finished' }, rows: [
      // A Task message from an agent no Task names yet holds the queue head, so later writes are acknowledged unread.
      { source: 'message', payload: { type: 'task', agent_id: 'unattributed-child', run_id: compatibility.result.id, status: 'running', text: 'Child output' } },
      { source: 'delta', payload: { type: 'tool-call-completed', callId, modelCallId: 'model', toolCall: { type: 'mcp', args, result: result(callId) } } },
      { source: 'delta', payload: { type: 'text-delta', text: 'END' } },
    ] }, { ordered });
    const instance = await createCursorProviderDriver({ sdk: async () => sdk, settingSources: [] }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const rows = events(await collect(session.startTurn(turnOf(1)).outputs));
      assert.deepEqual(mcpCalls(rows), [callId], `ordered=${ordered}`);
      assert(text(rows).includes('END'));
      assert.equal(rows.at(-1)?.type, 'turn.completed');
    } finally { await instance.dispose(); }
  }
});

// Each MCP call reaches the provider as a delta and as its stream message mirror,
// between enough text for a paused reader to hold back Cursor's callbacks.
function rows(index: number, calls: number): CursorSdkFixtureRow[] {
  const context = { agent_id: compatibility.agentId, run_id: compatibility.result.id };
  const texts = (label: string) => Array.from({ length: 6 }, (_, part): CursorSdkFixtureRow =>
    ({ source: 'delta', payload: { type: 'text-delta', text: `${label}${part},` } }));
  return [
    ...Array.from({ length: calls }, (_, call): CursorSdkFixtureRow[] => {
      const callId = `call-${index}-${call}`;
      return [
        ...texts(`T${index}.${call}.`),
        { source: 'delta', payload: { type: 'tool-call-completed', callId, modelCallId: 'model', toolCall: { type: 'mcp', args, result: result(callId) } } },
        { source: 'message', payload: { ...context, type: 'tool_call', call_id: callId, name: 'mcp', status: 'completed', args, result: result(callId) } },
      ] as CursorSdkFixtureRow[];
    }).flat(),
    ...texts(`T${index}.end.`),
    { source: 'delta', payload: { type: 'text-delta', text: `END ${index}` } },
  ];
}
const nativeText = (index: number, calls: number) => rows(index, calls)
  .flatMap((row) => row.source === 'delta' && row.payload.type === 'text-delta' ? [row.payload.text] : []).join('');
const callIds = (index: number, calls: number) => Array.from({ length: calls }, (_, call) => `call-${index}-${call}`);

test('held MCP results stay in their turn through every release path (paused reader, eight items)', { timeout: 60_000 }, async (t) => {
  const store = await slowStore(t, 150);
  const outcomes = new Map<string, number>();
  let cases = 0;
  for (const calls of [1, 2]) for (const ordered of [false, true]) for (const action of ['resume', 'interrupt', 'close'] as const) {
    const label = JSON.stringify({ calls, ordered, action });
    const fixtures = [1, 2].map((index) => ({ ...compatibility, rows: rows(index, calls), result: { id: compatibility.result.id, status: 'finished' as const } }));
    const scripted = fixtures.map((fixture) => createScriptedCursorSdk(fixture, { ordered }));
    let sends = 0;
    const sdk = { ...scripted[0]!, Agent: { ...scripted[0]!.Agent, async create(...options: Parameters<typeof scripted[0]['Agent']['create']>) {
      const agents = await Promise.all(scripted.map((each) => each.Agent.create(...options)));
      return { ...agents[0]!, send: (...input: Parameters<typeof agents[0]['send']>) => agents[sends++]!.send(...input) };
    } } };
    const instance = await createCursorProviderDriver({ sdk: async () => sdk, limits: smallQueue, settingSources: [] }).materialize(definition);
    try {
      const session = await instance.adapter.createSession(sessionInput);
      const entered = Promise.withResolvers<void>();
      const before = store.opens;
      const execution = session.startTurn({ ...turnOf(1), onProviderExecutionStarted: entered.resolve });
      await entered.promise;
      await pausedReader();
      let control: Promise<unknown> | undefined;
      if (action === 'interrupt') {
        assert(session.interruption.kind === 'supported');
        control = Promise.resolve(session.interruption.interruptTurn({ turnId: turnOf(1).turnId, reason: 'user_requested' }));
      } else if (action === 'close') control = Promise.resolve(session.close({ reason: 'other' }));
      const first = action === 'resume' ? await readPausing(execution.outputs, 400) : events(await collect(execution.outputs));
      await control;
      assert.equal(first.at(-1)?.type, 'turn.completed', label);
      const ended = `${action}: ${outcome(first)}`;
      outcomes.set(ended, (outcomes.get(ended) ?? 0) + 1);
      const published = text(first);
      if (action === 'resume' || outcome(first) === 'completed') {
        assert.equal(outcome(first), 'completed', label);
        assert.equal(published, nativeText(1, calls), label);
        assert.deepEqual(mcpCalls(first), callIds(1, calls), label);
        // The turn's preflight reads the stores once, then each MCP call re-reads them once.
        if (action === 'resume') assert.equal(store.opens - before, calls + 1, label);
      } else {
        assert.equal(outcome(first), 'canceled', label);
        assert(nativeText(1, calls).startsWith(published), label);
        assert.deepEqual(mcpCalls(first), callIds(1, calls).slice(0, mcpCalls(first).length), label);
      }
      if (action !== 'close') {
        const second = events(await collect(session.startTurn(turnOf(2)).outputs));
        assert.deepEqual(mcpCalls(second), callIds(2, calls), label);
        assert.equal(text(second), nativeText(2, calls), label);
        assert.equal(outcome(second), 'completed', label);
      }
      cases++;
    } finally { await instance.dispose(); }
  }
  assert.equal(cases, 12);
  t.diagnostic(JSON.stringify(Object.fromEntries(outcomes)));
});
