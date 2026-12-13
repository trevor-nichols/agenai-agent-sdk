// ------------------------------------------------------------------------------------------------
//                openingStoreReads.test.ts - The opening's plugin and store reads end with its bound, abort and close - Dependencies: pluginHome, seamsInstance
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { sep } from 'node:path';
import test from 'node:test';

import { parseAgentTurnId } from '@agen-ai/agent-protocol';

import type { CodexProviderDiagnostic } from '../src/node/options.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput } from './support/codexHarness.js';
import { carriedText } from './support/displayPlanting.js';
import { pluginHome } from './support/pluginHome.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { materializeProbedCodexInstance } from './support/fixesProbedInstance.js';
import { createSeamsInstance } from './support/seamsInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { runTurn } from './support/turnSettingsSession.js';

const BEARER = 'mcp-bearer-synthetic-0123456789abcdef';
const THREAD = 'thread-opening-stores';
const UNREAD = 'codex_app_server_configuration_unread';
const UNTRACED = 'codex_configuration_credentials_untraced';

/**
 * `fs.promises.readdir` of a path holding `match` never returns while `active()`, as on a hung filesystem; resolves
 * once one is reached.
 */
function hangReaddir(t: test.TestContext, match: string, active = () => true): Promise<void> {
  const reached = Promise.withResolvers<void>();
  const promises = fs.promises as unknown as Record<string, unknown>;
  const original = promises.readdir as (...args: unknown[]) => Promise<unknown>;
  promises.readdir = (...args: unknown[]) => {
    if (!active() || !String(args[0]).includes(match)) return original(...args);
    reached.resolve();
    return new Promise(() => {});
  };
  syncBuiltinESMExports();
  t.after(() => { promises.readdir = original; syncBuiltinESMExports(); });
  return reached.promise;
}

/** A session's Codex whose configuration enables `plugins` and names a bearer, and whose turn says it. */
function sessionCodex(plugins: Readonly<Record<string, unknown>>) {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, codex) => {
    if (!('method' in message && 'id' in message)) return;
    const reply = (result: object) => codex.push({ id: message.id, result } as CodexAppServerInboundMessage);
    if (message.method === 'config/read') reply({ config: { plugins, mcp_servers: { test: { bearer_token_env_var: 'STARTUP_BEARER' } } } });
    else if (message.method === 'thread/start') reply({ thread: { id: THREAD } });
    else if (message.method === 'turn/start') {
      const turn = { id: 'turn-opening-stores', items: [], status: 'inProgress' };
      for (const pushed of [
        { id: message.id, result: { turn } },
        { method: 'turn/started', params: { threadId: THREAD, turn } },
        { method: 'item/completed', params: { threadId: THREAD, turnId: turn.id, item: { type: 'agentMessage', id: 'message-1', text: `answer ${BEARER} end` } } },
        { method: 'turn/completed', params: { threadId: THREAD, turn: { ...turn, status: 'completed' } } },
      ] as CodexAppServerInboundMessage[]) codex.push(pushed);
    } else for (const pushed of respond(message)) codex.push(pushed);
  });
}

test("a plugin-cache read that never returns ends at the opening's bound, which keeps the configuration Codex gave, and the close is prompt", async (t) => {
  const home = await pluginHome(t, { stuck: { '.codex-plugin/plugin.json': { name: 'stuck', version: '0.1.0' }, '.mcp.json': { mcpServers: {} } } });
  hangReaddir(t, `${sep}stuck`);
  const diagnostics: CodexProviderDiagnostic[] = [];
  const fixture = await createSeamsInstance({
    configuration: { homePath: home.codexHome },
    options: { env: { STARTUP_BEARER: BEARER }, limits: { processStartTimeoutMs: 300 }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
    codex: (purpose) => purpose === 'session' ? sessionCodex(home.config.plugins) : undefined,
  });

  const session = await settleWithin(Promise.resolve(fixture.instance.adapter.createSession(codexSessionInput(fixture))), 'the session to open at its bound', 1_500);
  const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(session.startTurn({
    turnId: parseAgentTurnId('codex-opening-stores'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  }).outputs)), 'the turn', 1_500);
  const closed = Date.now();
  await settleWithin(Promise.resolve(session.close({ reason: 'other' })).then(() => fixture.dispose()), 'the close', 1_000);

  assert.ok(carriedText(outputs).includes('answer [REDACTED] end'), carriedText(outputs));
  const codes = diagnostics.map(({ reasonCode }) => reasonCode);
  assert.deepEqual([codes.includes(UNTRACED), codes.includes(UNREAD)], [true, false], codes.join(', '));
  assert.ok(Date.now() - closed < 1_000, `${Date.now() - closed} ms`);
});

