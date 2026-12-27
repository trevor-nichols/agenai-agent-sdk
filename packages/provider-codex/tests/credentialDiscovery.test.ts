// ------------------------------------------------------------------------------------------------
//                credentialDiscovery.test.ts - Declared masking through the public driver - Dependencies: guarded reads, scripted Codex
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  parseAgentEnvironmentId, parseAgentInstanceId, parseAgentProviderHistoryAnchor, parseAgentTurnId,
} from '@agen-ai/agent-protocol';
import type { AgentProviderReadiness, AgentProviderSession } from '@agen-ai/agent-runtime';

import { CODEX_PROVIDER_KEY } from '../src/index.js';
import { createCodexProviderDriver } from '../src/node/index.js';
import { codexRecord } from '../src/node/protocol.js';
import { createCodexScriptResponder, createScriptedCodexProcess } from '../src/testing/index.js';
import { createCodexAccountQuotaNativeServer } from './support/accountQuotaNativeServer.js';
import { createCodexLoginTestInstance, createScriptedCodexLogin, outcome } from './support/authLogin.js';
import { CODEX_TEST_BINARY, codexSessionInput } from './support/codexHarness.js';
import { messageTurn, streams } from './support/displayScriptedTurns.js';
import { observeCodexReads } from './support/hostInputs.js';
import { readProviderOutputs, settleWithin } from './support/providerExecutionReader.js';
import { createSeamsInstance, recordedCodex, sentRequests } from './support/seamsInstance.js';
import { codexTestConfiguration } from './support/testConfiguration.js';
import { createVerificationPeer } from './support/verificationPeer.js';

const restricted = { credentialDiscovery: 'declared-only', env: {} } as const;
const manifest = fileURLToPath(new URL('../package.json', import.meta.url));
const key = 'fixture-declared-key-000001';
const extra = 'fixture-declared-extra-000002';
const environmentSecret = 'fixture-declared-env-000003';

// homeGuard installs these hooks before importing the provider. Only home coordination, working
// directory metadata, fixture cleanup and the driver's own package version need filesystem access.
function monitor(paths: string[], work: () => Promise<void>) {
  return observeCodexReads((api, path) => {
    if (path === manifest || /\.(?:realpath|realpathSync|stat|lstat)$/u.test(api)) return;
    paths.push(path);
  }, work);
}

async function withoutDiscovery(work: () => Promise<void>) {
  const paths: string[] = [];
  await monitor(paths, work);
  assert.deepEqual(paths, []);
}

function run(session: Pick<AgentProviderSession, 'startTurn'>, id: string) {
  const execution = session.startTurn({
    turnId: parseAgentTurnId(id), interactionMode: 'default', parts: [{ type: 'text', text: 'Continue.' }],
  });
  return settleWithin(Array.fromAsync(readProviderOutputs(execution.outputs)), 'the scripted turn');
}

test('the driver validates discovery once, before a spawn, and instance JSON cannot override it', async () => {
  let reads = 0;
  const peer = createVerificationPeer();
  // @ts-expect-error Invalid JavaScript options fail at construction.
  assert.throws(() => createCodexProviderDriver({ credentialDiscovery: 'declarative', spawn: peer.spawn }), TypeError);
  await assert.rejects(createSeamsInstance({ configuration: { credentialDiscovery: 'ambient' }, codex: peer.codex }),
    { code: 'invalid_instance_configuration' });
  assert.equal(peer.processes.length, 0);
  await withoutDiscovery(async () => {
    const driver = createCodexProviderDriver({
      get credentialDiscovery(): 'declared-only' | 'ambient' { return ++reads === 1 ? 'declared-only' : 'ambient'; },
      spawn: peer.spawn, binaryPath: CODEX_TEST_BINARY, env: {},
    });
    const instance = await driver.materialize({
      providerKey: CODEX_PROVIDER_KEY, instanceId: parseAgentInstanceId('fixed-mode'), driverConfiguration: { catalogWorkingDirectory: tmpdir() },
    });
    try {
      const readiness = await instance.checkReadiness();
      assert.equal(readiness.status, 'ready');
      assert.equal(codexRecord(readiness.diagnostics.data).maskingMode, 'declared-only');
      assert.equal(reads, 1);
    } finally {
      await instance.dispose();
      peer.assertClosed();
    }
  });
});

