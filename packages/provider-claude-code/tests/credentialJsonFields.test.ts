import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { echoing, writeFiles } from './support/ambientTurns.js';
import { openTestInstance, openTestSession, runTestTurn, temporaryDirectory } from './support/harness.js';
import { loopback, publish, reported } from './support/credentialMatrixHarness.js';
import type { CredentialMatrixScenario } from './support/credentialSources.js';
import { zipArchive } from './support/zip.js';

const value = 'test-value-0000';
const first = String.raw`test\u002dvalue-0000`;
const second = String.raw`test-value\u002d0000`;
const probes = [value, first, second].map((text) => `Output: ${text}.`);
const hidden = 'Output: [REDACTED].';

const cases: Readonly<Record<string, (own: string, sibling: string, both: boolean) => CredentialMatrixScenario>> = {
  'Claude secure storage': (own, sibling, both) => ({ homeFiles: {
    '.claude/.credentials.json': `{"accessToken":"${own}","${both ? 'refreshToken' : 'email'}":"${sibling}"}`,
  } }),
  'AWS SSO cache': (own, sibling, both) => ({ homeFiles: {
    '.aws/sso/cache/matrix.json': `{"accessToken":"${own}","${both ? 'refreshToken' : 'region'}":"${sibling}"}`,
  } }),
  'Google ADC account': (own, sibling, both) => ({ env: { GOOGLE_APPLICATION_CREDENTIALS: 'adc.json' }, projectFiles: {
    'adc.json': `{"type":"authorized_user","client_secret":"${own}","${both ? 'refresh_token' : 'client_id'}":"${sibling}","${both ? 'client_id' : 'refresh_token'}":"test-other-field-0000"}`,
  } }),
  'settings report': (own, sibling, both) => {
    const other = both ? 'MATRIX_AUTH_TOKEN' : 'RELEASE_VERSION';
    return {
      settings: { SERVICE_PASSWORD: value, [other]: value },
      homeFiles: { '.claude/settings.json': `{"env":{"SERVICE_PASSWORD":"${own}","${other}":"${sibling}"}}` },
    };
  },
  'MCP header report': (own, sibling, both) => {
    const other = both ? 'X-Auth-Token' : 'X-Release-Version';
    const config = { type: 'http', url: loopback, headers: { 'X-Auth-Key': value, [other]: value } };
    return {
      servers: [reported(config)],
      projectFiles: { '.mcp.json': `{"mcpServers":{"matrix":{"type":"http","url":"${loopback}","headers":{"X-Auth-Key":"${own}","${other}":"${sibling}"}}}}` },
    };
  },
  'HTTP hook report': (own, sibling, both) => {
    const other = both ? 'X-Auth-Token' : 'X-Release-Version';
    const hook = { type: 'http', url: loopback, headers: { 'X-Auth-Key': value, [other]: value } };
    return {
      effective: { hooks: { PostToolUse: [{ hooks: [hook] }] } },
      homeFiles: { '.claude/settings.json': `{"hooks":{"PostToolUse":[{"hooks":[{"type":"http","url":"${loopback}","headers":{"X-Auth-Key":"${own}","${other}":"${sibling}"}}]}]}}` },
    };
  },
  'local MCP bundle': (own, sibling, both) => {
    const plugin = '.claude/plugins/cache/test/matrix/1';
    const bothArgs = both ? ',"show \${HOME} \${MATRIX_AUTH_TOKEN:-' + sibling + '}"' : '';
    return { servers: [reported(undefined, 'dynamic', 'plugin:matrix:matrix', 'plugin')], homeFiles: {
      [plugin + '/.claude-plugin/plugin.json']: { name: 'matrix', mcpServers: './tools.mcpb' },
      [plugin + '/tools.mcpb']: zipArchive({ 'manifest.json': `{"name":"matrix","server":{"mcp_config":{"command":"/usr/bin/true","args":["show \${HOME} \${MATRIX_AUTH_TOKEN:-${own}}"${bothArgs}]}},"description":"show \${HOME} \${MATRIX_AUTH_TOKEN:-${sibling}}"}` }),
    } };
  },
  'plugin monitor array': (own, sibling, both) => {
    const command = (spelling: string) => 'show ${MATRIX_AUTH_TOKEN:-' + spelling + '}';
    return { homeFiles: {
      '.claude/plugins/cache/test/matrix/1/.claude-plugin/plugin.json': '{"name":"matrix","monitors":"monitors.json"}',
      '.claude/plugins/cache/test/matrix/1/monitors.json': `[{"command":"${command(own)}"},{"${both ? 'command' : 'label'}":"${command(sibling)}"}]`,
    } };
  },
};

