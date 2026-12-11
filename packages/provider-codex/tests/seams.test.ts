// ------------------------------------------------------------------------------------------------
//                seams.test.ts - Driver hooks: session home, client identity, managed content, readiness clock (C9) - Dependencies: Codex harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import { parseAgentManagedContentCatalog } from '@agen-ai/agent-protocol';

import type { CodexSessionInput } from '../src/index.js';
import type { CodexAppServerInboundMessage } from '../src/node/protocol.js';
import { CODEX_RECORDED_USER_AGENT, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';
import { createSeamsInstance, sentRequests } from './support/seamsInstance.js';

const HOME_PATH = '/srv/codex-homes/codex-session-101';
const ENV = { PATH: '/usr/bin' };

function sessionCodex() {
  return createScriptedCodexProcess([
    { id: 'agenai-codex-1', result: { userAgent: CODEX_RECORDED_USER_AGENT } },
    { id: 'agenai-codex-2', result: { config: {} } },
    { id: 'agenai-codex-3', result: { requirements: null } },
    { id: 'agenai-codex-4', result: { thread: { id: 'thread-seams' } } },
  ] as CodexAppServerInboundMessage[]);
}

function promptEntry(contentId: string, name: string) {
  return {
    contentId, revision: 1, kind: 'prompt', source: 'team', status: 'available', name, byteSize: 24,
    digest: { algorithm: 'sha256', value: 'a'.repeat(64) },
    invocation: { kind: 'prompt_recipe', prompt: `Run the ${name} recipe.`, confirmation: 'none' },
  };
}

test('a per-session Codex home receives the session, becomes its CODEX_HOME and is released once after Codex closes', async (t) => {
  const codex = sessionCodex();
  const hooks: CodexSessionInput[] = [];
  const releasedWithCodexKilled: boolean[] = [];
  const harness = await createCodexTestInstance({
    processes: [codex],
    configuration: { env: ENV },
    options: { sessionHome: async (input) => {
      hooks.push(input);
      return { path: HOME_PATH, release: async () => { releasedWithCodexKilled.push(codex.killed()); } };
    } },
  });
  t.after(() => harness.dispose());

  const session = await harness.adapter.createSession(codexSessionInput(harness));
  assert.deepEqual(hooks.map(({ sessionId, workingDirectory, signal, ...rest }) =>
    [sessionId, workingDirectory, signal instanceof AbortSignal, rest]), [
    ['codex-session-101', harness.workingDirectory, true, {}],
  ]);
  assert.deepEqual(harness.spawned.map(({ purpose, env }) => [purpose, env]), [
    ['probe', ENV],
    ['probe', { ...ENV, CODEX_HOME: HOME_PATH }],
    ['probe', { ...ENV, CODEX_HOME: HOME_PATH }],
    ['session', { ...ENV, CODEX_HOME: HOME_PATH }],
  ]);
  assert.deepEqual(releasedWithCodexKilled, []);
  await session.close({ reason: 'other' });
  assert.deepEqual(releasedWithCodexKilled, [true]);
  await session.close({ reason: 'other' });
  await harness.dispose();
  assert.deepEqual(releasedWithCodexKilled, [true]);
});

test('a per-session Codex home is released when its Codex process cannot be spawned', async (t) => {
  let releases = 0;
  const harness = await createCodexTestInstance({
    processes: [],
    options: { sessionHome: async () => ({ path: HOME_PATH, release: async () => { releases += 1; } }) },
  });
  t.after(() => harness.dispose());

  await assert.rejects(async () => harness.adapter.createSession(codexSessionInput(harness)), { reasonCode: 'codex_app_server_spawn_failed' });
  assert.equal(releases, 1);
});

test('clientInfo names every Codex client and the threads it starts; the default is the package at its version', async (t) => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  for (const [name, clientInfo, expected] of [
    ['default', undefined, { name: 'agen_ai_provider_codex', version: manifest.version }],
    ['application', { name: 'acme_ide', version: '3.2.1' }, { name: 'acme_ide', version: '3.2.1' }],
  ] as const) {
    await t.test(name, async (t) => {
      const fixture = await createSeamsInstance(clientInfo ? { options: { clientInfo } } : {});
      t.after(() => fixture.dispose());
      const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
      await session.close({ reason: 'other' });

      const params = (method: string) => fixture.spawns.flatMap(({ purpose, codex }) =>
        sentRequests(codex).flatMap(([sent, sentParams]) => sent === method ? [[purpose, sentParams] as const] : []));
      const initialize = { clientInfo: { ...expected, title: 'AgenAI Agents SDK' }, capabilities: { experimentalApi: true, requiredHumanApproval: true } };
      assert.deepEqual(params('initialize'), [['probe', initialize], ['session', initialize]]);
      assert.deepEqual(params('thread/start').map(([purpose, sent]) => [purpose, sent?.serviceName]), [['session', expected.name]]);
    });
  }
});

test('managed content is unsupported without a catalog and lists the given catalog within the declared bound', async (t) => {
  const catalog = parseAgentManagedContentCatalog({
    revision: 3, entries: [promptEntry('prompt-release-notes', 'release notes'), promptEntry('prompt-triage', 'triage')],
  });
  for (const [name, managedContent] of [['without a catalog', undefined], ['with a catalog', catalog]] as const) {
    await t.test(name, async (t) => {
      const harness = await createCodexTestInstance({ processes: [sessionCodex()], ...(managedContent ? { options: { managedContent } } : {}) });
      t.after(() => harness.dispose());
      const session = await harness.adapter.createSession(codexSessionInput(harness));
      const listed = session.managedContent.kind === 'supported' ? await session.managedContent.listManagedContent() : 'unsupported';
      await session.close({ reason: 'other' });

      assert.deepEqual([harness.instance.capabilities.managedContent, listed], managedContent
        ? [{ kind: 'supported', contentKinds: ['prompt'], maxEntries: 2 }, catalog]
        : [{ kind: 'unsupported' }, 'unsupported']);
    });
  }
});

test('one readiness probe answers every check for 30 seconds of the injected clock', async (t) => {
  let clock = Date.parse('2026-11-19T15:00:00.000Z');
  const harness = await createCodexTestInstance({ options: { now: () => new Date(clock) } });
  t.after(() => harness.dispose());
  const probes = () => harness.spawned.filter(({ purpose }) => purpose === 'probe').length;

  assert.equal((await harness.instance.checkReadiness()).status, 'ready');
  assert.equal((await harness.instance.checkReadiness()).status, 'ready');
  assert.equal(probes(), 1);
  clock += 29_999;
  await harness.instance.checkReadiness();
  assert.equal(probes(), 1);
  clock += 2;
  assert.equal((await harness.instance.checkReadiness()).status, 'ready');
  assert.equal(probes(), 2);
});