test('a failed spawn, crash, refused configuration and missing account retain bounded coverage without fallback reads', async () => {
  for (const failure of ['spawn', 'crash', 'configuration', 'account'] as const) {
    await withoutDiscovery(async () => {
      let attempts = 0;
      const fixture = await createSeamsInstance({
        options: { ...restricted, extraSecretValues: [extra] },
        codex() {
          attempts++;
          if (failure === 'spawn') throw new Error(extra);
          if (failure === 'crash') return createScriptedCodexProcess([], (_request, child) => child.exit(1));
          return recordedCodex(failure === 'account'
            ? { 'account/read': { result: { account: null, requiresOpenaiAuth: true } } }
            : { 'config/read': { error: { code: -32603, message: `Invalid configuration: ${extra}` } } });
        },
      });
      try {
        const readiness = await fixture.instance.checkReadiness();
        assert.equal(attempts, 1);
        assert.equal(readiness.status, { spawn: 'unavailable', crash: 'unavailable', account: 'missing_credentials', configuration: 'ready' }[failure]);
        if (failure === 'configuration') assert.equal(codexRecord(readiness.diagnostics.data).settingsProbeStatus, 'unavailable');
        assert.equal(codexRecord(readiness.diagnostics.data).maskingMode, 'declared-only');
        assert.equal(JSON.stringify(readiness).includes(extra), false);
      } finally {
        await fixture.dispose();
      }
    });
  }
});

test('bounded diagnostics keep the SDK masking notice even when native details overflow or secrets match it', async () => {
  const error = { code: -32603, message: 'unavailable', data: Array.from({ length: 50 }, () => 'x'.repeat(1_000)) };
  for (const oversized of [false, true]) {
    const fixture = await createSeamsInstance({
      options: { ...restricted, extraSecretValues: ['maskingMode', 'declared-only'] },
      codex: () => oversized ? recordedCodex({ 'account/read': { error } }) : undefined,
    });
    try {
      const readiness = await fixture.instance.checkReadiness();
      assert.equal(readiness.status, oversized ? 'unavailable' : 'ready');
      const data = codexRecord(readiness.diagnostics.data);
      assert.equal(data.maskingMode, 'declared-only');
      if (oversized) assert.equal(data.truncated, true);
    } finally {
      await fixture.dispose();
    }
  }
});

test('native login, cancellation, account confirmation and logout work without inspecting the store', async (t) => {
  await withoutDiscovery(async () => {
    const cancel = createScriptedCodexLogin();
    const login = createScriptedCodexLogin();
    const logout = createScriptedCodexLogin();
    const { harness, authentication, read } = await createCodexLoginTestInstance(t, {
      options: restricted, logins: [cancel, login, logout],
    });
    const attempt = read(authentication.start({ attemptId: 'cancel', flow: 'browser' }));
    await attempt.untilAwaitingUser();
    const ending = attempt.rest();
    assert.deepEqual(await authentication.cancel({ attemptId: 'cancel' }), { status: 'canceled' });
    assert.deepEqual((await ending).map(outcome), ['canceled']);
    const next = read(authentication.start({ attemptId: 'login', flow: 'browser' }));
    await next.untilAwaitingUser();
    login.complete(true);
    assert.deepEqual((await next.rest()).map(outcome), ['completed']);
    assert.equal((await harness.instance.authenticationState!.read()).status, 'authenticated');
    assert.deepEqual(await authentication.signOut!({}), { status: 'completed' });
    assert.equal(logout.params('account/logout').length, 1);
    await harness.dispose();
  });
});

