// ------------------------------------------------------------------------------------------------
//                credentialAzureBodies.test.ts - The spelling Claude Code's msal-node sends of its Azure secrets (K-L3)
// ------------------------------------------------------------------------------------------------
// Claude Code's bundled @azure/msal-node 3.8.1 writes every token-request body value with `encodeURIComponent`
// (ms001-lead-evidence.md C3: `n.push(`${i}=${encodeURIComponent(o)}`)`), not with the form encoding, so
// `AZURE_CLIENT_SECRET` goes as `client_secret=` and `AZURE_PASSWORD` as `password=` that spelling. msal reads both from
// Claude's process environment, which holds the launch environment and the settings `env` Claude applies. Each case runs a
// fresh turn whose text echoes the spellings; the expected one is `encodeURIComponent`, as msal calls it.

import assert from 'node:assert/strict';
import test from 'node:test';

import { ambientTurn, assistantText, PLACEHOLDER } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';

const json = (text: string) => JSON.stringify(text).slice(1, -1);
const form = (value: string) => new URLSearchParams([['v', value]]).toString().slice(2);
// Every character encodeURIComponent and the form encoding treat differently, and the ones both encode: a slash, a percent sign and a
// non-ASCII character among them.
const SECRET = "test-value-0000 &=+!~'()/%é-client-secret";
const PASSWORD = "test-value-0001 (pass)!~'&=+/%é-password";
const AZURE = { AZURE_TENANT_ID: '00000000-0000-4000-8000-00000000000a', AZURE_CLIENT_ID: 'fixture-azure-client-0001', AZURE_USERNAME: 'fixture@example.invalid' };

for (const [place, launch, settings] of [['the launch environment', { AZURE_CLIENT_SECRET: SECRET, AZURE_PASSWORD: PASSWORD }, {}],
  ['the settings env Claude applies', {}, { AZURE_CLIENT_SECRET: SECRET, AZURE_PASSWORD: PASSWORD }]] as const) {
  test(`an Azure client secret and password from ${place} are replaced as msal's body sends them; the form spelling it never sends stays`, {
    timeout: 60_000 }, async (t) => {
    const home = await temporaryDirectory(t);
    const hidden = [encodeURIComponent(SECRET), encodeURIComponent(PASSWORD)];
    const shown = [form(SECRET), form(PASSWORD)];
    assert.ok(hidden.every((spelling, index) => spelling !== shown[index] && spelling !== [SECRET, PASSWORD][index]));
    const sentence = (spellings: readonly string[]) => `Azure ${AZURE.AZURE_CLIENT_ID} as ${AZURE.AZURE_USERNAME}: ${spellings.join(' ')} | ${shown.join(' ')} end`;
    const run = await ambientTurn(t, sentence(hidden), home, { ...AZURE, ...launch }, { ...AZURE, ...settings });
    assert.equal(assistantText(run.text), sentence(hidden.map(() => PLACEHOLDER)));
    for (const value of hidden) assert.ok(!run.text.includes(json(value)), `${value} published`);
  });
}

test('msal\'s spelling of an Azure secret a stream ends inside is replaced from half its length, and released below it', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const spelling = encodeURIComponent(SECRET);
  const half = Math.ceil(spelling.length / 2);
  const held = await ambientTurn(t, `Cut ${spelling.slice(0, half)}`, home, { ...AZURE, AZURE_CLIENT_SECRET: SECRET });
  assert.equal(assistantText(held.text), `Cut ${PLACEHOLDER}`);
  assert.ok(!held.text.includes(json(spelling.slice(0, half))));
  const released = await ambientTurn(t, `Cut ${spelling.slice(0, half - 1)}`, home, { ...AZURE, AZURE_CLIENT_SECRET: SECRET });
  assert.equal(assistantText(released.text), `Cut ${spelling.slice(0, half - 1)}`);
});

test('a lone surrogate, which encodeURIComponent refuses so msal sends nothing, still leaves the secret itself protected', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  const lone = 'test-value-0002-\uD800-lone';
  const run = await ambientTurn(t, `Lone ${lone} end`, home, { ...AZURE, AZURE_CLIENT_SECRET: lone });
  assert.equal(assistantText(run.text), `Lone ${PLACEHOLDER} end`);
});
