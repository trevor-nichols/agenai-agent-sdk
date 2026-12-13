// ------------------------------------------------------------------------------------------------
//                mcpDiscoveryReads.test.ts - Scope ownership, read deadlines and MCP reload
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { AgentOptions, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { marketplaceFixture, mcpWorkspace, holdReads, observations } from './support/mcpFixtures.js';

test('MCP learning joins concurrent probes and is an interruptible handshake before turns and reloads',
  { timeout: 5_000 }, async (t) => {
    const { workspace, file } = await mcpWorkspace(t);
    let sends = 0;
    let reloads = 0;
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
    const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => ({
      ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
        const agent = await sdk.Agent.create(options);
        return { ...agent,
          async send(message: string | SDKUserMessage, options?: SendOptions) { sends++; return agent.send(message, options); },
          async reload() { reloads++; },
        };
      } },
    }) });
    const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
    const gate = holdReads(t, file, file);
    const [turnScan, reloadScan] = gate.scans;
    const output = collect(session.startTurn(turn).outputs);
    try {
      await turnScan!.entered.promise;
      const readiness = Promise.all(Array.from({ length: 4 }, () => registry.checkReadiness(definition.instanceId)));
      assert(session.interruption.kind === 'supported');
      const interruption = await session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' });
      assert.equal(interruption.status, 'canceled');
      assert.equal(sends, 0);
      turnScan!.release.resolve();
      assert((await readiness).every(({ status }) => status === 'ready'));
      assert.equal(gate.reads, 1);
      assert.equal(events(await output).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'canceled');
      assert(session.operations.kind === 'supported');
      const reload = session.operations.invokeOperation({
        invocation: { invocationId: parseAgentOperationInvocationId('reload:pending'), operationId: parseAgentOperationId('cursor-reload-settings'),
          expectedRevision: 1, values: [] },
        observationTurnId: parseAgentTurnId('turn:pending-reload'),
      });
      await reloadScan!.entered.promise;
      assert.equal(reloads, 0);
      reloadScan!.release.resolve();
      assert.equal((await reload).status, 'completed');
      assert.equal(reloads, 1);
    } finally {
      gate.release();
      await output.catch(() => undefined);
      await registry.dispose();
    }
  });

test('a rejected MCP read publishes content-free diagnostics and a turn warning', async (t) => {
  const { workspace, file } = await mcpWorkspace(t);
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [
    { source: 'delta', payload: { type: 'text-delta', text: 'The native turn proceeded.' } },
  ] });
  const diagnostics: unknown[] = [];
  const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => sdk,
    onDiagnostic(entry) { diagnostics.push(entry); } });
  t.after(() => registry.dispose());
  const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
  const opener = fs.open;
  const mock = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    if (path === file) throw new Error('private fixture read failure');
    return Reflect.apply(opener, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    const output = await collect(session.startTurn(turn).outputs);
    const stream = events(output);
    assert.deepEqual(stream.slice(0, 2).map(({ type }) => type), ['turn.started', 'runtime.warning']);
    assert.equal(stream[1]?.type === 'runtime.warning' && stream[1].payload.code, 'cursor_credential_discovery_timeout');
    assert.equal(stream.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
    assert.deepEqual(diagnostics, [{ reasonCode: 'cursor_credential_discovery_timeout', exitCode: null, signal: null, stderrBytes: 0 }]);
    assert(!JSON.stringify([output, diagnostics]).includes('private fixture'));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const scope of ['project', 'marketplace'] as const) {
  test(`a deep ${scope} MCP file protects the first native output`, async (t) => {
    const { workspace, file } = await mcpWorkspace(t);
    const home = join(workspace, 'private-home');
    const priorHome = process.env.HOME;
    process.env.HOME = home;
    t.after(() => {
      if (priorHome === undefined) delete process.env.HOME;
      else process.env.HOME = priorHome;
    });
    const root = join(home, '.cursor/plugins/cache/cursor-public/fixture-plugin/1.0.0');
    const configPath = scope === 'project' ? file : join(root, '.mcp.json');
    const depth = '{"next":'.repeat(2200) + 'null' + '}'.repeat(2200);
    const secret = 'test-value-0000-mcp-deep';
    const servers = { fixture: { url: 'https://example.invalid/mcp',
      headers: { Authorization: 'Bearer ${MS010_DEEP_MCP_UNSET:-' + secret + '}' },
    } };
    await mkdir(dirname(configPath), { recursive: true });
    await writeFile(configPath, '{"unrelated":' + depth + ',"mcpServers":' + JSON.stringify(servers) + '}');
    if (scope === 'marketplace') await writeFile(join(root, '.cache-complete'), '');
    const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations(secret) });
    const { registry, instance } = await open({ settingSources: [scope === 'project' ? 'project' : 'plugins'], sdk: async () => sdk });
    try {
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const stream = events(await collect(session.startTurn(turn).outputs));
      const text = stream.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join('');
      // The Authorization header's whole value is protected beside its token.
      assert.equal(text, 'Authorization: [REDACTED]');
      assert.equal(stream.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
    } finally { await registry.dispose(); }
  });
}

