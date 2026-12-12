// ------------------------------------------------------------------------------------------------
//                mcpAuthHold.test.ts - Every MCP result waits for its own re-read of the OAuth stores
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { InteractionUpdate } from '@cursor/sdk';
import { collect, events, turn } from './support.js';
import { local } from './support/installed.js';
import { authDataDir, authStore, slowStore } from './support/mcpAuthStore.js';

const mcpResult = (callId: string, message: string) => ({ type: 'tool-call-completed', callId, modelCallId: 'model',
  toolCall: { type: 'mcp', args: { providerIdentifier: 'file-server', toolName: 'probe', args: {} }, result: { status: 'error', error: { message } } },
}) as unknown as InteractionUpdate;
const text = (rows: ReturnType<typeof events>) => rows.flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join('');
const warnings = (rows: ReturnType<typeof events>) => rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []);

test('an MCP result held behind another one waits for its own re-read of the stores', async (t) => {
  const first = 'test-value-0000-first-server-token';
  const second = 'test-value-0000-second-server-token';
  const slow = join(authDataDir(), 'projects', 'a-slow-project', 'mcp-auth.json');
  await authStore(t, authDataDir(), 'a-slow-project', JSON.stringify({ server: { tokens: { access_token: first } } }));
  let armed = false;
  const reread = Promise.withResolvers<void>();
  const opener = fs.open;
  const mock = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    if (path === slow) {
      if (armed) reread.resolve();
      await delay(300);
    }
    return Reflect.apply(opener, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const installed = await local(t, async (send) => {
    armed = true;
    await send(mcpResult('first-call', 'used ' + first));
    await reread.promise;
    // Cursor saves the second server's tokens while the first result's re-read is still running.
    await authStore(t, authDataDir(), 'b-second-server', JSON.stringify({ server: { tokens: { access_token: second } } }));
    await send(mcpResult('second-call', 'used ' + second));
    await send({ type: 'text-delta', text: 'after ' + second });
  });
  const session = await installed.instance.adapter.createSession(installed.input);
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(text(rows), 'after [REDACTED]');
  assert(!JSON.stringify(rows).includes(first) && !JSON.stringify(rows).includes(second));
  assert.deepEqual(warnings(rows), []);
});

test("two Tasks' MCP calls with the same native ID each wait for their own re-read", async (t) => {
  const store = await slowStore(t, 300);
  const second = 'test-value-0000-second-child-token';
  const child = (task: string, message: string) => ({ type: 'tool-call-delta', callId: task, modelCallId: 'model',
    taskUpdate: mcpResult('child-call', message) }) as unknown as InteractionUpdate;
  const installed = await local(t, async (send) => {
    const reread = store.next();
    await send(child('task-a', 'first child result'));
    await reread;
    // Cursor saves the second child's server tokens while the first child's re-read is running.
    await authStore(t, authDataDir(), 'b-second-child', JSON.stringify({ server: { tokens: { access_token: second } } }));
    await send(child('task-b', 'used ' + second));
    await send({ type: 'text-delta', text: 'after ' + second });
  });
  const session = await installed.instance.adapter.createSession(installed.input);
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(text(rows), 'after [REDACTED]');
  assert(!JSON.stringify(rows).includes(second));
});

test('an MCP result after cancellation publishes after the incomplete-discovery warning', async (t) => {
  const ready = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const installed = await local(t, async (send) => {
    await send({ type: 'text-delta', text: 'Before cancellation.' });
    ready.resolve();
    await proceed.promise;
    await send(mcpResult('late-call', 'late native result'));
  });
  const session = await installed.instance.adapter.createSession(installed.input);
  const output = collect(session.startTurn(turn).outputs);
  await ready.promise;
  assert(session.interruption.kind === 'supported');
  const interrupted = session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
  proceed.resolve();
  const rows = events(await output);
  await interrupted;
  assert.deepEqual(warnings(rows), ['cursor_credential_discovery_timeout']);
  const warning = rows.findIndex((row) => row.type === 'runtime.warning');
  const late = rows.findIndex((row) => row.providerRefs?.itemId === 'late-call');
  assert(late > warning, 'the late MCP result publishes after the warning');
  assert(rows.some((row) => row.type === 'item.completed' && row.providerRefs?.itemId === 'late-call'));
  assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'canceled');
});

test('MCP calls that arrive during one re-read share the next one', async (t) => {
  const store = await slowStore(t, 300);
  const second = 'test-value-0000-shared-second-token';
  const third = 'test-value-0000-shared-third-token';
  const installed = await local(t, async (send) => {
    const reread = store.next();
    await send(mcpResult('call-a', 'first native result'));
    await reread;
    // Cursor saves two more servers' tokens while the first call's re-read is running.
    await authStore(t, authDataDir(), 'b-second-server', JSON.stringify({ server: { tokens: { access_token: second } } }));
    await authStore(t, authDataDir(), 'c-third-server', JSON.stringify({ server: { tokens: { access_token: third } } }));
    await send(mcpResult('call-b', 'used ' + second));
    await send(mcpResult('call-c', 'used ' + third));
    await send({ type: 'text-delta', text: `after ${second} ${third}` });
  });
  const session = await installed.instance.adapter.createSession(installed.input);
  const before = store.opens;
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(text(rows), 'after [REDACTED] [REDACTED]');
  assert(!JSON.stringify(rows).includes(second) && !JSON.stringify(rows).includes(third));
  // The preflight, the first call's re-read, and one re-read the two later calls share.
  assert.equal(store.opens - before, 3);
});

test('a call ID covered in one turn gets its own re-read in the next', async (t) => {
  const saved = 'test-value-0000-turn-two-saved-token';
  let turns = 0;
  const installed = await local(t, async (send) => {
    const second = ++turns === 2;
    // Cursor saves the server's new tokens during the second turn, after its preflight read and before it uses them.
    if (second) await authStore(t, authDataDir(), 'b-turn-two-server', JSON.stringify({ server: { tokens: { access_token: saved } } }));
    await send(mcpResult('reused-call', second ? 'used ' + saved : 'first native result'));
    await send({ type: 'text-delta', text: second ? 'after ' + saved : 'first turn' });
  });
  const session = await installed.instance.adapter.createSession(installed.input);
  assert.equal(text(events(await collect(session.startTurn(turn).outputs))), 'first turn');
  const rows = events(await collect(session.startTurn({ ...turn, turnId: parseAgentTurnId('turn:reused-call') }).outputs));
  assert.equal(text(rows), 'after [REDACTED]');
  assert(!JSON.stringify(rows).includes(saved));
});

test("an MCP call's delta and stream message share one re-read of the stores", async (t) => {
  const store = await slowStore(t, 100);
  const installed = await local(t, async (send) => {
    await send(mcpResult('one-call', 'native result'));
    await send({ type: 'text-delta', text: 'after the call' });
  });
  const session = await installed.instance.adapter.createSession(installed.input);
  const before = store.opens;
  const rows = events(await collect(session.startTurn(turn).outputs));
  assert.equal(text(rows), 'after the call');
  // The turn's preflight reads the stores once, then the call re-reads them once.
  assert.equal(store.opens - before, 2);
});
