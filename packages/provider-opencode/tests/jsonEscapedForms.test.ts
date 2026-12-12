// ------------------------------------------------------------------------------------------------
//                jsonEscapedForms.test.ts - A protected value is also hidden as JSON writes it, whatever its source (item 6, review 25 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const key = () => String(generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'sec1', format: 'pem' })).trim();
const body = (pem: string, text: string) => pem.split('\n').slice(1, -1).filter((line) => text.includes(line));
const guardOf = (env: Readonly<Record<string, string>>, declared: readonly string[] = []) =>
  createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env }), declared);

test('a key the inline configuration names for a token, and one declared under a name saying nothing, stay hidden printed as that JSON', () => {
  for (const [name, declared] of [['GITHUB_PERSONAL_ACCESS_TOKEN', false], ['DEPLOY_PEM', true]] as const) {
    const pem = key();
    const inline = JSON.stringify({ mcp: { server: { type: 'local', command: ['server'], environment: { [name]: pem } } } });
    const guard = guardOf({ OPENCODE_CONFIG_CONTENT: inline }, declared ? [pem] : []);
    assert.equal(guard.redact(`<${pem}>`), '<[REDACTED]>', name);
    assert.deepEqual(body(pem, guard.redact(`$ echo "$OPENCODE_CONFIG_CONTENT"\n${inline}\n`)), [], name);
  }
});

test('a declared value JSON escapes (a quote, a backslash, a tab) stays hidden escaped; one it does not is protected once', () => {
  const guard = guardOf({}, ['test-value-0000-"quoted"\\path\tend', 'test-value-0000-plain-secret']);
  assert.equal(guard.redact(JSON.stringify({ secret: 'test-value-0000-"quoted"\\path\tend' })), '{"secret":"[REDACTED]"}');
  assert.equal(guard.redact('see test-value-0000-plain-secret'), 'see [REDACTED]');
});

test('a declared EC key, printed as the JSON configuration holding it, reaches no public output', { timeout: 30_000 }, async () => {
  const pem = key();
  const config = JSON.stringify({ mcp: { deploy: { type: 'local', command: ['deploy-mcp-server'], environment: { DEPLOY_PEM: pem } } } }, null, 2);
  const text = `$ cat opencode.json\n${config}\nThe deploy server is configured.`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_escapedkey001', ordinal: 0 };
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] }, { options: { extraSecretValues: [pem] } });
  try {
    const published = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Show the configuration')));
    assert.ok(published.includes('The deploy server is configured.'), 'the turn published its text');
    assert.deepEqual(body(pem, published), []);
  } finally {
    await harness.dispose();
  }
});
