// ------------------------------------------------------------------------------------------------
//                apiKeyDelivery.test.ts - Ordinary stdio-only key delivery through the driver - Dependencies: guarded Codex, verificationPeer
// ------------------------------------------------------------------------------------------------

import { guardedHome } from './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspect } from 'node:util';

import { parseAgentEnvironmentId, parseAgentInstanceId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';

import { CODEX_PROVIDER_KEY } from '../src/index.js';
import { createCodexProviderDriver } from '../src/node/index.js';
import { createVerifiedCodexProvider } from '../src/node/verification/discovery.js';
import type { CodexAppServerProcessSpawner } from '../src/node/processTransport.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { CODEX_TEST_BINARY, codexSessionInput } from './support/codexHarness.js';
import { messageTurn, streams } from './support/displayScriptedTurns.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { createSeamsInstance, recordedCodex, sentRequests } from './support/seamsInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { createVerificationPeer } from './support/verificationPeer.js';

const KEY = 'fixture-stdio-only-key-00001234';
const ENDPOINT = 'http://127.0.0.1:43101/v1';
const aliases = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OpenAI_Api_Key', 'codex_api_key', 'Codex_Access_Token'];
const stdio = { apiKeyDelivery: 'stdio-only', credentials: { apiKey: KEY } } as const;
const definition = { providerKey: CODEX_PROVIDER_KEY, instanceId: parseAgentInstanceId('stdio-keys') };
const login = 'account/login/start';

test('a probe, environment read and session each log in once through stdin with the ordinary configured endpoint', async (t) => {
  const workingDirectory = await mkdtemp(join(tmpdir(), 'stdio-keys-'));
  t.after(() => rm(workingDirectory, { recursive: true, force: true }));
  const sessionHome = join(workingDirectory, 'session');
  await mkdir(sessionHome);
  const env = { HOME: guardedHome()!, OPENAI_BASE_URL: ENDPOINT, SENTINEL: 'keep' };
  const inherited = { ...env, ...Object.fromEntries(aliases.map((name) => [name, 'competing-fixture'])) };
  const original = process.env;
  // This guarded test process has a synthetic parent environment for the entire instance lifetime.
  process.env = { ...inherited };
  t.after(() => { process.env = original; });
  const peer = createVerificationPeer();
  const starts: Parameters<CodexAppServerProcessSpawner>[] = [];
  let reads = 0;
  let releases = 0;
  const driver = createCodexProviderDriver({
    get apiKeyDelivery(): 'stdio-only' | 'environment-and-stdio' { return ++reads === 1 ? 'stdio-only' : 'environment-and-stdio'; },
    binaryPath: CODEX_TEST_BINARY,
    sessionHome: async () => ({ path: sessionHome, async release() { releases++; } }),
    spawn(...args) {
      starts.push(structuredClone(args));
      return peer.spawn(...args);
    },
  });
  const registry = await createAgentProviderRegistry({
    drivers: [driver],
    definitions: [{ ...definition, driverConfiguration: { catalogWorkingDirectory: workingDirectory, credentials: { apiKey: KEY } } }],
  });
  try {
    const instance = registry.requireInstance(definition.instanceId);
    const readiness = await instance.checkReadiness();
    assert.equal(readiness.status, 'ready');
    assert.equal(JSON.stringify(readiness).includes(KEY), false);
    assert.ok(instance.environment.kind !== 'unsupported');
    await instance.environment.readEnvironment({
      workingDirectory, configuration: codexTestConfiguration(), environmentId: parseAgentEnvironmentId('stdio-environment'),
      signal: new AbortController().signal,
    });
    const session = await instance.adapter.createSession(codexSessionInput({ workingDirectory }));
    await session.close({ reason: 'other' });
  } finally {
    await registry.dispose();
  }
  assert.deepEqual(process.env, inherited);
  assert.equal(reads, 1);
  assert.equal(releases, 1);
  assert.deepEqual(peer.processes.map(({ purpose }) => purpose), ['probe', 'environment', 'probe', 'session']);
  assert.equal(starts.length, peer.processes.length);
  for (const [index, { scripted, purpose }] of peer.processes.entries()) {
    const [command, args, options] = starts[index]!;
    assert.equal(command, CODEX_TEST_BINARY);
    assert.deepEqual(args, ['-c', 'cli_auth_credentials_store="ephemeral"', '-c', `openai_base_url="${ENDPOINT}"`,
      'app-server', '--listen', 'stdio://']);
    assert.deepEqual(options.env, index < 2 ? env : { ...env, CODEX_HOME: sessionHome });
    assert.equal(options.purpose, purpose);
    assert.equal(JSON.stringify(starts[index]).includes(KEY), false);
    const sent = scripted.sentMessages;
    assert.deepEqual(sent.slice(0, 3).map((frame) => 'method' in frame && frame.method), ['initialize', 'initialized', login]);
    assert.deepEqual(sentRequests(scripted).filter(([method]) => method === login), [[login, { type: 'apiKey', apiKey: KEY }]]);
    assert.equal(JSON.stringify(sent.filter((frame) => !('method' in frame) || frame.method !== login)).includes(KEY), false);
  }
  assert.equal(peer.receipts(login).length, starts.length);
  peer.assertClosed();
});

test('invalid or JSON delivery options and duplicate launch credentials fail before spawn without echoing the key', async () => {
  const peer = createVerificationPeer();
  // @ts-expect-error An unsupported JavaScript value must fail at construction.
  assert.throws(() => createCodexProviderDriver({ apiKeyDelivery: 'stdin', spawn: peer.spawn }), TypeError);
  const driver = createCodexProviderDriver({ ...stdio, env: {}, spawn: peer.spawn });
  for (const driverConfiguration of [
    { apiKeyDelivery: 'environment-and-stdio' },
    ...aliases.map((name) => ({ env: { [name]: 'another-key' } })),
    { env: { OTHER: `prefix-${KEY}` } }, { env: { [KEY]: 'duplicate-name' } },
    { env: { OPENAI_BASE_URL: `${ENDPOINT}/${KEY}` } },
    { binaryPath: `/tmp/${KEY}/codex` }, { homePath: `/tmp/${KEY}` }, { catalogWorkingDirectory: `/tmp/${KEY}` },
  ]) {
    await assert.rejects(async () => {
      const instance = await driver.materialize({ ...definition, driverConfiguration });
      await instance.dispose();
    }, (error: unknown) => error instanceof Error && !inspect(error, { depth: null }).includes(KEY));
  }
  assert.equal(peer.processes.length, 0);
});

test('a late session home or working directory cannot reintroduce the key into launch options', async () => {
  let releases = 0;
  const fixture = await createSeamsInstance({
    options: { ...stdio, credentialDiscovery: 'declared-only', env: {},
      sessionHome: async ({ workingDirectory, sessionId }) => ({
        path: sessionId === 'bad-home' ? join(workingDirectory, KEY) : guardedHome()!,
        async release() { releases++; },
      }),
    },
  });
  try {
    assert.equal((await fixture.instance.checkReadiness()).status, 'ready');
    const keyPath = join(fixture.workingDirectory, KEY);
    await mkdir(keyPath);
    for (const [sessionId, workingDirectory] of [['bad-home', fixture.workingDirectory], ['bad-directory', keyPath]] as const) {
      await assert.rejects(async () => fixture.instance.adapter.createSession(codexSessionInput(fixture, { sessionId, workingDirectory })),
        (error: unknown) => error instanceof Error && !inspect(error, { depth: null }).includes(KEY));
    }
    assert.deepEqual(fixture.spawns.map(({ purpose }) => purpose), ['probe']);
    assert.equal(releases, 2);
  } finally {
    await fixture.dispose();
  }
});

test('the effective credential route wins after merging instance values and a CLI login retains its native environment', async () => {
  const env = { CODEX_API_KEY: 'native-only-fixture' };
  const fixture = await createSeamsInstance({ options: { ...stdio, env }, configuration: { credentials: 'harness-login' } });
  try {
    assert.equal((await fixture.instance.checkReadiness()).status, 'ready');
    assert.equal(fixture.spawns.length, 1);
    const child = fixture.spawns[0]!;
    assert.deepEqual(child.env, env);
    assert.deepEqual(child.args, ['app-server', '--listen', 'stdio://']);
    assert.equal(sentRequests(child.codex).some(([method]) => method === login), false);
  } finally {
    await fixture.dispose();
  }
});

test('a refused stdio login closes its process without trying an environment login or starting work', async () => {
  const fixture = await createSeamsInstance({
    options: { ...stdio, env: {} },
    codex: () => recordedCodex({ [login]: { error: { code: 401, message: `Rejected ${KEY}` } } }),
  });
  try {
    const readiness = await fixture.instance.checkReadiness();
    assert.equal(readiness.reason?.code, 'codex_api_key_refused');
    assert.equal(JSON.stringify(readiness).includes(KEY), false);
    assert.equal(fixture.spawns.length, 1);
    const child = fixture.spawns[0]!;
    assert.deepEqual(child.env, {});
    assert.deepEqual(sentRequests(child.codex).map(([method]) => method), ['initialize', login]);
    assert.equal(child.codex.killed(), true);
  } finally {
    await fixture.dispose();
  }
});

for (const [apiKey, token] of [['7!xy', '7!xy'], ['  Bearer synthetic-value-1234  ', 'synthetic-value-1234']] as const) {
  test(`stdio-only keeps the ${apiKey === token ? 'short scalar' : 'padded authorization token'} masked across chunks`, async () => {
    const pieces = ['Echo ', token.slice(0, 2), token.slice(2), ' done.'];
    const stderr: Buffer[] = [];
    const fixture = await createSeamsInstance({
      options: {
        ...stdio, credentialDiscovery: 'declared-only', credentials: { apiKey }, env: {},
        stderr: (chunk) => { stderr.push(Buffer.from(chunk)); },
      },
      codex: () => {
        const respond = createCodexScriptResponder({ turns: [messageTurn(pieces)] });
        return createScriptedCodexProcess([], (request, child) => {
          if ('method' in request && request.method === login) for (const piece of pieces) child.writeStderr(piece);
          for (const reply of respond(request)) child.push(reply);
        });
      },
    });
    try {
      const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
      const execution = session.startTurn({
        turnId: parseAgentTurnId('stdio-turn'), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
      });
      const outputs = await settleWithin(Array.fromAsync(readProviderOutputs(execution.outputs)), 'the scripted turn');
      assert.equal(Object.values(streams(outputs)).join(''), 'Echo [REDACTED] done.');
      assert.equal(JSON.stringify(outputs).includes(token), false);
      await session.close({ reason: 'other' });
    } finally {
      await fixture.dispose();
    }
    assert.deepEqual(fixture.spawns.map(({ purpose }) => purpose), ['probe', 'session']);
    assert.equal(Buffer.concat(stderr).toString(), 'Echo [REDACTED] done.'.repeat(2));
    for (const child of fixture.spawns) {
      assert.deepEqual(child.env, {});
      assert.deepEqual(sentRequests(child.codex).filter(([method]) => method === login), [[login, { type: 'apiKey', apiKey }]]);
    }
  });
}

test('a verified instance refuses conflicting routes before spawn and an unverified probe before login', async () => {
  const peer = createVerificationPeer();
  const { driver } = createVerifiedCodexProvider({ readAuthority: () => 'one', readApproval: () => null,
    ...stdio, credentialDiscovery: 'declared-only', binaryPath: CODEX_TEST_BINARY, env: {},
    homePath: guardedHome(), catalogWorkingDirectory: tmpdir(), spawn: peer.spawn,
  });
  for (const env of [{ OPENAI_BASE_URL: ENDPOINT }, { HTTPS_PROXY: ENDPOINT }, { CODEX_MODEL_PROVIDER: 'custom' }]) {
    await assert.rejects(async () => driver.materialize({ ...definition, driverConfiguration: { env } }));
  }
  assert.equal(peer.processes.length, 0);
  const instance = await driver.materialize({ ...definition, driverConfiguration: {} });
  try {
    assert.equal((await instance.checkReadiness()).status, 'unavailable');
    assert.ok(peer.writes('config/read').length > 0);
    assert.equal(peer.writes(login).length, 0);
  } finally {
    await instance.dispose();
    peer.assertClosed();
  }
});

test('launch values cannot duplicate protected key forms or omit the verified catalog directory', async () => {
  const peer = createVerificationPeer();
  const verified = { ...stdio, credentialDiscovery: 'declared-only', binaryPath: CODEX_TEST_BINARY, env: {},
    homePath: guardedHome(), spawn: peer.spawn } as const;
  for (const options of [
    {}, { catalogWorkingDirectory: tmpdir(), clientInfo: { name: KEY, version: '1' } },
    { catalogWorkingDirectory: tmpdir(), clientInfo: { name: 'app', version: KEY } },
    { catalogWorkingDirectory: tmpdir(), credentials: { apiKey: `  ${KEY}  ` }, env: { OTHER: KEY } },
    { catalogWorkingDirectory: join(tmpdir(), KEY), credentials: { apiKey: ` Bearer ${KEY} ` } },
  ]) {
    const { driver } = createVerifiedCodexProvider({ readAuthority: () => 'one', readApproval: () => null, ...verified, ...options });
    await assert.rejects(async () => driver.materialize({ ...definition, driverConfiguration: {} }));
  }
  assert.equal(peer.processes.length, 0);
});
