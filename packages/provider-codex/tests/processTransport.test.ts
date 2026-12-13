// ------------------------------------------------------------------------------------------------
//                processTransport.test.ts - Codex app-server launch and JSONL framing - Dependencies: scripted Codex process
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CodexAppServerProcessTransportError,
  createCodexAppServerProcessTransport,
  type CodexAppServerProcessSpawnOptions,
  type CodexAppServerProcessTransportOptions,
} from '../src/node/processTransport.js';
import { createScriptedCodexProcess, type ScriptedCodexProcess } from '../src/testing/index.js';

const CODEX_BINARY = '/usr/local/bin/codex';

function createTransport(codex: ScriptedCodexProcess, options: Partial<CodexAppServerProcessTransportOptions> = {}) {
  return createCodexAppServerProcessTransport({
    authMode: 'chatgpt', binaryPath: CODEX_BINARY, workingDirectory: '/workspace', env: {},
    spawner: () => codex.process,
    ...options,
  });
}

function recordSpawn(codex: ScriptedCodexProcess) {
  const spawns: { args: readonly string[]; options: CodexAppServerProcessSpawnOptions }[] = [];
  return {
    spawns,
    spawner: (_binaryPath: string, args: readonly string[], options: CodexAppServerProcessSpawnOptions) => {
      spawns.push({ args, options });
      return codex.process;
    },
  };
}

test('Codex process transport exchanges JSONL and closes the child process idempotently', async () => {
  const codex = createScriptedCodexProcess();
  const transport = createTransport(codex);

  await transport.send({ method: 'initialized', params: {} });
  assert.deepEqual(codex.sentMessages, [{ method: 'initialized', params: {} }]);

  const pending = transport.receive();
  codex.push({ method: 'turn/started', params: { threadId: 'thread-1' } });
  assert.deepEqual(await pending, { method: 'turn/started', params: { threadId: 'thread-1' } });

  const pendingAtClose = transport.receive();
  const firstClose = transport.close();
  const concurrentClose = transport.close();
  assert.equal(firstClose, concurrentClose);
  await assert.rejects(pendingAtClose, (error: unknown) =>
    error instanceof CodexAppServerProcessTransportError && error.reasonCode === 'codex_app_server_transport_closed');
  await firstClose;
  await transport.close();
  assert.equal(codex.killed(), true);
});

test('Codex process transport launches app-server as shipped, with no feature switches or lockdown overrides', async () => {
  const codex = createScriptedCodexProcess();
  const { spawns, spawner } = recordSpawn(codex);
  const env = { OPENAI_BASE_URL: 'https://ignored-chatgpt-gateway.example/v1', HOME: '/Users/operator', PATH: '/usr/bin' };
  const transport = createTransport(codex, { env, spawner });

  assert.deepEqual(spawns.map(({ args, options }) => [args, options.cwd, options.env]), [
    [['app-server', '--listen', 'stdio://'], '/workspace', env],
  ]);
  await transport.close();
});

test('Codex process transport passes only credential configuration in API-key mode', async () => {
  const codex = createScriptedCodexProcess();
  const { spawns, spawner } = recordSpawn(codex);
  const transport = createTransport(codex, {
    authMode: 'api_key',
    env: { OPENAI_BASE_URL: 'https://operator-gateway.example/v1', OPENAI_API_KEY: 'fake-private-api-key' },
    spawner,
  });

  assert.deepEqual(spawns.map(({ args }) => args), [[
    '-c', 'cli_auth_credentials_store="ephemeral"',
    '-c', 'openai_base_url="https://operator-gateway.example/v1"',
    'app-server', '--listen', 'stdio://',
  ]]);
  assert.equal(JSON.stringify(transport).includes('fake-private-api-key'), false);
  assert.equal(transport.takeApiKey?.(), 'fake-private-api-key');
  assert.equal(transport.takeApiKey?.(), undefined);
  await transport.close();
});

test('Codex process transport rejects relative binary paths before spawning', () => {
  let spawned = false;
  assert.throws(
    () => createTransport(createScriptedCodexProcess(), {
      binaryPath: 'codex',
      spawner: () => {
        spawned = true;
        return createScriptedCodexProcess().process;
      },
    }),
    (error: unknown) => error instanceof CodexAppServerProcessTransportError
      && error.reasonCode === 'codex_binary_path_not_absolute',
  );
  assert.equal(spawned, false);
});

test('Codex process transport rejects invalid stdout with redacted diagnostics', async () => {
  const codex = createScriptedCodexProcess();
  const transport = createTransport(codex);
  const pending = transport.receive();
  const line = 'OPENAI_API_KEY=super-secret-token AGENAI_HOSTD_SESSION_TOKEN=host-session-secret sk-1234567890abcdef';

  codex.writeStdout(`${line}\n`);

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof CodexAppServerProcessTransportError);
    assert.equal(error.reasonCode, 'codex_app_server_invalid_stdout');
    assert.deepEqual(error.diagnostics, { lineBytes: Buffer.byteLength(line) });
    for (const secret of ['super-secret-token', 'host-session-secret', 'sk-1234567890abcdef']) {
      assert.equal(`${error.message} ${JSON.stringify(error)}`.includes(secret), false);
    }
    return true;
  });
  await transport.close();
});