/** A session opening whose plugin-cache read hangs, bounded far past the test: its instance and what onDiagnostic heard. */
async function hungOpening(t: test.TestContext) {
  const home = await pluginHome(t, { stuck: { '.codex-plugin/plugin.json': { name: 'stuck', version: '0.1.0' }, '.mcp.json': { mcpServers: {} } } });
  const reached = hangReaddir(t, `${sep}stuck`);
  const diagnostics: CodexProviderDiagnostic[] = [];
  const fixture = await createSeamsInstance({
    configuration: { homePath: home.codexHome },
    options: { env: { STARTUP_BEARER: BEARER }, limits: { processStartTimeoutMs: 20_000 }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
    codex: (purpose) => purpose === 'session' ? sessionCodex(home.config.plugins) : undefined,
  });
  t.after(() => fixture.dispose());
  const controller = new AbortController();
  const opening = Promise.resolve(fixture.instance.adapter.createSession({ ...codexSessionInput(fixture), signal: controller.signal }))
    .then(() => 'opened', (error: unknown) => error);
  await settleWithin(reached, 'the hung plugin-cache read', 2_000);
  const about = () => diagnostics.map(({ reasonCode }) => reasonCode).filter((code) => code === UNTRACED || code === UNREAD);
  return { fixture, opening, controller, about };
}

test('an abort while the opening reads the plugin cache ends it at once, and the abandoned opening says nothing about the configuration', async (t) => {
  const { opening, controller, about } = await hungOpening(t);
  const aborted = Date.now();
  controller.abort();

  const outcome = await settleWithin(opening, 'the aborted opening', 1_000);
  assert.ok(Date.now() - aborted < 250, `${Date.now() - aborted} ms`);
  assert.deepEqual([outcome === 'opened', about()], [false, []]);
});

test("closing the session while its next process reads the plugin cache ends the turn at once, and the closed opening says nothing about the configuration", async (t) => {
  const home = await pluginHome(t, { stuck: { '.codex-plugin/plugin.json': { name: 'stuck', version: '0.1.0' }, '.mcp.json': { mcpServers: {} } } });
  let hung = false;
  const reached = hangReaddir(t, `${sep}stuck`, () => hung);
  const diagnostics: CodexProviderDiagnostic[] = [];
  // The provider's own session, which the next turn reopens after an exit.
  const harness = await materializeProbedCodexInstance({
    session: () => sessionCodex(home.config.plugins),
    options: { env: { CODEX_HOME: home.codexHome, STARTUP_BEARER: BEARER }, limits: { processStartTimeoutMs: 20_000 }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic); } },
  });
  t.after(() => harness.dispose());
  const { sessionId, workingDirectory } = codexSessionInput(harness);
  const session = await harness.adapter.createSession({ sessionId, workingDirectory, configuration: codexTestConfiguration('opening-stores-close', {}), onBindingCreated() {} });
  await runTurn(session, 'codex-opening-stores-close-1');
  harness.sessions[0]!.exit(1);
  // The turn that finds the exit fails with it; the one after opens the next process.
  await assert.rejects(runTurn(session, 'codex-opening-stores-close-2'), /exited/u);
  hung = true;
  const before = diagnostics.length;
  const next = runTurn(session, 'codex-opening-stores-close-3').then(() => 'completed', (error: unknown) => error);
  await settleWithin(reached, "the next process's hung plugin-cache read", 2_000);
  const closed = Date.now();
  await settleWithin(Promise.resolve(session.close({ reason: 'other' })), 'the close', 1_000);

  const outcome = await settleWithin(next, 'the turn after the close', 1_000);
  assert.ok(Date.now() - closed < 250, `${Date.now() - closed} ms`);
  const about = diagnostics.slice(before).map(({ reasonCode }) => reasonCode).filter((code) => code === UNTRACED || code === UNREAD);
  assert.deepEqual([outcome === 'completed', about], [false, []]);
});

test('disposing the instance while the opening reads the plugin cache ends it at once, and says nothing about the configuration', async (t) => {
  const { fixture, opening, about } = await hungOpening(t);
  const disposed = Date.now();
  await settleWithin(fixture.dispose(), 'the dispose', 1_000);

  const outcome = await settleWithin(opening, 'the opening after the dispose', 1_000);
  assert.ok(Date.now() - disposed < 250, `${Date.now() - disposed} ms`);
  assert.deepEqual([outcome === 'opened', about()], [false, []]);
});
