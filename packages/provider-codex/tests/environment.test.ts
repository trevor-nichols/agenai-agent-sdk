// ------------------------------------------------------------------------------------------------
//                environment.test.ts - The environment, launch arguments and directory every Codex process gets (D32) - Dependencies: Codex harness
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { isDeepStrictEqual } from 'node:util';

import type { CodexInstanceConfiguration } from '../src/index.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { codexSessionInput, createCodexTestInstance } from './support/codexHarness.js';

const API_KEY = 'sk-proj-seams-environment-7d31';
const LAUNCH = ['app-server', '--listen', 'stdio://'];

/** A session Codex answering from the recordings, API-key login included. */
function answeringCodex() {
  const respond = createCodexScriptResponder({});
  return createScriptedCodexProcess([], (message, codex) => {
    for (const reply of respond(message)) codex.push(reply);
  });
}

/** Sets variables on `process.env` for one test (undefined removes one) and restores them afterwards. */
function withProcessEnv(t: TestContext, values: Readonly<Record<string, string | undefined>>) {
  const saved = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const apply = (entries: Readonly<Record<string, string | undefined>>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  t.after(() => apply(saved));
}

/** The variables the cases vary; a failed whole-environment comparison would print the test machine's environment. */
function named(env: NodeJS.ProcessEnv) {
  return Object.fromEntries(['AGENAI_SEAMS_SENTINEL', 'HOME', 'HTTPS_PROXY', 'CODEX_HOME'].flatMap((key) => key in env ? [[key, env[key]]] : []));
}

/** Opens and closes one session; returns every spawn's purpose and what it received. */
async function spawnsOfOneSession(t: TestContext, configuration?: CodexInstanceConfiguration) {
  const harness = await createCodexTestInstance({ processes: () => answeringCodex(), ...(configuration ? { configuration } : {}) });
  t.after(() => harness.dispose());
  const session = await harness.adapter.createSession(codexSessionInput(harness));
  await session.close({ reason: 'other' });
  return harness.spawned;
}

test('every Codex process gets the application environment or the explicit env unchanged, with CODEX_HOME only for a configured home', async (t) => {
  withProcessEnv(t, {
    AGENAI_SEAMS_SENTINEL: 'inherited-sentinel',
    HOME: '/Users/seams-member',
    HTTPS_PROXY: 'http://proxy.internal.example:3128',
    CODEX_HOME: undefined,
  });
  const inherited = { ...process.env };
  const explicit = { HOME: '/Users/member', PATH: '/usr/bin', HTTPS_PROXY: 'http://proxy.member.example:8080' };
  const cases: readonly [string, CodexInstanceConfiguration | undefined, NodeJS.ProcessEnv][] = [
    ['inherited', undefined, inherited],
    ['explicit', { env: explicit }, explicit],
    ['inherited with a home', { homePath: '/srv/codex-home' }, { ...inherited, CODEX_HOME: '/srv/codex-home' }],
    ['explicit with a home', { env: explicit, homePath: '/srv/codex-home' }, { ...explicit, CODEX_HOME: '/srv/codex-home' }],
  ];
  for (const [name, configuration, env] of cases) {
    await t.test(name, async (t) => {
      const spawned = await spawnsOfOneSession(t, configuration);
      assert.deepEqual(spawned.map((spawn) => [spawn.purpose, named(spawn.env)]), [['probe', named(env)], ['session', named(env)]]);
      assert.deepEqual(spawned.map((spawn) => isDeepStrictEqual(spawn.env, env)), [true, true]);
    });
  }
});

test('API-key credentials add OPENAI_API_KEY and the ephemeral credential store, and pass OPENAI_BASE_URL only then', async (t) => {
  const gateway = { PATH: '/usr/bin', OPENAI_BASE_URL: 'https://gateway.internal.example/v1' };
  const cases: readonly [string, CodexInstanceConfiguration, readonly string[], NodeJS.ProcessEnv][] = [
    ['harness login', { env: gateway }, LAUNCH, gateway],
    ['API key', { env: gateway, credentials: { apiKey: API_KEY } }, [
      '-c', 'cli_auth_credentials_store="ephemeral"', '-c', 'openai_base_url="https://gateway.internal.example/v1"', ...LAUNCH,
    ], { ...gateway, OPENAI_API_KEY: API_KEY }],
  ];
  for (const [name, configuration, args, env] of cases) {
    await t.test(name, async (t) => {
      const spawned = await spawnsOfOneSession(t, configuration);
      assert.deepEqual(spawned.map((spawn) => [spawn.purpose, spawn.args, spawn.env]), [['probe', args, env], ['session', args, env]]);
    });
  }
});

test('a session given its working directory through a symlink runs Codex in the resolved directory', async (t) => {
  const codex = answeringCodex();
  const harness = await createCodexTestInstance({ processes: [codex] });
  t.after(() => harness.dispose());
  const links = await realpath(await mkdtemp(join(tmpdir(), 'codex-seams-links-')));
  t.after(() => rm(links, { recursive: true, force: true }));
  const linked = join(links, 'workspace');
  await symlink(harness.workingDirectory, linked, 'dir');

  const session = await harness.adapter.createSession(codexSessionInput(harness, { workingDirectory: linked }));
  await session.close({ reason: 'other' });

  assert.deepEqual(harness.spawned.map(({ purpose, cwd }) => [purpose, cwd]), [
    ['probe', harness.workingDirectory],
    ['session', harness.workingDirectory],
  ]);
  const threadStart = codex.sentMessages.find((message) => 'method' in message && message.method === 'thread/start');
  assert.equal((threadStart as { params?: { cwd?: string } } | undefined)?.params?.cwd, harness.workingDirectory);
});
