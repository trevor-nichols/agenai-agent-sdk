// ------------------------------------------------------------------------------------------------
//                unfinishedReads.test.ts - A learning read that failed or was refused did not finish, and the turn says so (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { OpenCodeDiagnostic } from '../src/node/index.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeHarness, ofType, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn, runOpenCodeTurn, until } from './support/harness.js';
import { mcpBasic, remoteMcp } from './support/processCredentialScene.js';

const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_unfinished0001', ordinal: 0 };
const refused = Array.from({ length: 3 }, () => ({ status: 503 }));
const turn = (before: readonly OpenCodeRecordedEvent[] = []) => openCodeSyntheticTurn([...before,
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: 'Done.' } } },
  { event: { type: 'session.text.ended', data: { ...message, text: 'Done.' } } },
], 'msg_unfinished0001');

/** The turn's warnings and the instance's diagnostics, by code. */
async function warned(scenario: Readonly<Record<string, unknown>>) {
  const diagnostics: OpenCodeDiagnostic[] = [];
  const harness = await createOpenCodeHarness(scenario as never, {
    options: { limits: { requestTimeoutMs: 2_000 }, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) },
    driverConfiguration: { credentials: 'harness-login' },
  });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Go'));
    assert.equal(events.at(-1)?.type, 'turn.completed');
    await until(() => diagnostics.some(({ reasonCode }) => reasonCode === 'opencode_credential_read_late'), 'the diagnostic', 100).catch(() => undefined);
    return { warnings: ofType(events, 'runtime.warning').map((event) => event.payload.code), diagnostics: diagnostics.map(({ reasonCode }) => reasonCode) };
  } finally {
    await harness.dispose();
  }
}

test('a first configuration read OpenCode refuses on every attempt did not finish: a content-free diagnostic, and the session\'s '
  + 'first turn says so in a warning', { timeout: 30_000 }, async () => {
  const { warnings, diagnostics } = await warned({ events: [turn()], configReads: refused });
  assert.ok(diagnostics.includes('opencode_credential_read_late'), JSON.stringify(diagnostics));
  assert.ok(warnings.includes('opencode_credential_read_late'), JSON.stringify(warnings));
});