test('a slow plugin scan does not delay learning a completed user MCP read', async (t) => {
  const key = 'test-value-0000-overlapping-mcp-file-token';
  const home = await mkdtemp(join(tmpdir(), 'cursor-mcp-overlap-'));
  const before = process.env.HOME;
  process.env.HOME = home;
  const user = join(home, '.cursor/mcp.json');
  const plugin = join(home, '.cursor/plugins/local/probe/.mcp.json');
  for (const file of [user, plugin]) await mkdir(dirname(file), { recursive: true });
  await writeFile(user, JSON.stringify({ mcpServers: { user: { url: 'https://example.invalid',
    headers: { Authorization: 'Bearer ' + key },
  } } }));
  await writeFile(plugin, JSON.stringify({ mcpServers: { plugin: { url: 'https://example.invalid' } } }));
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const opener = fs.open;
  const mocked = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    if (path === plugin) {
      entered.resolve();
      await blocked.promise;
    }
    return Reflect.apply(opener, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    blocked.resolve();
    mocked.mock.restore();
    syncBuiltinESMExports();
    if (before === undefined) delete process.env.HOME;
    else process.env.HOME = before;
    await rm(home, { recursive: true, force: true });
  });
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [], version: '1.4.2-' + key });
  const diagnostics: string[] = [];
  const { registry } = await open({ settingSources: ['user', 'plugins'], sdk: async () => sdk,
    onDiagnostic({ reasonCode }) { diagnostics.push(reasonCode); } });
  try {
    const [ready] = await Promise.all([registry.checkReadiness(definition.instanceId), entered.promise]);
    assert.equal(ready.version, '1.4.2-[REDACTED]');
    assert.deepEqual(diagnostics, ['cursor_credential_discovery_timeout', 'cursor_credential_discovery_timeout']);
  } finally {
    await registry.dispose();
  }
});

test('a project MCP path that becomes a FIFO after its check never holds a file thread', async (t) => {
  const { workspace, file } = await mcpWorkspace(t);
  const checked = join(workspace, 'checked.json');
  const ordinary = join(workspace, 'ordinary.txt');
  await writeFile(checked, '{"mcpServers":{}}');
  await writeFile(ordinary, 'ordinary');
  await rm(file);
  execFileSync('mkfifo', [file]);
  // The check sees a regular file, and the path is a FIFO by the time it is read.
  const original = fs.stat;
  const mock = t.mock.method(fs, 'stat', (path: unknown, ...args: unknown[]) => Reflect.apply(original, fs, [path === file ? checked : path, ...args]));
  syncBuiltinESMExports();
  try {
    for (let round = 0; round < 4; round++) {
      const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations('ordinary text') });
      const { registry, instance } = await open({ settingSources: ['project'], sdk: async () => sdk });
      try {
        const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
        const rows = events(await collect(session.startTurn(turn).outputs));
        assert.deepEqual(rows.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []), ['cursor_credential_discovery_timeout']);
      } finally { await registry.dispose(); }
    }
    assert.equal(await Promise.race([fs.readFile(ordinary, 'utf8'), delay(2_000, 'blocked')]), 'ordinary');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
    // A child process stands in as the FIFO's writer, because a held reader may occupy every file thread here.
    execFileSync(process.execPath, ['-e', `const fs = require('node:fs'); const p = ${JSON.stringify(file)};
      if (fs.existsSync(p)) fs.closeSync(fs.openSync(p, fs.constants.O_RDWR | fs.constants.O_NONBLOCK));`]);
  }
});

test('non-regular project and user MCP paths warn without opening or waiting for a writer', async (t) => {
  let cases = 0;
  for (const source of ['project', 'user'] as const) for (const kind of ['directory', 'fifo'] as const) {
    await t.test(`${source} ${kind}`, async (row) => {
      const { workspace } = await marketplaceFixture(row);
      const directory = join(source === 'project' ? workspace : process.env.HOME!, '.cursor');
      const path = join(directory, 'mcp.json');
      await mkdir(directory, { recursive: true });
      await rm(path, { force: true });
      if (kind === 'directory') await mkdir(path);
      else execFileSync('mkfifo', [path]);
      const sdk = createScriptedCursorSdk({ ...compatibility, rows: observations('ordinary text') });
      const { registry, instance } = await open({ settingSources: [source], sdk: async () => sdk });
      try {
        const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
        const rows = events(await collect(session.startTurn(turn).outputs));
        assert.deepEqual(rows.flatMap((event) => event.type === 'runtime.warning' ? [event.payload.code] : []),
          ['cursor_credential_discovery_timeout']);
        assert.equal(rows[1]?.type, 'runtime.warning');
        assert.equal(rows.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
        cases++;
      } finally { await registry.dispose(); }
    });
  }
  assert.equal(cases, 4);
});
