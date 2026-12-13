// ------------------------------------------------------------------------------------------------
//                credentialSources.test.ts - Every route a credential reaches OpenCode by is replaced; identities become aliases (D32)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import test from 'node:test';


import type { OpenCodeDiagnostic } from '../src/node/index.js';
import { type OpenCodeRecordedEvent, type OpenCodeScriptedScenario } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_KEY, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, type OpenCodeHarnessOptions,
  until } from './support/harness.js';
import { BACKGROUND_SERVICE_UNTRACED } from './support/outputProtection.js';
import { assertNoCredential, PLANTED } from './support/planting.js';
import { streamedItems } from './support/publishedView.js';

import { applicationEnvironment } from './support/credentialApplicationEnvironment.js';

const sessionID = OPENCODE_TEST_SESSION;
const message = { sessionID, assistantMessageID: 'msg_credential0001', ordinal: 0 };

/** OpenCode echoes `secret` in its reply, split across two deltas, as an upstream error body might carry it. */
function echoing(secret: string): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } },
    { event: { type: 'session.text.delta', data: { ...message, delta: `Upstream said: ${secret.slice(0, 9)}` } } },
    { event: { type: 'session.text.delta', data: { ...message, delta: `${secret.slice(9)} (401)` } } },
    { event: { type: 'session.text.ended', data: { ...message, text: `Upstream said: ${secret} (401)` } } },
  ]);
}

async function assertEchoReplaced(secret: string, scenario: Partial<OpenCodeScriptedScenario>, input: OpenCodeHarnessOptions): Promise<void> {
  const harness = await createOpenCodeHarness({ events: [echoing(secret)], ...scenario }, input);
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), ['Upstream said: [REDACTED] (401)']);
    assertNoCredential('outputs', outputs, secret);
  } finally {
    await harness.dispose();
  }
}

const reported = (info: unknown) => [{ type: 'document', path: '/home/member/.config/opencode/opencode.json', info }];

const SOURCES: readonly Readonly<{ source: string; secret: string; extra?: Readonly<Record<string, string>>; config?: readonly unknown[] }>[] = [
  { source: 'an inherited variable OpenCode\'s integration catalog names for signing in', secret: 'sk-ant-environment-0123456789',
    extra: { ANTHROPIC_API_KEY: 'sk-ant-environment-0123456789' } },
  { source: 'a credential of eight characters, the shortest a variable OpenCode\'s catalog names is taken as', secret: 'sk-12345',
    extra: { OPENCODE_API_KEY: 'sk-12345' } },
  { source: 'a provider apiKey in OPENCODE_CONFIG_CONTENT', secret: 'sk-config-content-0123456789',
    extra: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { openai: { settings: { apiKey: 'sk-config-content-0123456789' } } } }) } },
  { source: 'a variable a credential field substitutes with {env:NAME}, whatever its name', secret: 'gateway-value-0123456789',
    extra: { GATEWAY_SETTING: 'gateway-value-0123456789', OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { corp: { headers: { 'x-gateway': '{env:GATEWAY_SETTING}' } } } }) },
    // OpenCode reports the inline document's header substituted, which is where a variable is learned.
    config: [{ type: 'document', info: { providers: { corp: { headers: { 'x-gateway': 'gateway-value-0123456789' } } } } }] },
  { source: 'a variable a provider\'s env list in the configuration names', secret: 'corp-gateway-value-0123456789',
    extra: { CORP_GATEWAY: 'corp-gateway-value-0123456789', OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { corp: { env: ['CORP_GATEWAY'] } } }) } },
  { source: 'a provider apiKey OpenCode\'s own configuration reports', secret: 'sk-reported-config-0123456789',
    config: reported({ providers: { openai: { settings: { apiKey: 'sk-reported-config-0123456789' } } } }) },
  { source: 'the token of a remote MCP server\'s Authorization header OpenCode\'s configuration reports', secret: 'mcp-bearer-token-0123456789',
    config: reported({ mcp: { servers: { docs: { type: 'remote', url: 'https://mcp.example.com', headers: { Authorization: 'Bearer mcp-bearer-token-0123456789' } } } } }) },
  { source: 'a remote MCP server\'s OAuth client secret OpenCode\'s configuration reports', secret: 'mcp-client-secret-0123456789',
    config: reported({ mcp: { servers: { docs: { type: 'remote', url: 'https://mcp.example.com', oauth: { client_secret: 'mcp-client-secret-0123456789' } } } } }) },
];