test('a configuration file naming a file the provider cannot read (a FIFO, one over 1 MiB) did not finish: a content-free '
  + 'diagnostic, and the session\'s first turn says so in a warning', { timeout: 30_000 }, async () => {
  for (const [name, make] of [['key.fifo', (path: string) => execFileSync('mkfifo', [path])],
    ['key.big', (path: string) => writeFileSync(path, 'k'.repeat(1_048_577))]] as const) {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-unread-')));
    try {
      make(join(project, name));
      const path = join(project, 'opencode.json');
      writeFileSync(path, JSON.stringify({ provider: { x: { options: { apiKey: `{file:./${name}}` } } } }));
      const { warnings, diagnostics } = await warned({ events: [turn()],
        config: [{ type: 'document', path, info: { providers: { x: { options: { apiKey: 'unread' } } } } }] });
      assert.ok(diagnostics.includes('opencode_credential_read_late'), `${name}: ${JSON.stringify(diagnostics)}`);
      assert.ok(warnings.includes('opencode_credential_read_late'), `${name}: ${JSON.stringify(warnings)}`);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  }
});

test('a reload read OpenCode refuses on every attempt during a turn did not finish: that turn says so in a warning', { timeout: 30_000 }, async () => {
  const { warnings, diagnostics } = await warned({ events: [turn([{ event: { type: 'config.updated', data: {} } }])], reloadedConfigReads: refused });
  assert.ok(diagnostics.includes('opencode_credential_read_late'), JSON.stringify(diagnostics));
  assert.ok(warnings.includes('opencode_credential_read_late'), JSON.stringify(warnings));
});

test('a prompt configuration answer protects held stderr while the provider route is outstanding', async () => {
  const key = 'test-value-0000-prompt-config-key';
  const chunks: string[] = [];
  let providerRequested = false;
  const harness = await createOpenCodeHarness({ version: '2.4.3', events: [turn()],
    config: [{ type: 'document', info: { providers: { fixture: { settings: { apiKey: key } } } } }],
    configReads: [{ stderr: `fixture reports ${key}` }] }, {
    driverConfiguration: { credentials: 'harness-login' },
    options: { limits: { requestTimeoutMs: 750 }, stderr: (chunk) => chunks.push(Buffer.from(chunk).toString()),
      async fetch(url, init) {
        if (new URL(String(url)).pathname === '/api/provider') {
          providerRequested = true;
          await new Promise<void>((resolve) => init?.signal?.addEventListener('abort', () => resolve(), { once: true }));
          return new Response(null, { status: 503 });
        }
        return globalThis.fetch(url, init);
      },
    },
  });
  try {
    await harness.createSession();
    await until(() => chunks.join('').includes('fixture reports'), 'the released stderr');
    assert.equal(providerRequested, true);
    assert.equal(chunks.join('').trim(), 'fixture reports [REDACTED]');
  } finally {
    await harness.dispose();
  }
});

test('reported MCP Basic and provider designations protect held stderr while a configuration file is outstanding',
  { timeout: 30_000 }, async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-delayed-config-')));
  const path = join(root, 'opencode.json');
  const providerKey = 'test-value-0000-early-designation';
  const pair = mcpBasic('fixture-client', 'test-value-0000-early-mcp');
  const chunks: string[] = [];
  const release = Promise.withResolvers<void>();
  const opened = Promise.withResolvers<void>();
  const requests = new Map<string, AbortSignal>();
  const budgetMs = 1_500;
  const open = files.open;
  const setTimer = globalThis.setTimeout;
  writeFileSync(path, '{}');
  t.mock.method(files, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0] === path) {
      opened.resolve();
      await release.promise;
    }
    return open(...args);
  });
  // Model a publication budget that expires before the budgeted HTTP reads. Keep their signals live
  // until the test checks the released output, then finish the real file read.
  t.mock.method(globalThis, 'setTimeout', (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    setTimer(callback, ms !== undefined && Number.isInteger(ms) && ms >= budgetMs - 1_000 && ms < budgetMs ? 20_000 : ms, ...args));
  syncBuiltinESMExports();
  try {
    const harness = await createOpenCodeHarness({ version: '2.4.3', events: [turn()],
      config: [{ type: 'document', path, info: { mcp: { servers: { fixture: remoteMcp({
        client_id: 'fixture-client', client_secret: 'test-value-0000-early-mcp',
      }) } } } }],
      providers: { data: [{ id: 'fixture', activation: 'enabled', env: ['FIXTURE_ACCESS'] }] },
      // A whole line, as OpenCode writes one: no protected value begins with its end, so none of it is held while OpenCode runs.
      configReads: [{ stderr: `fixture reports ${pair} and ${providerKey}; ordinary label\n` }],
    }, {
      driverConfiguration: { credentials: 'harness-login', env: { FIXTURE_ACCESS: providerKey, PATH: process.env.PATH } },
      options: { limits: { requestTimeoutMs: budgetMs }, stderr: (chunk) => chunks.push(Buffer.from(chunk).toString()),
        async fetch(url, init) {
          const route = new URL(String(url)).pathname;
          if (route === '/api/config' || route === '/api/provider') {
            assert.ok(init?.signal);
            requests.set(route, init.signal);
          }
          if (route === '/api/provider') await opened.promise;
          return globalThis.fetch(url, init);
        },
      },
    });
    const opening = harness.createSession();
    void opening.catch(() => undefined);
    try {
      await until(() => chunks.join('').includes('fixture reports'), 'the released stderr', 5_000);
      assert.equal(requests.get('/api/config')?.aborted, false);
      assert.equal(requests.get('/api/provider')?.aborted, false);
      assert.equal(chunks.join('').trim(), 'fixture reports Basic [REDACTED] and [REDACTED]; ordinary label');
    } finally {
      opened.resolve();
      release.resolve();
      await opening.catch(() => undefined);
      await harness.dispose();
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(root, { recursive: true, force: true });
  }
});
