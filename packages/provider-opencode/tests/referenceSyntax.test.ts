// ------------------------------------------------------------------------------------------------
//                referenceSyntax.test.ts - Reference syntax OpenCode leaves unexpanded is never learned; a non-empty default is a literal (item 6, review 30 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeCredentialGuard } from '../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../src/node/instanceConfiguration.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const remote = (headers: Readonly<Record<string, string>>) => ({ mcp: { search: { type: 'remote', url: 'https://search.invalid/mcp', headers } } });
const local = (environment: Readonly<Record<string, string>>) => ({ mcp: { search: { type: 'local', command: ['search-mcp'], environment } } });
const field = (apiKey: string) => ({ provider: { openai: { options: { apiKey } } } });

/** What the guard shows of `text` once OpenCode reported `config` loaded, as the driver reads it for a launched server. */
async function redacted(config: unknown, text: string) {
  const env = { PATH: '/usr/bin:/bin', HOME: '/nonexistent-reference-syntax', OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration({ credentials: 'harness-login', env }), []);
  try {
    await guard.observeReports({ configuration: [{ type: 'document', info: config }] }, { directory: '/reference-syntax', launched: { env, cwd: '/' } });
    return guard.redact(text);
  } finally {
    guard.dispose();
  }
}

test('review30BReferenceText: ${NAME}, ${NAME:-}, ${env.NAME} and $NAME, alone or after a scheme, in a header, an MCP environment or a credential field, stay as written', async () => {
  for (const [config, text] of [
    [remote({ 'X-Api-Key': '${GITHUB_TOKEN:-}' }), 'run: echo ${GITHUB_TOKEN:-} and curl -H "X-Api-Key: ${GITHUB_TOKEN:-}"'],
    [remote({ Authorization: 'Bearer ${GITHUB_TOKEN:-}' }), 'run: echo ${GITHUB_TOKEN:-}'],
    [local({ GITHUB_TOKEN: '${GITHUB_TOKEN:-}' }), 'run: echo ${GITHUB_TOKEN:-}'],
    [remote({ Authorization: 'Bearer $GITHUB_TOKEN' }), 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com/user'],
    [remote({ 'X-Api-Key': '$GITHUB_TOKEN_VALUE' }), 'run: echo $GITHUB_TOKEN_VALUE'],
    [remote({ 'X-Api-Key': '${env.GITHUB_TOKEN}' }), 'run: echo ${env.GITHUB_TOKEN}'],
    [remote({ 'X-Api-Key': '${GITHUB_TOKEN}' }), 'run: echo ${GITHUB_TOKEN}'],
    [field('${OPENAI_KEY_ALT}'), 'key: ${OPENAI_KEY_ALT}'],
    [field('$OPENAI_KEY_ALT'), 'key: $OPENAI_KEY_ALT'],
  ] as const) assert.equal(await redacted(config, text), text, JSON.stringify(config));
});

test('review31BReferenceForms: every empty default or check is reference syntax; a value mixing a literal with a reference, or after no genuine scheme, keeps its whole protection', async () => {
  for (const [config, text] of [
    [remote({ 'X-Api-Key': 'prefix-${GITHUB_TOKEN}' }), 'echo prefix-${GITHUB_TOKEN}'],
    [remote({ 'X-Api-Key': '${GITHUB_TOKEN-}' }), 'echo ${GITHUB_TOKEN-}'], [remote({ 'X-Api-Key': '${GITHUB_TOKEN:=}' }), 'echo ${GITHUB_TOKEN:=}'],
    [remote({ 'X-Api-Key': '${GITHUB_TOKEN:?}' }), 'echo ${GITHUB_TOKEN:?}'], [remote({ 'X-Api-Key': '${env.GITHUB_TOKEN:-}' }), 'echo ${env.GITHUB_TOKEN:-}'],
    [remote({ Authorization: 'Bearer ${GITHUB_TOKEN:=}' }), 'run: echo ${GITHUB_TOKEN:=}'], [field('${OPENAI_KEY:-}'), 'key ${OPENAI_KEY:-}'],
  ] as const) assert.equal(await redacted(config, text), text, JSON.stringify(config));
  for (const [config, text, shown] of [
    [local({ DB_PASSWORD: 'hunter2-0031 $ECRET' }), 'pw hunter2-0031 $ECRET', 'pw [REDACTED]'],
    [remote({ 'X-Api-Key': 'tv0000secretword0031 ${SUFFIX}' }), 'key tv0000secretword0031 ${SUFFIX}', 'key [REDACTED]'],
    [remote({ 'X-Api-Key': 'prefix-1${GITHUB_TOKEN}' }), 'echo prefix-1${GITHUB_TOKEN}', 'echo [REDACTED]'],
    [remote({ 'X-Api-Key': '${GITHUB_TOKEN:-tv0000-default-literal-0031}' }), 'default tv0000-default-literal-0031', 'default [REDACTED]'],
  ] as const) assert.equal(await redacted(config, text), shown, JSON.stringify(config));
});

test('a non-empty default inside reference syntax, and a lower-case word after $, are literals OpenCode sends as written: hidden', async () => {
  assert.equal(await redacted(remote({ 'X-Api-Key': '${GITHUB_TOKEN:-tv0000-default-literal-0030}' }), 'header: ${GITHUB_TOKEN:-tv0000-default-literal-0030}'),
    'header: [REDACTED]');
  assert.equal(await redacted(remote({ 'X-Api-Key': '$ecretvalue0000literal30' }), 'header: $ecretvalue0000literal30'), 'header: [REDACTED]');
});

test('review30BReference: a turn printing ${GITHUB_TOKEN:-} or $GITHUB_TOKEN beside the configuration that holds it shows it as written', { timeout: 60_000 }, async () => {
  for (const [config, text] of [
    [remote({ 'X-Api-Key': '${GITHUB_TOKEN:-}' }), 'run: echo ${GITHUB_TOKEN:-}'],
    [remote({ Authorization: 'Bearer ${GITHUB_TOKEN:-}' }), 'run: echo ${GITHUB_TOKEN:-}'],
    [local({ GITHUB_TOKEN: '${GITHUB_TOKEN:-}' }), 'run: echo ${GITHUB_TOKEN:-}'],
    [remote({ Authorization: 'Bearer $GITHUB_TOKEN' }), 'run: echo $GITHUB_TOKEN'],
  ] as const) {
    const body = `${text}\nThat is what the configuration says.`;
    const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_reference_syntax', ordinal: 0 };
    const harness = await createOpenCodeHarness({ config: [{ type: 'document', info: config }], events: [openCodeSyntheticTurn([
      { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: body } } },
      { event: { type: 'session.text.ended', data: { ...message, text: body } } },
    ])] } as never, { driverConfiguration: { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', OPENCODE_CONFIG_CONTENT: JSON.stringify(config) } } });
    try {
      const output = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('What does the configuration say?')));
      assert.ok(output.includes('That is what the configuration says.'), 'the turn published its text');
      assert.ok(output.includes(JSON.stringify(text).slice(1, -1)), JSON.stringify(config));
    } finally {
      await harness.dispose();
    }
  }
});
