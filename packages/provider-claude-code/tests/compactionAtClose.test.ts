// ------------------------------------------------------------------------------------------------
//                compactionAtClose.test.ts - A compaction item open when the session closes still completes, once
// ------------------------------------------------------------------------------------------------
// Claude showed the compaction started, then the session closes before Claude ends it, with the operation's caller waiting or gone and
// Claude holding the turn or answering close's interrupt. Raw: the turn's own teardown completes the item and the operation's callback
// receives it. Registry: the runtime completes it at its stop and refuses the provider's later copy, so it is never completed twice.

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentProviderOutput } from '@agen-ai/agent-runtime';

import { config, invocation, recorded } from './support/compaction.js';
import { result } from './support/planPeer.js';
import { INITIALIZE, openRealPeer, PEER_SESSION, peerUuid, type ScriptedClaudeCodePeerStep, until } from './support/realPeer.js';

const compactRow = (recorded(config, 'supportedCommands')[0]!.result as { name: string }[]).find((row) => row.name === 'compact')!;
const withCompact = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, commands: [compactRow] } } };
const compacting = { type: 'system', subtype: 'status', status: 'compacting', session_id: PEER_SESSION, uuid: peerUuid(31_000) };
const item = (output: AgentProviderOutput) => (output.kind === 'event' && output.event.type.startsWith('item.')
  ? { type: output.event.type, ...(output.event.payload as { itemId: string; itemKind: string; status: string }) } : undefined);

for (const direct of [true, false]) for (const leaves of [false, true]) for (const claude of ['holds the turn', 'answers the interrupt'] as const) {
  const route = direct ? 'raw' : 'registry';
  test(`${route}: a compaction item open at close completes once, its caller ${leaves ? 'gone' : 'waiting'}, Claude ${claude}`, { timeout: 30_000 }, async (t) => {
    const ending: ScriptedClaudeCodePeerStep[] = claude === 'holds the turn' ? [{ pause: 5_000 }]
      : [{ respond: 'interrupt' }, { pause: 200 }, { write: result('compact-prompt', 1) }];
    const peer = await openRealPeer(t, { responses: { initialize: [withCompact] }, steps: [{ awaitUser: 'compact-prompt' },
      { write: { type: 'command_lifecycle', state: 'started', command_uuid: 'compact-prompt' } }, { write: compacting },
      { awaitControl: 'interrupt' }, ...ending] }, { limits: { interruptGraceMs: 1_000 } }, direct);
    const session = await peer.session();
    if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
    const revision = (await session.operations.listOperations()).operations[0]!.revision;
    const caller = new AbortController();
    const items: NonNullable<ReturnType<typeof item>>[] = [];
    const operation = Promise.resolve(session.operations.invokeOperation({ ...invocation('compact-at-close', revision), signal: caller.signal,
      onOutput: (output) => { const entry = item(output); if (entry) items.push(entry); } })).then(({ status }) => status, (error: Error) => error.name);
    await until(() => items.some((entry) => entry.type === 'item.started'));
    if (leaves) {
      caller.abort();
      assert.equal(await operation, 'accepted');
    }
    await session.close({ reason: 'shutdown' });
    await operation;
    await new Promise<void>((resolve) => setTimeout(resolve, 300));
    const [started] = items;
    assert.equal(started?.itemKind, 'context_compaction');
    const completed = items.filter((entry) => entry.type === 'item.completed');
    assert.equal(completed.length, 1, JSON.stringify(items));
    assert.equal(completed[0]!.itemId, started!.itemId);
    assert.ok(['canceled', 'failed'].includes(completed[0]!.status), completed[0]!.status);
  });
}