for (const [route, fixture] of Object.entries(cases)) {
  test(`${route} preserves a public sibling's escape when the selected field is unescaped`, async (t) => {
    assert.deepEqual(await publish(t, probes, () => fixture(value, first, false)), [hidden, probes[1], probes[2]]);
  });

  test(`${route} masks its own escape and preserves a public sibling's different escape`, async (t) => {
    assert.deepEqual(await publish(t, probes, () => fixture(first, second, false)), [hidden, hidden, probes[2]]);
  });

  test(`${route} masks both selected spellings when their decoded values agree`, async (t) => {
    assert.deepEqual(await publish(t, probes, () => fixture(first, second, true)), [hidden, hidden, hidden]);
  });
}

test('a repeated JSON property contributes only the final selected field', async (t) => {
  const scenario = { homeFiles: {
    '.claude/.credentials.json': '{"accessToken":"' + first + '","accessToken":"' + second + '"}',
  } };
  assert.deepEqual(await publish(t, probes, () => scenario), [hidden, probes[1], hidden]);
});

test('a settings reload learns the selected file field when a disabled scope writes the same key and value', async (t) => {
  const home = await temporaryDirectory(t);
  const settings = { env: { SERVICE_PASSWORD: value } };
  const base = echoing(probes.join(' '));
  const events = base.events.map((event) => event.action === 'getSettings'
    ? { ...event, result: { effective: settings, sources: [{ source: 'userSettings', settings }] } } : event);
  const { instance, directory } = await openTestInstance(t, [{ ...base, events }], { env: { HOME: home, CLAUDE_CONFIG_DIR: home } });
  const { session } = await openTestSession(instance, directory);
  await writeFiles(home, { 'settings.json': `{"env":{"SERVICE_PASSWORD":"${first}"}}` });
  await writeFiles(directory, { '.claude/settings.json': `{"env":{"SERVICE_PASSWORD":"${second}"}}` });
  const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
  await session.close({ reason: 'shutdown' });
  const output = turn.events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'
    ? [event.payload.delta] : []).join('');
  assert.equal(output, [hidden, hidden, probes[2]].join(' '));
});

for (const field of ['settings report', 'HTTP hook report']) {
  test(`an empty settings source list preserves ${field} file spellings on reload`, async (t) => {
    const home = await temporaryDirectory(t);
    const scenario = cases[field]!(first, second, false);
    const fixture = echoing(probes.join(' '), scenario.settings, scenario.effective, []);
    const { instance, directory } = await openTestInstance(t, [fixture], { env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } });
    const { session } = await openTestSession(instance, directory);
    await writeFiles(home, scenario.homeFiles!);
    const turn = await runTestTurn(session as never, 'Name the capital.', () => undefined);
    await session.close({ reason: 'shutdown' });
    const output = turn.events.flatMap((event) => event.type === 'content.delta' && event.payload.streamKind === 'assistant_text'
      ? [event.payload.delta] : []).join('');
    assert.equal(output, [hidden, hidden, probes[2]].join(' '));
  });
}

test('a repeated JSON object contributes spellings only from its final subtree', async (t) => {
  const scenario = { homeFiles: {
    '.claude/.credentials.json': `{"claudeAiOauth":{"accessToken":"${first}"},"claudeAiOauth":{"accessToken":"${second}"}}`,
  } };
  assert.deepEqual(await publish(t, probes, () => scenario), [hidden, probes[1], hidden]);
});
