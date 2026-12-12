// ------------------------------------------------------------------------------------------------
//                blankValues.test.ts - A blank value is never protected, from any route; a padded one is, as OpenCode uses it (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { streamedItems } from './support/publishedView.js';

const BLANK = ' \t ';
/** Every blank the routes carry, in ordinary text. */
const TEXT = `Read the notes${BLANK}then answer:\n done,\tall of it.`;
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_blank0001', ordinal: 0 };

function replying(text: string): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ]);
}

type Json = Readonly<Record<string, unknown>>;
interface Route {
  readonly env?: Readonly<Record<string, string>>;
  readonly providerEnv?: Readonly<Record<string, string>>;
  readonly extraSecretValues?: readonly string[];
  /** The member's configuration file as written, and what `GET /api/config` reports for it. */
  readonly written?: Json;
  readonly reported?: Json;
}

async function read(route: Route, text: string): Promise<readonly string[]> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-blank-')));
  const path = join(home, '.config', 'opencode', 'opencode.json');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  if (route.written) writeFileSync(path, JSON.stringify(route.written));
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...route.env };
  const harness = await createOpenCodeHarness({ events: [replying(text)], ...(route.reported ? { config: [{ type: 'document', path, info: route.reported }] } : {}) }, {
    driverConfiguration: { credentials: route.providerEnv ? { providerEnv: route.providerEnv } : 'harness-login', env },
    ...(route.extraSecretValues ? { options: { extraSecretValues: route.extraSecretValues } } : {}),
  });
  try {
    return streamedItems((await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'))).outputs);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
}

const ROUTES: Readonly<Record<string, Route>> = {
  'providerEnv': { providerEnv: { OPENAI_API_KEY: BLANK } },
  'extraSecretValues': { extraSecretValues: [BLANK, ' ', '\t', '\n'] },
  'a variable OpenCode\'s integration catalog names': { env: { ANTHROPIC_API_KEY: BLANK } },
  'a variable of the AWS credential chain': { env: { AWS_SECRET_ACCESS_KEY: BLANK, AWS_SESSION_TOKEN: BLANK } },
  'a variable a provider\'s env list names': { env: { CORP_GATEWAY: BLANK }, written: { provider: { corp: { env: ['CORP_GATEWAY'] } } },
    reported: { providers: { corp: { env: ['CORP_GATEWAY'] } } } },
  'a credential field OpenCode reports': { written: { provider: { openai: { options: { apiKey: '{env:OPENAI_KEY}' } } } }, env: { OPENAI_KEY: BLANK },
    reported: { providers: { openai: { settings: { apiKey: BLANK } } } } },
  'a header OpenCode substitutes': { written: { provider: { corp: { options: { headers: { 'x-api-key': '{env:H_KEY}' } } } } }, env: { H_KEY: BLANK },
    reported: { providers: { corp: { settings: {}, headers: { 'x-api-key': BLANK } } } } },
  'an MCP environment OpenCode substitutes': { env: { MCP_TOKEN: BLANK },
    written: { mcp: { docs: { type: 'local', command: ['docs-mcp'], environment: { DOCS_TOKEN: '{env:MCP_TOKEN}' } } } },
    reported: { mcp: { servers: { docs: { type: 'local', command: ['docs-mcp'], environment: { DOCS_TOKEN: BLANK } } } } } },
};

for (const [name, route] of Object.entries(ROUTES)) {
  test(`a whitespace-only value from ${name} is never protected: text full of spaces is published as written`, { timeout: 30_000 }, async () => {
    assert.deepEqual(await read(route, TEXT), [TEXT]);
  });
}

test('a padded value is protected as given and trimmed, the form OpenCode sends', { timeout: 30_000 }, async () => {
  const padded = ' sk-padded-value-0123456789 ';
  assert.deepEqual(await read({ extraSecretValues: [padded] }, `use=sk-padded-value-0123456789; then${padded}again`),
    ['use=[REDACTED]; then[REDACTED]again']);
});