test('quota and environment retain their own operational configuration without a masking probe', async () => {
  await withoutDiscovery(async () => {
    const fixture = await createSeamsInstance({
      options: restricted, codex: (purpose) => purpose === 'account_quota' ? createCodexAccountQuotaNativeServer().process : undefined,
    });
    try {
      const { accountQuota, environment } = fixture.instance;
      const signal = new AbortController().signal;
      assert.equal(accountQuota.kind, 'query_and_observe');
      assert.equal((await accountQuota.query({ signal })).state, 'available');
      assert.ok(environment.kind !== 'unsupported');
      const environmentId = parseAgentEnvironmentId('declared-environment');
      const snapshot = await environment.readEnvironment({
        environmentId, signal, workingDirectory: fixture.workingDirectory, configuration: codexTestConfiguration(),
      });
      assert.equal(snapshot.environmentId, environmentId);
      assert.deepEqual(fixture.spawns.map(({ purpose }) => purpose), ['account_quota', 'environment']);
      for (const { codex } of fixture.spawns) {
        assert.ok(sentRequests(codex).some(([method]) => method === 'config/read'));
      }
    } finally {
      await fixture.dispose();
    }
  });
});

test('a session home retains account admission, history and releases across fresh, resumed and branched sessions', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'declared-session-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const peer = createVerificationPeer({
    reads: { 'account/read': ({ index }) => index === 0 ? { result: { account: null, requiresOpenaiAuth: true } } : undefined },
  });
  let releases = 0;
  await withoutDiscovery(async () => {
    const fixture = await createSeamsInstance({
      options: { ...restricted, extraSecretValues: ['maskingMode', 'declared-only'],
        sessionHome: async () => ({ path: home, async release() { releases++; } }) },
      codex: peer.codex,
    });
    try {
      const readiness = await fixture.instance.checkReadiness();
      assert.equal(readiness.status, 'ready');
      const diagnostics = codexRecord(readiness.diagnostics.data);
      assert.equal(diagnostics.maskingMode, 'declared-only');
      assert.deepEqual(diagnostics.authentication, { route: 'harness_login', home: 'session' });
      const { adapter } = fixture.instance;
      const input = codexSessionInput(fixture);
      const fresh = await adapter.createSession(input);
      await run(fresh, 'first');
      await fresh.close({ reason: 'other' });
      assert.equal(adapter.resumption.kind, 'supported');
      const resumed = await adapter.resumption.resumeSession({ ...input, binding: fresh.binding });
      await resumed.close({ reason: 'other' });
      assert.equal(adapter.branching.kind, 'through_turn');
      const child = await adapter.branching.branchSession({
        ...codexSessionInput(fixture, { sessionId: 'child-session' }),
        source: { sessionId: input.sessionId, binding: fresh.binding,
          throughTurn: { turnId: parseAgentTurnId('first'), historyAnchor: parseAgentProviderHistoryAnchor('native-1') } },
      });
      await child.close({ reason: 'other' });
      assert.equal(releases, 3);
      assert.deepEqual(fixture.spawns.filter(({ env }) => env.CODEX_HOME === home).map(({ purpose }) => purpose),
        ['probe', 'session', 'probe', 'session', 'probe', 'session']);
      assert.equal(peer.writes('account/read').length, 4);
    } finally {
      await fixture.dispose();
      peer.assertClosed();
    }
  });
});

