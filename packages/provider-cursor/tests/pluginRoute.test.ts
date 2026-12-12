// ------------------------------------------------------------------------------------------------
//                pluginRoute.test.ts - Cursor builds a plugin server with a URL as an HTTP server
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CursorProviderDiagnostic, CursorProviderOptions } from '../src/node/index.js';
import { collect, events, open, turn } from './support.js';
import { local } from './support/installed.js';

const url = 'http://127.0.0.1:1/mcp';
const id = 'fixture-client';
const headerValue = 'test-value-0000-header';
const secret = 'test-value-0000/+';
const envValue = 'test-value-0000-env';

async function installedText(t: TestContext, input: string, options: CursorProviderOptions) {
  const app = await local(t, async (send) => { await send({ type: 'text-delta', text: input }); });
  const diagnostics: CursorProviderDiagnostic[] = [];
  const { instance, registry } = await open({ settingSources: [], ...options, sdk: app.sdk,
    onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) });
  try {
    const session = await instance.adapter.createSession(app.input);
    const rows = events(await collect(session.startTurn(turn).outputs));
    assert.equal(app.sent.length, 1);
    assert(!diagnostics.some(({ reasonCode }) => reasonCode === 'cursor_credential_discovery_timeout'));
    assert.equal(rows.findLast((row) => row.type === 'turn.completed')?.payload.outcome, 'completed');
    return rows.flatMap((row) => row.type === 'content.delta' && row.payload.streamKind === 'assistant_text' ? [row.payload.delta] : []).join('');
  } finally { await registry.dispose(); }
}

async function pluginHome(t: TestContext, where: 'local' | 'marketplace', server: object) {
  const root = await mkdtemp(join(tmpdir(), 'cursor-plugin-route-'));
  const prior = { HOME: process.env.HOME, CURSOR_DATA_DIR: process.env.CURSOR_DATA_DIR };
  process.env.HOME = join(root, 'home');
  process.env.CURSOR_DATA_DIR = join(root, 'home', 'cursor-data');
  t.after(async () => {
    for (const [name, value] of Object.entries(prior)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    await rm(root, { recursive: true, force: true });
  });
  const dir = where === 'local' ? join(root, 'home/.cursor/plugins/local/probe') : join(root, 'home/.cursor/plugins/cache/cursor-public/probe/1.0.0');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { relay: server } }));
  if (where === 'marketplace') await writeFile(join(dir, '.cache-complete'), '');
}

const httpFields = { url, headers: { 'X-Fixture-Token': headerValue }, auth: { CLIENT_ID: id, CLIENT_SECRET: secret } };
// Cursor's plugin descriptor builder checks the URL first (977.js OD, 544.js EN).
const sent = 'Header <' + headerValue + '>. Raw <' + secret + '>. Basic <' + btoa(id + ':' + secret) + '>.';
const masked = 'Header <[REDACTED]>. Raw <[REDACTED]>. Basic <[REDACTED]>.';

for (const where of ['local', 'marketplace'] as const) {
  test(where + ' plugin server with only a URL: its HTTP credentials are protected (control)', async (t) => {
    await pluginHome(t, where, httpFields);
    assert.equal(await installedText(t, sent, { settingSources: ['plugins'] }), masked);
  });
  test(where + ' plugin server with a URL and a command: Cursor runs it over HTTP, so its HTTP credentials are protected', async (t) => {
    await pluginHome(t, where, { command: 'fixture-only', ...httpFields });
    assert.equal(await installedText(t, sent, { settingSources: ['plugins'] }), masked);
  });
  test(where + ' plugin server with a URL and a command: its stdio env reaches nothing (D68 parity)', async (t) => {
    await pluginHome(t, where, { command: 'fixture-only', env: { FIXTURE_TOKEN: envValue }, url });
    const input = 'Env <' + envValue + '>.';
    assert.equal(await installedText(t, input, { settingSources: ['plugins'] }), input);
  });
}
