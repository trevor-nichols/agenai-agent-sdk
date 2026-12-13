// ------------------------------------------------------------------------------------------------
//                declaredForms.test.ts - A declared private key stays hidden in every form it is printed in
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
const pem = (key: typeof rsa, type: 'pkcs1' | 'pkcs8' | 'sec1') => String(key.export({ type, format: 'pem' }));
const body = (block: string) => block.split('\n').filter((line) => line && !line.startsWith('-----')).join('\n');

async function relay(declared: string, printed: string) {
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [
    { source: 'delta', payload: { type: 'text-delta', text: 'Key:\n' + printed + '\ndone' } },
  ] });
  const { registry, instance } = await open({ settingSources: [], sdk: async () => sdk, extraSecretValues: [declared] });
  try {
    const session = await instance.adapter.createSession(sessionInput);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
    return JSON.stringify(rows);
  } finally { await registry.dispose(); }
}

// Every 40-character run of the key's base64 body, so no recognizable part of it survives.
function assertHidden(published: string, printed: string) {
  const material = body(printed).replace(/\n/gu, '');
  for (let at = 0; at + 40 <= material.length; at += 40) {
    assert(!published.includes(material.slice(at, at + 40)), `key material at ${at} was published`);
  }
  assert(published.includes('[REDACTED]'));
}

test("a declared PKCS#1 RSA key stays hidden when its PKCS#8 form is printed", async () => {
  const printed = pem(rsa, 'pkcs8');
  assertHidden(await relay(pem(rsa, 'pkcs1'), printed), printed);
});

test('a declared PKCS#8 EC key stays hidden when its SEC1 form is printed', async () => {
  const printed = pem(ec, 'sec1');
  assertHidden(await relay(pem(ec, 'pkcs8'), printed), printed);
});

test('each key block of a declared bundle stays hidden when printed on its own', async () => {
  const printed = pem(ec, 'sec1');
  assertHidden(await relay(pem(rsa, 'pkcs1') + pem(ec, 'sec1'), printed), printed);
});

test("a declared key's base64 body stays hidden without its armor lines", async () => {
  const printed = pem(rsa, 'pkcs8');
  assertHidden(await relay(pem(rsa, 'pkcs1'), body(printed)), printed);
  assert.equal(createPrivateKey(printed).asymmetricKeyType, 'rsa');
});