for (const { source, secret, extra = {}, config } of SOURCES) {
  test(`OpenCode echoing ${source} publishes it replaced, across deltas`, { timeout: 30_000 }, async () => {
    const { home, env } = applicationEnvironment(extra);
    try {
      await assertEchoReplaced(secret, config ? { config } : {}, { driverConfiguration: { credentials: 'harness-login', env } });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test('a seven-character value of a variable OpenCode\'s catalog names is ordinary: only its name says it is a credential', { timeout: 30_000 }, async () => {
  const { home, env } = applicationEnvironment({ OPENCODE_API_KEY: 'sk-1234' });
  const harness = await createOpenCodeHarness({ events: [echoing('sk-1234')] }, { driverConfiguration: { credentials: 'harness-login', env } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), ['Upstream said: sk-1234 (401)']);
  } finally {
    await harness.dispose();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a prompt that carries the instance\'s credential runs, and the turn\'s echo of it has the credential replaced', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'] });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn(`Use ${OPENCODE_TEST_KEY} for this`),
      (request) => request.requestKind === 'approval' ? { requestKind: 'approval', requestId: request.requestId, disposition: 'selected', optionId: 'once' as never } : 'skip');
    const started = events.find((event) => event.type === 'turn.started');
    assert.equal(started?.type === 'turn.started' ? started.payload.message : undefined, 'Use [REDACTED] for this');
    assert.equal(events.at(-1)?.type, 'turn.completed');
    assertNoCredential('turn', events, OPENCODE_TEST_KEY);
  } finally {
    await harness.dispose();
  }
});

test('replacement is one pass: a credential the placeholder itself contains, or one a placeholder would complete, is replaced once', { timeout: 30_000 },
  async () => {
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', CORP_GATEWAY: 'ACTED] (40',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ providers: { corp: { env: ['CORP_GATEWAY'] } } }) };
    const harness = await createOpenCodeHarness({ events: [echoing('REDACTED and ACTED] (40')], credentialValue: 'REDACTED' },
      { driverConfiguration: { env, credentials: { providerEnv: { OPENAI_API_KEY: 'REDACTED' } } } });
    try {
      const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
      assert.deepEqual(streamedItems(outputs), ['Upstream said: [REDACTED] and [REDACTED] (401)']);
      const end = outputs.at(-1);
      assert.equal(end?.kind === 'event' ? end.event.type : undefined, 'turn.completed');
    } finally {
      await harness.dispose();
    }
  });

test('OpenCode echoing an attached server\'s password publishes it replaced', { timeout: 30_000 }, async () => {
  const password = 'attached-server-password-0123';
  const harness = await createOpenCodeAttachHarness({ events: [echoing(password)] }, { password });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(streamedItems(outputs), ['Upstream said: [REDACTED] (401)']);
    assertNoCredential('outputs', outputs, password);
  } finally {
    await harness.dispose();
  }
});

test('a spawned server\'s own password OpenCode prints to stderr reaches the application\'s callback replaced', { timeout: 30_000 }, async () => {
  const passwords: string[] = [];
  const chunks: Buffer[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], failStartup: true, credentialVariable: 'OPENCODE_PASSWORD', noise: 'password={secret}' },
    { options: { stderr: (chunk) => chunks.push(Buffer.from(chunk)),
      spawn: (command, args, options) => { passwords.push(String(options?.env?.OPENCODE_PASSWORD)); return spawn(command, [...args], options ?? {}); } } });
  try {
    await assert.rejects(harness.createSession());
    assert.equal(passwords.length, 1);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'password=[REDACTED]\n');
  } finally {
    await harness.dispose();
  }
});

test('stderr split across reads, and stderr inherited by the application, carry the credential replaced', { timeout: 60_000 }, async () => {
  const chunks: Buffer[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], stderr: [`warn: key ${OPENCODE_TEST_KEY.slice(0, 11)}`, `${OPENCODE_TEST_KEY.slice(11)} rejected\n`] },
    { options: { stderr: (chunk) => chunks.push(Buffer.from(chunk)) } });
  try {
    await harness.createSession();
    await new Promise((resolve) => setTimeout(resolve, 400));
  } finally {
    await harness.dispose();
  }
  assert.ok(chunks.length >= 2, 'OpenCode\'s stderr arrived in more than one read');
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'warn: key [REDACTED] rejected\n');
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'tests/support/inheritStderr.ts', `failed with ${OPENCODE_TEST_KEY}\n`],
    { cwd: process.cwd(), encoding: 'utf8', timeout: 50_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, 'failed with [REDACTED]\n');
});

test('stderr ending in a protected value\'s beginning keeps that beginning back while OpenCode runs, and releases it as written when '
  + 'the stream ends', { timeout: 30_000 }, async () => {
  const chunks: Buffer[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], stderr: 'ordinary label' },
    { options: { extraSecretValues: ['label-declared-0000-value'], stderr: (chunk) => chunks.push(Buffer.from(chunk)) } });
  try {
    await harness.createSession();
    await until(() => chunks.length > 0, 'the released stderr');
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'ordinary ');
  } finally {
    await harness.dispose();
  }
  // The pipe closes after OpenCode exits, so the held beginning can reach the callback just after disposal resolves.
  await until(() => Buffer.concat(chunks).toString('utf8') === 'ordinary label', 'the held beginning released at the stream\'s end');
});

test('an unknown event type, and an error type, that carry a credential reach diagnostics and the turn replaced or left out', { timeout: 30_000 }, async () => {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const events = openCodeSyntheticTurn([{ event: { type: PLANTED, data: { sessionID } } }]).map((entry) => entry.event?.type === 'session.execution.succeeded'
    ? { event: { type: 'session.execution.failed', data: { sessionID, error: { type: PLANTED } } } } : entry);
  const harness = await createOpenCodeHarness({ events: [events], credentialValue: PLANTED },
    { driverConfiguration: { credentials: { providerEnv: { OPENAI_API_KEY: PLANTED } } }, options: { onDiagnostic: (diagnostic) => { if (diagnostic.reasonCode !== BACKGROUND_SERVICE_UNTRACED) diagnostics.push(diagnostic); } } });
  try {
    const { outputs } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    const end = outputs.at(-1);
    assert.ok(end?.kind === 'event' && end.event.type === 'turn.completed' && end.event.payload.outcome === 'failed');
    assertNoCredential('turn', outputs);
  } finally {
    await harness.dispose();
  }
  assert.deepEqual(diagnostics.map((diagnostic) => diagnostic.eventType), ['[REDACTED]']);
});
