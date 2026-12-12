// ------------------------------------------------------------------------------------------------
//                serviceConfiguration.test.ts - OpenCode's background service: the configuration its env names, a malformed record, the PTY handoff (item 6, review 29 B)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeGuardAfter, openCodeProjectReport } from './support/configurationScene.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const report = openCodeProjectReport({ providers: { openai: { settings: {} } } });
const INLINE_KEY = 'test-value-0000-svc-inline-key-29';

/** The guard after a spawned launch whose home holds `files`. */
async function guarded(files: Readonly<Record<string, string>>, env: Readonly<Record<string, string>> = {}) {
  const scene = openCodeConfigurationScene({ files, report, env: { OPENCODE_CONFIG_CONTENT: '{}', AWS_EC2_METADATA_DISABLED: 'true', ...env } });
  try {
    return await openCodeGuardAfter(scene, 'spawn');
  } finally {
    scene.dispose();
  }
}
const service = (env: Readonly<Record<string, string>>) => ({ 'home/.config/opencode/service.json': JSON.stringify({ hostname: '127.0.0.1', port: 49374, env }) });
const provider = (key: string) => JSON.stringify({ provider: { openai: { options: { apiKey: key } } } });

// Review 29 B P1: OpenCode starts its service with the record's env, which it reads as configuration.
test('public driver, spawned: the service env\'s inline configuration has its apiKey learned, as `opencode service get env` prints it', { timeout: 60_000 }, async () => {
  const env = { ANTHROPIC_API_KEY: 'test-value-0000-svc-anthropic-29', OPENCODE_CONFIG_CONTENT: provider(INLINE_KEY) };
  const text = `$ opencode service get env\n${JSON.stringify(env, null, 2)}\nThat is the service's environment.`;
  const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_service_inline', ordinal: 0 };
  const harness = await createOpenCodeHarness({ config: [{ type: 'document', info: {} }], events: [openCodeSyntheticTurn([
    { event: { type: 'session.text.started', data: message } }, { event: { type: 'session.text.delta', data: { ...message, delta: text } } },
    { event: { type: 'session.text.ended', data: { ...message, text } } },
  ])] } as never);
  try {
    mkdirSync(join(harness.home, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(harness.home, '.config', 'opencode', 'service.json'), JSON.stringify({ hostname: '127.0.0.1', port: 49374, env }));
    const output = JSON.stringify(await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Show the background service environment')));
    assert.ok(output.includes("That is the service's environment."), 'the turn published its text');
    assert.deepEqual({ named: output.includes(env.ANTHROPIC_API_KEY), inline: output.includes(INLINE_KEY) }, { named: false, inline: false });
  } finally {
    await harness.dispose();
  }
});

// Review 30 B: variables no name calls credential, so only the routes protect them; relative paths from the home, as the service resolves them.
test('the service env\'s OPENCODE_CONFIG file and OPENCODE_CONFIG_DIR files are learned as configuration, evaluated against that env', async () => {
  const guard = await guarded({ ...service({ OPENCODE_CONFIG: 'svc/opencode.json', OPENCODE_CONFIG_DIR: 'svc-dir', SVC_ALPHA: 'test-value-0000-svc-referenced-29',
    SVC_BRAVO: 'test-value-0000-svc-file-ref-0029' }),
  'home/svc/opencode.json': provider('{env:SVC_BRAVO}'), 'home/svc-dir/opencode.jsonc': provider('{env:SVC_ALPHA}') });
  try {
    assert.equal(guard.redact('file test-value-0000-svc-file-ref-0029, dir test-value-0000-svc-referenced-29'), 'file [REDACTED], dir [REDACTED]');
  } finally {
    guard.dispose();
  }
});

test('a service configuration the provider cannot read or parse makes protection partial', async () => {
  for (const [label, files] of [
    ['a malformed service record', { 'home/.config/opencode/service.json': '{ "password": "test-value-0000-svc-pw-0029", }' }],
    ['a missing OPENCODE_CONFIG file', service({ OPENCODE_CONFIG: 'svc/absent.json' })],
    ['an unparseable inline configuration', service({ OPENCODE_CONFIG_CONTENT: '{ "provider": ' })],
  ] as const) {
    const guard = await guarded(files);
    try {
      assert.deepEqual(guard.protection(), { status: 'incomplete', reasons: ['ambient_credentials_untraced'] }, label);
    } finally {
      guard.dispose();
    }
  }
});

test('the PTY restart handoff\'s ticket is learned, from the file beside the service record and from OPENCODE_PTY_HANDOFF', async () => {
  const handoff = { directory: '/tmp/pty', instanceID: 'inst_0029', ticket: 'test-value-0000-pty-ticket-29', expiresAt: 4102444800000 };
  const file = await guarded({ 'home/.local/state/opencode/service.json.pty-handoff': JSON.stringify({ source: { id: 'svc', pid: 4242,
    url: 'http://127.0.0.1:49374' }, handoff, expiresAt: 4102444800000 }) });
  const variable = await guarded({}, { OPENCODE_PTY_HANDOFF: JSON.stringify({ ...handoff, ticket: 'test-value-0000-pty-env-ticket-29' }) });
  try {
    assert.equal(file.redact('ticket test-value-0000-pty-ticket-29'), 'ticket [REDACTED]');
    assert.equal(variable.redact('ticket test-value-0000-pty-env-ticket-29'), 'ticket [REDACTED]');
  } finally {
    file.dispose();
    variable.dispose();
  }
});
