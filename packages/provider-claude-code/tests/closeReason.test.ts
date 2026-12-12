// ------------------------------------------------------------------------------------------------
//                closeReason.test.ts - The registry's own close stopping a reader or an operation is close's, not a departure
// ------------------------------------------------------------------------------------------------
// Through the registry, close aborts a running turn's signal and the compaction's operation signal with its marked reason before it
// calls the provider's close. What the turn or compaction sent is then close's: a waiting close caller observes its settlement, and only
// a close caller that leaves first makes it one late report. The raw route never sees that reason; its reader or operation observes it.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { config, invocation, recorded } from './support/compaction.js';
import { result } from './support/planPeer.js';
import { controlsIn, INITIALIZE, openRealPeer, until, userFramesIn } from './support/realPeer.js';

const late = (reports: readonly ClaudeCodeDiagnostic[]) => reports.filter((report) => report.reasonCode === 'claude_code_abandoned_call_settled')
  .map(({ operation, outcome }) => `${operation}:${outcome}`).sort();
const compactRow = (recorded(config, 'supportedCommands')[0]!.result as { name: string }[]).find((row) => row.name === 'compact')!;
const withCompact = { ...INITIALIZE, response: { ...INITIALIZE.response, response: { ...INITIALIZE.response.response, commands: [compactRow] } } };
const settled = (work: Promise<unknown>) => work.then(() => 'resolved', (error: Error) => error.name);

for (const direct of [true, false]) for (const kind of ['turn', 'compaction'] as const) for (const leaves of [false, true]) {
  const route = direct ? 'raw' : 'registry';
  const written = kind === 'turn' ? 'prompt' : 'compact';
  test(`${route}: close while a ${kind} runs, its caller ${leaves ? 'leaving before Claude answers' : 'waiting'}: what the ${kind} sent is observed once`,
    { timeout: 30_000 }, async (t) => {
      const reports: ClaudeCodeDiagnostic[] = [];
      const peer = await openRealPeer(t, { responses: { initialize: [kind === 'turn' ? INITIALIZE : withCompact] }, steps: [
        { awaitUser: 'close-prompt' }, { awaitControl: 'interrupt' }, ...(leaves ? [{ pause: 600 }] : []), { respond: 'interrupt' },
        { write: result('close-prompt', 1) },
      ] }, { onDiagnostic: (entry) => reports.push(entry), limits: { interruptGraceMs: 3_000 } }, direct);
      const session = await peer.session();
      let running: Promise<string>;
      if (kind === 'turn') {
        const reader = session.startTurn({ turnId: parseAgentTurnId('close-reason'), interactionMode: 'default',
          parts: [{ type: 'text', text: 'Go.' }] }).outputs[Symbol.asyncIterator]();
        await reader.next();
        running = (async () => {
          for (;;) {
            const next = await reader.next();
            if (next.done) return 'done';
          }
        })().catch((error: Error) => error.name);
      } else {
        if (session.operations.kind !== 'supported') return assert.fail('compaction is offered');
        const revision = (await session.operations.listOperations()).operations[0]!.revision;
        running = Promise.resolve(session.operations.invokeOperation({ ...invocation('close-reason', revision), onOutput: () => undefined }))
          .then(({ status }) => status, (error: Error) => error.name);
      }
      await until(async () => userFramesIn(await peer.traffic()).length === 1);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      const caller = new AbortController();
      const closing = settled(Promise.resolve(session.close({ reason: 'shutdown', signal: caller.signal })));
      if (leaves) {
        await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1);
        caller.abort(new DOMException('The member stopped waiting for close.', 'AbortError'));
      }
      assert.equal(await closing, leaves && !direct ? 'AbortError' : 'resolved');
      // A raw reader or operation keeps observing; the registry's own close stopped them with its reason (the compaction's caller
      // gets `accepted` at once, its compaction close's).
      if (kind === 'turn') assert.equal(await running, direct ? 'done' : 'AbortError');
      else if (!direct) assert.equal(await running, 'accepted');
      else assert.notEqual(await running, 'AbortError');
      if (leaves) await until(() => late(reports).includes('interrupt:answered'));
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      // Raw: the reader or the operation's caller observed it. Registry: the waiting close did, or once its caller left, one report.
      assert.deepEqual(late(reports), leaves ? (direct ? ['interrupt:answered'] : [`${written}:answered`, 'interrupt:answered'].sort()) : []);
      assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
    });
}