test('declared key, environment and extra secrets stay masked across split deltas, evidence and stderr on repeated turns', async () => {
  const secrets = [key, environmentSecret, extra];
  const chunks = secrets.flatMap((value) => [value.slice(0, 10), value.slice(10), ' ']);
  const stderr: Buffer[] = [];
  const diagnostics: unknown[] = [];
  await withoutDiscovery(async () => {
    const fixture = await createSeamsInstance({
      options: {
        ...restricted, credentials: { apiKey: key }, env: { CODEX_API_KEY: environmentSecret }, extraSecretValues: [extra],
        stderr: (chunk) => { stderr.push(Buffer.from(chunk)); }, onDiagnostic: (value) => { diagnostics.push(value); },
      },
      codex: () => {
        const respond = createCodexScriptResponder({ turns: [messageTurn(chunks)] });
        return createScriptedCodexProcess([], (request, child) => {
          if ('method' in request && request.method === 'initialize') {
            for (const chunk of chunks) child.writeStderr(chunk);
          }
          for (const answer of respond(request)) child.push(answer);
        });
      },
    });
    try {
      const { instance } = fixture;
      await instance.configuration!.listConfiguration();
      let reentrant: Promise<AgentProviderReadiness> | undefined;
      const session = await instance.adapter.createSession(codexSessionInput(fixture, {
        onBindingCreated: () => { reentrant = Promise.resolve(instance.checkReadiness()); },
      }));
      assert.ok(reentrant);
      const readiness = await reentrant;
      assert.equal(readiness.status, 'ready');
      assert.equal(codexRecord(readiness.diagnostics.data).maskingMode, 'declared-only');
      for (const id of ['first', 'second']) {
        const outputs = await run(session, id);
        assert.equal(Object.values(streams(outputs)).join(''), '[REDACTED] '.repeat(3));
        assert.ok(outputs.some((output) => output.kind === 'event' && output.event.type === 'turn.completed' && output.evidence));
        for (const secret of secrets) assert.equal(JSON.stringify([readiness, outputs, diagnostics]).includes(secret), false);
      }
      await session.close({ reason: 'other' });
    } finally {
      await fixture.dispose();
    }
    assert.equal(Buffer.concat(stderr).toString(), '[REDACTED] '.repeat(3 * fixture.spawns.length));
  });
});

for (const declaredFirst of [true, false]) {
  test(`a shared home keeps discovery local when declared-only attaches ${declaredFirst ? 'first' : 'last'}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'discovery-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const home = join(root, 'codex');
    const alias = join(root, 'alias');
    await mkdir(home);
    await symlink(home, alias, 'dir');
    const stored = 'fixture-stored-000004';
    const configured = 'fixture-mcp-000005';
    const managed = 'fixture-header-000006';
    await writeFile(join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: stored } }));
    const text = [stored, configured, managed].join(' ');
    const codex = () => {
      const respond = createCodexScriptResponder({ turns: [messageTurn([text])] });
      return createScriptedCodexProcess([], (request, child) => {
        if (!('method' in request && 'id' in request)) return;
        const { id, method } = request;
        if (method === 'config/read') child.push({ id, result: { config: {
          mcp_servers: { test: { http_headers: { 'X-Api-Key': configured } } },
        } } });
        else if (method === 'configRequirements/read') child.push({ id, result: { requirements: {
          browserUse: { extension: { requestHeaders: [{ name: 'x-token', value: managed }] } },
        } } });
        else for (const answer of respond(request)) child.push(answer);
      });
    };
    const ambient: string[] = [];
    const declared: string[] = [];
    const fixtures: { limited: boolean; fixture: Awaited<ReturnType<typeof createSeamsInstance>> }[] = [];
    try {
      for (const limited of [declaredFirst, !declaredFirst]) {
        await monitor(limited ? declared : ambient, async () => {
          const fixture = await createSeamsInstance({
            options: { ...(limited ? restricted : {}), env: { HOME: root }, homePath: limited ? alias : home },
            codex,
          });
          fixtures.push({ limited, fixture });
          const readiness = await fixture.instance.checkReadiness();
          assert.equal(readiness.status, 'ready');
          assert.equal(codexRecord(readiness.diagnostics.data).maskingMode, limited ? 'declared-only' : undefined);
        });
      }
      for (const { limited, fixture } of fixtures) {
        await monitor(limited ? declared : ambient, async () => {
          const session = await fixture.instance.adapter.createSession(codexSessionInput(fixture));
          const outputs = await run(session, 'shared');
          assert.equal(Object.values(streams(outputs)).join(''), limited ? text : '[REDACTED] [REDACTED] [REDACTED]');
          await session.close({ reason: 'other' });
        });
      }
    } finally {
      await Promise.all(fixtures.map(({ limited, fixture }) => monitor(limited ? declared : ambient, fixture.dispose)));
    }
    assert.deepEqual(declared, []);
    assert.ok(ambient.includes('/etc/codex/requirements.toml'));
    assert.ok(ambient.includes(join(home, 'auth.json')));
    assert.ok(ambient.includes(join(home, '.env')));
    assert.ok(ambient.some((path) => path.startsWith(join(home, 'plugins', 'cache'))));
  });
}
