// ------------------------------------------------------------------------------------------------
//                mcpPublicationRelease.test.ts - Marketplace hold release guarantees
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { AgentOptions, SendOptions } from '@cursor/sdk';
import { createCursorProviderDriver } from '../src/node/index.js';
import type { CursorRun } from '../src/node/options.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, sessionInput, turn } from './support.js';
import { holdReads, marketplaceFixture } from './support/mcpFixtures.js';
import { compatibility } from './support/recordings.js';

const discovery = 'cursor_credential_discovery_timeout';
const content = (rows: ReturnType<typeof events>) => rows.flatMap((row) =>
  row.type === 'content.delta' ? [row.payload.delta] : []).join('');

async function stagedRun(t: TestContext, name: string, send: (callbacks: SendOptions | undefined, entered: Promise<void>) => Promise<CursorRun>,
  onDiagnostic?: (code: string, fieldPath?: string) => void) {
  const { files, install, workspace } = await marketplaceFixture(t);
  const hold = holdReads(t, files(name));
  const gate = hold.scans[0]!;
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const instance = await createCursorProviderDriver({
    credentials: { apiKey: fakeKey }, settingSources: ['plugins'], limits: { maximumQueuedItems: 2 },
    onDiagnostic(entry) { onDiagnostic?.(entry.reasonCode, entry.fieldPath); },
    sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send(_message, callbacks) {
        await install(name, 'test-value-0000-held-marketplace');
        return send(callbacks, gate.entered.promise);
      } };
    } } }),
  }).materialize(definition);
  t.after(() => { hold.release(); return instance.dispose(); });
  const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
  return { session, gate, release: hold.release };
}

test('the discovery diagnostic cannot reorder held output before a reentrant interrupt', { timeout: 5_000 }, async (t) => {
  const canceled = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  let started = false;
  let receipt: Promise<unknown> | undefined;
  const { session, gate } = await stagedRun(t, 'reentrant', async (callbacks) => {
    await callbacks?.onDelta?.({ update: { type: 'text-delta', text: 'first ' } });
    first.resolve();
    return {
      async *stream() {},
      async wait() { await canceled.promise; return { id: compatibility.result.id, status: 'cancelled' }; },
      async cancel() {
        await callbacks?.onDelta?.({ update: { type: 'text-delta', text: 'second' } });
        canceled.resolve();
      },
    };
  }, (code) => {
    if (code !== discovery || !started) return;
    if (session.interruption.kind !== 'supported') throw new Error('Expected native interruption');
    receipt = Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }));
  });
  started = true;
  const reading = collect(session.startTurn(turn).outputs).then(events);
  await gate.entered.promise;
  await first.promise;
  const rows = await reading;
  assert.deepEqual(await receipt, { status: 'canceled' });
  assert.equal(content(rows), 'first second');
  assert.equal(rows[1]?.type, 'runtime.warning');
  assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'canceled');
});

test('release at the byte bound preserves terminal compaction evidence and checkpoint warnings', { timeout: 9_000 }, async (t) => {
  const thinking = 'p'.repeat(982_500);
  const checkpoint = 'Cursor continued in memory. Its checkpoint may be unavailable after the process exits.';
  const { session, gate, release } = await stagedRun(t, 'terminal', async (callbacks, entered) => {
    const send = (update: Parameters<NonNullable<SendOptions['onDelta']>>[0]['update']) => callbacks?.onDelta?.({ update });
    await send({ type: 'summary-started' });
    await entered;
    await send({ type: 'thinking-delta', text: thinking });
    for (let index = 0; index < 1_200; index++) await send({ type: 'thinking-delta', text: '.' });
    await send({ type: 'summary-completed', failed: false });
    return {
      async *stream() {
        yield { type: 'status', status: 'FINISHED', agent_id: compatibility.agentId, run_id: compatibility.result.id, message: checkpoint };
      },
      async wait() { return { id: compatibility.result.id, status: 'finished' }; },
      async cancel() {},
    };
  });
  try {
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.deepEqual(rows.flatMap((row) => row.type === 'item.completed' && row.payload.itemKind === 'context_compaction'
      ? [row.payload.status] : []), ['completed']);
    assert.deepEqual(rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []),
      [discovery, 'cursor_checkpoint_unavailable']);
    assert.equal(rows[1]?.type, 'runtime.warning');
    assert.equal(content(rows), thinking + '.'.repeat(1_200));
    assert.equal(gate.signal?.aborted, true);
    assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
  } finally { release(); }
});

