// ------------------------------------------------------------------------------------------------
//                unlockBound.test.ts - Passphrase attempts never stall Cursor, its native work or store learning
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import test, { type TestContext } from 'node:test';
import type { AgentOptions } from '@cursor/sdk';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { pbkdf2EncryptedKey } from './support/expensiveKey.js';
import { authDataDir, authStore } from './support/mcpAuthStore.js';
import { compatibility } from './support/recordings.js';
import { gateUnlockWaits } from './support/unlockGate.js';

const passphrase = 'fixture-passphrase-0000-bound';
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
// Every wrong passphrase costs 1,200,000 PBKDF2 rounds, about 170 ms.
const expensive = pbkdf2EncryptedKey(ec, passphrase, 1_200_000);
const tokens = (label: string, stores: number) => Array.from({ length: stores },
  (_, at) => ['access', 'refresh', 'identity', 'session'].map((kind) => `test-value-0000-${label}-${at}-${kind}`));
// Well above an idle event loop's delay, and below one store's worth of attempts on it.
const stallLimitMs = 300;

async function writeStores(t: TestContext, label: string, stores: readonly string[][]) {
  for (const [at, [access, refresh, identity, session]] of stores.entries()) {
    await authStore(t, authDataDir(), `${label}-${at}`, JSON.stringify({ server: {
      tokens: { access_token: access, refresh_token: refresh, id_token: identity, token_type: 'Bearer' }, session,
    } }));
  }
}

async function openSession(t: TestContext, printed: string, declared: readonly string[]) {
  let sentAt: number | undefined;
  const scripted = createScriptedCursorSdk({ ...compatibility, rows: [{ source: 'delta', payload: { type: 'text-delta', text: printed } }] });
  const sdk = { ...scripted, Agent: { ...scripted.Agent, async create(options: AgentOptions) {
    const agent = await scripted.Agent.create(options);
    return { ...agent, send(...args: Parameters<typeof agent.send>) { sentAt ??= performance.now(); return agent.send(...args); } };
  } } };
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk, extraSecretValues: [...declared] });
  t.after(() => registry.dispose());
  const session = await instance.adapter.createSession(sessionInput);
  return { session, sentAt: () => sentAt };
}

async function runTurn(opened: Awaited<ReturnType<typeof openSession>>) {
  const started = performance.now();
  const rows = events(await collect(opened.session.startTurn(turn).outputs));
  assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
  return {
    text: rows.flatMap((row) => row.type === 'content.delta' ? [row.payload.delta] : []).join(''),
    warnings: rows.flatMap((row) => row.type === 'runtime.warning' ? [row.payload.code] : []),
    sendDelay: opened.sentAt()! - started,
  };
}

const stalled = () => {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  return () => { delay.disable(); return delay.max / 1e6; };
};

test("passphrase attempts on a declared key never stall the process, delay Cursor's send or publish a store token", async (t) => {
  const pairs = tokens('existing', 24);
  await writeStores(t, 'existing', pairs);
  const measure = stalled();
  const result = await runTurn(await openSession(t, pairs.flat().join(' '), [expensive]));
  const stall = measure();
  assert.deepEqual(pairs.flat().filter((value) => result.text.includes(value)), []);
  assert(stall < stallLimitMs, `the event loop stalled for ${stall.toFixed(0)} ms`);
  assert(result.sendDelay < 500, `Cursor's send waited ${result.sendDelay.toFixed(0)} ms`);
  // The attempts' own bound expired before every stored value was tried.
  assert(result.warnings.includes('cursor_credential_discovery_timeout'));
});

test('stores written after the session opened are learned before any passphrase attempt', async (t) => {
  const pairs = tokens('written', 40);
  const opened = await openSession(t, pairs.flat().join(' '), [expensive]);
  await writeStores(t, 'written', pairs);
  const measure = stalled();
  const result = await runTurn(opened);
  const stall = measure();
  assert.deepEqual(pairs.flat().filter((value) => result.text.includes(value)), []);
  assert(stall < stallLimitMs, `the event loop stalled for ${stall.toFixed(0)} ms`);
});

test("a declared slow key's declared passphrase opens it before the turn publishes", async (t) => {
  // The turn's wait ends only with its attempts, so the passphrase opens the key however long its derivation takes.
  gateUnlockWaits(t);
  const printed = String(ec.export({ type: 'pkcs8', format: 'pem' }));
  const result = await runTurn(await openSession(t, printed, [expensive, passphrase]));
  const lines = printed.split('\n').filter((line) => line.length >= 40 && !line.startsWith('-----'));
  assert.deepEqual(lines.filter((line) => result.text.includes(line)), []);
  assert(result.text.includes('[REDACTED]'));
});
