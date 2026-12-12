// ------------------------------------------------------------------------------------------------
//                mcpLiteralCredentials.test.ts - Literal and serialized MCP values
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, events, open, sessionInput, turn } from './support.js';
import { marketplaceFixture, mcpWorkspace, observations, payload } from './support/mcpFixtures.js';
import { compatibility } from './support/recordings.js';

test('credential-named literal MCP environment entries are guarded in every configuration source', async (t) => {
  const environment = {
    GITHUB_TOKEN: 'test-value-0000-literal-github',
    API_KEY: 'test-value-0000-literal-api',
    DB_PASSWORD: 'test-value-0000-literal-password',
    LOG_LEVEL: 'info-ordinary-level',
    TEAM: 'platform-ordinary',
    ENABLED: 'on',
    SHORT_AUTH: 'short',
  };
  const secrets = [environment.GITHUB_TOKEN, environment.API_KEY, environment.DB_PASSWORD];
  const ordinary = [environment.LOG_LEVEL, environment.TEAM, environment.ENABLED, environment.SHORT_AUTH];
  const twins = secrets.map((value) => 'q'.repeat(value.length));
  const spec = { probe: { type: 'stdio' as const, command: 'probe', env: environment } };
  let cases = 0;
  for (const source of ['project', 'user', 'plugins', 'inline'] as const) {
    for (const mode of ['direct', 'ordered'] as const) {
      await t.test(`${source} ${mode}`, async (row) => {
        const { workspace } = await marketplaceFixture(row);
        const path = source === 'project' ? join(workspace, '.cursor/mcp.json')
          : source === 'user' ? join(process.env.HOME!, '.cursor/mcp.json')
          : join(process.env.HOME!, '.cursor/plugins/local/probe/.mcp.json');
        if (source !== 'inline') {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, JSON.stringify({ mcpServers: spec }));
        }
        const displays: string[] = [];
        const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations([...secrets, ...twins, ...ordinary].join(' ')) },
          { ordered: mode === 'ordered' });
        const { registry, instance } = await open({
          settingSources: source === 'inline' ? [] : [source],
          ...(source === 'inline' ? { mcpServers: spec } : {}),
          sdk: async () => sdk, displayPolicy(text) { displays.push(text); return text; },
        });
        try {
          const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
          const output = await collect(session.startTurn(turn).outputs);
          const rows = events(output);
          assert.equal(rows.flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
            payload([...secrets.map(() => '[REDACTED]'), ...twins, ...ordinary].join(' ')));
          const publicOutput = JSON.stringify([output, displays]);
          for (const secret of secrets) assert(!publicOutput.includes(secret));
          assert.equal(rows.findLast((entry) => entry.type === 'turn.completed')?.payload.outcome, 'completed');
          cases++;
        } finally { await registry.dispose(); }
      });
    }
  }
  assert.equal(cases, 8);
});

test('URL normalization cannot turn neighboring ordinary text into a credential', async (t) => {
  const { workspace, file } = await mcpWorkspace(t);
  const variable = 'MS010_URL_NORMALIZATION_TOKEN';
  const token = 'test-value-0000/../segment';
  const original = process.env[variable];
  process.env[variable] = token;
  t.after(() => { if (original === undefined) delete process.env[variable]; else process.env[variable] = original; });
  const suffixes = ['/probe', '/probe-ordinary-suffix'];
  const shortVariable = 'MS010_URL_SHORT_TOKEN';
  const shortOriginal = process.env[shortVariable];
  process.env[shortVariable] = 'T\token7x';
  t.after(() => {
    if (shortOriginal === undefined) delete process.env[shortVariable];
    else process.env[shortVariable] = shortOriginal;
  });
  await writeFile(file, JSON.stringify({ mcpServers: {
    ...Object.fromEntries(suffixes.map((suffix, index) => [
      `probe-${index}`, { url: `https://example.invalid/\${env:${variable}}${suffix}` },
    ])),
    short: { url: `https://example.invalid/\${env:${shortVariable}}/tail` },
  } }));
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations([
    ...suffixes.map((suffix) => `${suffix} ${token}`),
    'segment https://example.invalid/segment/probe Token7x',
  ].join(' | ')) });
  const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => sdk });
  try {
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(rows.flatMap((entry) => entry.type === 'content.delta' ? [entry.payload.delta] : []).join(''),
      payload('/probe [REDACTED] | /probe-ordinary-suffix [REDACTED] | segment https://example.invalid/segment/probe Token7x'));
    assert.equal(rows.findLast((entry) => entry.type === 'turn.completed')?.payload.outcome, 'completed');
  } finally { await registry.dispose(); }
});