for (const channel of ['stdout', 'assistant'] as const) {
  test(`bound release preserves every native byte and masks every ${channel} secret split`, { timeout: 90_000 }, async (t) => {
    const first = 'q'.repeat(960 * 1024);
    const last = 'y'.repeat(70_000);
    const command = { command: 'printf fixture' };
    let cases = 0;
    for (let split = channel === 'stdout' ? 8 : 1; split < fakeKey.length; split++) {
      await t.test(String(split), async (row) => {
        const { session } = await stagedRun(row, channel, async (callbacks, entered) => {
          const send = (update: Parameters<NonNullable<SendOptions['onDelta']>>[0]['update']) => callbacks?.onDelta?.({ update });
          const chunk = (text: string) => send(channel === 'stdout'
            ? { type: 'shell-output-delta', event: { case: 'stdout', value: { data: text } } }
            : { type: 'text-delta', text });
          if (channel === 'stdout') await send({ type: 'tool-call-started', callId: 'sh', modelCallId: 'model',
            toolCall: { type: 'shell', args: command } });
          await chunk(first);
          await entered;
          if (channel === 'assistant') await chunk(last);
          await chunk('Key: ' + fakeKey.slice(0, split));
          await chunk(fakeKey.slice(split) + last);
          if (channel === 'stdout') await send({ type: 'tool-call-completed', callId: 'sh', modelCallId: 'model', toolCall: {
            type: 'shell', args: command, result: { status: 'success', value: { exitCode: 0, signal: '', stderr: '',
              stdout: first + 'Key: ' + fakeKey + last, executionTime: 1 } },
          } });
          return { async *stream() {}, async wait() { return { id: compatibility.result.id, status: 'finished' }; }, async cancel() {} };
        });
        const rows = events(await collect(session.startTurn(turn).outputs));
        const expected = first + (channel === 'assistant' ? last : '') + 'Key: [REDACTED]' + last;
        assert.equal(content(rows).length, expected.length);
        assert(content(rows) === expected, 'native output changed or contained a credential fragment');
        assert.equal(rows[1]?.type, 'runtime.warning');
        assert.deepEqual(rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []), [discovery]);
        assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
        if (channel === 'stdout') {
          const finished = rows.findLast((row) => row.type === 'item.completed' && row.payload.itemKind === 'command_execution');
          assert(finished?.type === 'item.completed' && finished.payload.itemKind === 'command_execution');
          assert.equal(finished.payload.status, 'completed');
          assert.equal(finished.payload.details?.exitCode, 0);
        }
        cases++;
      });
    }
    assert.equal(cases, channel === 'stdout' ? 24 : 31);
  });
}

test('the hold byte budget counts diagnostic paths and releases everything once', { timeout: 5_000 }, async (t) => {
  const path = (index: number) => `future_${index}_${'x'.repeat(32_768)}`;
  const paths: string[] = [];
  let admitted = 0;
  let releasedAt: number | undefined;
  const { session, gate } = await stagedRun(t, 'diagnostics', async (callbacks, entered) => {
    await callbacks?.onDelta?.({ update: { type: 'text-delta', text: 'start' } });
    await entered;
    for (; admitted < 36; admitted++) {
      const update = { type: 'text-delta' as const, text: '.', [path(admitted)]: true };
      await callbacks?.onDelta?.({ update });
    }
    return { async *stream() {}, async wait() { return { id: compatibility.result.id, status: 'finished' }; }, async cancel() {} };
  }, (code, field) => {
    if (code === discovery) releasedAt = admitted;
    if (field) paths.push(field);
  });
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(releasedAt, 31, 'the first frame crossing 1 MiB triggers release');
  assert.equal(gate.signal?.aborted, true);
  assert.equal(rows[1]?.type, 'runtime.warning');
  assert.equal(content(rows), 'start' + '.'.repeat(36));
  assert.deepEqual(paths, Array.from({ length: 36 }, (_, index) => 'delta.update.' + path(index)));
  assert.deepEqual(rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []), [discovery]);
});
