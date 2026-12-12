import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentConfigurationRevisionId, parseAgentInstanceId, parseAgentProviderHistoryAnchor, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver, type ClaudeCodeProviderOptions } from '@agen-ai/provider-claude-code/node';

import type { ClaudeCodeDiagnostic } from '../src/node/diagnostics.js';
import { createAuthenticationFixture, readProgress } from './support/authenticationFixture.js';
import { sessionConfiguration } from './support/harness.js';
import { INITIALIZE, openRealPeer, settlesWithin, until } from './support/realPeer.js';

function report(reports: readonly ClaudeCodeDiagnostic[], operation: string) {
  return reports.filter((entry) => entry.reasonCode === 'claude_code_abandoned_call_settled' && entry.operation === operation)
    .map(({ outcome }) => outcome);
}

async function authDriver(t: Parameters<typeof createAuthenticationFixture>[0], direct: boolean,
  state: Parameters<typeof createAuthenticationFixture>[1], options: Partial<ClaudeCodeProviderOptions> = {}) {
  const fixture = await createAuthenticationFixture(t, state);
  const reports: ClaudeCodeDiagnostic[] = [];
  const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env,
    limits: { credentialReadMs: 100 }, onDiagnostic: (entry) => reports.push(entry), ...options });
  const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('instance-lifecycle'), driverConfiguration: {} };
  const registry = direct ? undefined : await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
  const instance = registry?.requireInstance(definition.instanceId) ?? await driver.materialize(definition);
  t.after(() => registry?.dispose() ?? instance.dispose());
  const authentication = instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  return { fixture, instance, authentication, reports };
}

for (const direct of [true, false]) {
  test(`pre-aborted readiness, configuration and authentication state send nothing, raw=${direct}`, async (t) => {
    const { fixture, instance } = await authDriver(t, direct, {});
    const signal = AbortSignal.abort();
    const reads: (() => unknown)[] = [
      () => instance.checkReadiness({ signal }),
      () => instance.configuration!.listConfiguration({ signal }),
      () => instance.authenticationState!.read({ signal }),
    ];
    for (const read of reads) await assert.rejects(Promise.resolve().then(read), { name: 'AbortError' });
    assert.deepEqual(await fixture.invocations(), []);
  });

  for (const readKind of ['readiness', 'configuration']) test(`aborting ${readKind} leaves a probe draining its inherited stdout, raw=${direct}`, async (t) => {
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, {}, direct);
    const recorded = join(peer.directory, 'probe-started');
    const script = join(peer.directory, 'claude');
    const source = await readFile(script, 'utf8');
    const probe = "if (args[0] === '--version')";
    assert.equal(source.split(probe).length, 2);
    await writeFile(script, source.replace(probe, `if (args[0] === '--version') {
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: ['ignore', 1, 2] });
      fs.writeFileSync(${JSON.stringify(recorded)}, String(child.pid));
      print('2.1.328 (Claude Code)\\n', 0);
    } else ${probe}`));
    const caller = new AbortController();
    const read = readKind === 'readiness' ? peer.instance.checkReadiness({ signal: caller.signal })
      : peer.instance.configuration!.listConfiguration({ signal: caller.signal });
    const checking = Promise.resolve(read);
    void checking.catch(() => undefined);
    let pid: number | undefined;
    await until(async () => {
      const saved = await readFile(recorded, 'utf8').catch(() => '');
      if (!saved) return false;
      pid = Number(saved);
      return Number.isSafeInteger(pid);
    });
    caller.abort();
    assert.equal((await settlesWithin(150, checking)).outcome, 'rejected');
    await assert.rejects(checking, { name: 'AbortError' });
    await peer.instance.dispose();
    await until(() => {
      try { process.kill(pid!, 0); return false; } catch { return true; }
    });
  });

  test(`readiness abort leaves a held SDK read after the native checks respond, raw=${direct}`, async (t) => {
    const sdk = Promise.withResolvers<never>();
    t.after(() => sdk.reject(new Error('scripted SDK was held')));
    const { instance, reports } = await authDriver(t, direct, { state: { statusFailure: 'malformed' } }, { sdk: () => sdk.promise });
    const caller = new AbortController();
    const reading = Promise.resolve(instance.checkReadiness({ signal: caller.signal }));
    void reading.catch(() => undefined);
    await until(() => reports.some(({ reasonCode }) => reasonCode === 'claude_code_auth_status_malformed'));
    caller.abort();
    assert.equal((await settlesWithin(150, reading)).outcome, 'rejected');
    await assert.rejects(reading, { name: 'AbortError' });
  });

  test(`a canceled unread sign-in stays registered through the public adapter, raw=${direct}`, async (t) => {
    const { fixture, authentication } = await authDriver(t, direct, {});
    const outputs = authentication.start({ attemptId: 'unread-registry', flow: 'terminal' });
    assert.deepEqual(await authentication.cancel({ attemptId: 'unread-registry' }), { status: 'canceled' });
    const reader = outputs[Symbol.asyncIterator]();
    assert.equal((await readProgress(reader)).status, 'canceled');
    assert.equal((await reader.next()).done, true);
    assert.deepEqual(await fixture.invocations('auth status'), []);
  });

  test(`aborting a running authentication-state command releases its caller, raw=${direct}`, async (t) => {
    const { fixture, instance } = await authDriver(t, direct, { state: { statusFailure: 'hang' } });
    const caller = new AbortController();
    const checking = Promise.resolve(instance.authenticationState!.read({ signal: caller.signal }));
    void checking.catch(() => undefined);
    await fixture.waitForDescendant();
    caller.abort();
    assert.equal((await settlesWithin(200, checking)).outcome, 'rejected');
    await assert.rejects(checking, { name: 'AbortError' });
    await instance.dispose();
    assert.deepEqual((await fixture.descendants()).running, []);
  });

  test(`a disposal that began before the sign-out's caller aborted owns its receipt, raw=${direct}`, async (t) => {
    const { fixture, instance, authentication, reports } = await authDriver(t, direct, { state: { account: 'subscription', logout: 'hang' } });
    const caller = new AbortController();
    const signingOut = authentication.signOut!({ signal: caller.signal });
    await fixture.waitForDescendant();
    const disposed = instance.dispose();
    // The registry calls the provider's dispose a microtask after its own.
    await delay(0);
    caller.abort();
    assert.equal((await signingOut).status, 'accepted');
    assert.deepEqual(report(reports, 'sign_out'), []);
    await disposed;
    assert.deepEqual((await fixture.descendants()).running, []);
    assert.deepEqual(report(reports, 'sign_out'), []);
  });

  test(`return releases a pending sign-in pull and keeps its one diagnostic, raw=${direct}`, async (t) => {
    const { fixture, authentication, reports } = await authDriver(t, direct, { state: { statusFailure: 'hang' } });
    const reader = authentication.start({ attemptId: 'return-while-reading', flow: 'terminal' })[Symbol.asyncIterator]();
    const pull = reader.next();
    await fixture.waitForDescendant();
    assert.equal((await settlesWithin(150, reader.return!())).outcome, 'resolved');
    assert.equal((await settlesWithin(150, pull)).outcome, 'resolved');
    assert.equal((await pull).done, true);
    await until(() => report(reports, 'login').length === 1);
    assert.deepEqual(report(reports, 'login'), ['canceled']);
  });

  test(`deadline stops polling and publishes one expiry after the reader leaves, raw=${direct}`, async (t) => {
    const { fixture, authentication, reports } = await authDriver(t, direct, {});
    const deadline = Date.now() + 3_500;
    const reader = authentication.start({ attemptId: 'deadline-cancel', flow: 'terminal', deadlineAt: new Date(deadline).toISOString() })[Symbol.asyncIterator]();
    assert.equal((await readProgress(reader)).status, 'awaiting_user');
    await fixture.update({ statusFailure: 'hang' });
    await fixture.waitForDescendant();
    await delay(Math.max(0, deadline - Date.now()) + 20);
    await reader.return!();
    await until(() => report(reports, 'login').length > 0);
    assert.deepEqual(report(reports, 'login'), ['expired']);
    assert.deepEqual((await fixture.descendants()).running, []);
    assert.equal((await fixture.invocations('auth status')).length, 2);
  });

  for (const kind of ['opening', 'fork']) test(`disposal owns the initial mode write of a canceled ${kind}, raw=${direct}`, async (t) => {
    const reports: ClaudeCodeDiagnostic[] = [];
    const peer = await openRealPeer(t, {
      responses: { initialize: [INITIALIZE] }, steps: [{ awaitControl: 'set_permission_mode' }, { pause: 3_000 }, { respond: 'set_permission_mode' }],
    }, { limits: { interruptGraceMs: 350 }, onDiagnostic: (entry) => reports.push(entry) }, direct);
    const caller = new AbortController();
    const context = {
      sessionId: parseAgentSessionId('disposed-opening'), workingDirectory: peer.directory, signal: caller.signal,
      onBindingCreated: () => assert.fail('the opening lost its required mode confirmation'),
      configuration: { ...sessionConfiguration, kind: 'selected' as const, revision: parseAgentConfigurationRevisionId('disposed-opening'),
        catalogRevision: 1, selections: [{ key: 'permission_mode', fieldRevision: 1, value: { fieldKind: 'single_select' as const, optionId: 'acceptEdits' } }] },
    };
    let opening;
    if (kind === 'fork') {
      const source = await peer.session('original-session');
      const branching = peer.instance.adapter.branching;
      assert.equal(branching.kind, 'through_turn');
      const binding = source.binding;
      const historyAnchor = parseAgentProviderHistoryAnchor(`claude-fork-v2:${binding.conversationId}:00000000-0000-4000-8000-000000000015`);
      opening = Promise.resolve(branching.branchSession({ ...context, source: {
        sessionId: parseAgentSessionId('original-session'), binding,
        throughTurn: { turnId: parseAgentTurnId('fork-source'), historyAnchor },
      } }));
    } else opening = Promise.resolve(peer.instance.adapter.createSession(context));
    void opening.catch(() => undefined);
    await until(async () => {
      const rows = await peer.traffic().catch(() => []);
      return rows.some((row) => row.in?.includes('"set_permission_mode"'));
    });
    const disposed = peer.instance.dispose();
    await delay(0);
    caller.abort();
    await assert.rejects(opening);
    assert.deepEqual(report(reports, 'mode'), []);
    await disposed;
    assert.deepEqual(report(reports, 'mode'), []);
  });

  for (const asyncFailure of [false, true]) test(`a required SDK admission dependency refuses opening, raw=${direct}, async=${asyncFailure}`, async (t) => {
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, {
      sdk: () => {
        if (asyncFailure) return Promise.reject(new Error('SDK initialization rejected'));
        throw new Error('SDK initialization threw');
      },
    }, direct);
    await assert.rejects(Promise.resolve().then(() => peer.session()), { reasonCode: 'claude_code_sdk_not_installed' });
    assert.equal((await peer.traffic().catch(() => [])).length, 0);
  });

  for (const rejected of [false, true]) test(`stderr observer failure reports without escaping, raw=${direct}, async=${rejected}`, async (t) => {
    const codes: string[] = [];
    let callbacks = 0;
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: [] }, {
      onDiagnostic: ({ reasonCode }) => codes.push(reasonCode),
      stderr: () => {
        callbacks += 1;
        if (rejected) return Promise.reject(new Error('stderr observer rejected'));
        throw new Error('stderr observer threw');
      },
    }, direct);
    const executable = join(peer.directory, 'claude');
    const source = await readFile(executable, 'utf8');
    const anchor = 'function session() {';
    assert.equal(source.split(anchor).length, 2);
    await writeFile(executable, source.replace(anchor, anchor + " process.stderr.write('test-value-0000\\n');"));
    const session = await peer.session();
    await session.close({ reason: 'shutdown' });
    await until(() => codes.includes('claude_code_application_callback_failed'));
    assert.equal(codes.filter((code) => code === 'claude_code_application_callback_failed').length, callbacks);
  });
}

test('raw disposal reports owed while a sent sign-out still has native cleanup', async (t) => {
  const fixture = await createAuthenticationFixture(t, { state: { account: 'subscription', logout: 'hang' } });
  const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env,
    limits: { credentialReadMs: 100, disposeTimeoutMs: 1 } });
  const instance = await driver.materialize({
    providerKey: driver.providerKey, instanceId: parseAgentInstanceId('owed-sign-out'), driverConfiguration: {},
  });
  t.after(() => instance.dispose());
  const authentication = instance.adapter.authentication;
  assert.equal(authentication.kind, 'supported');
  const signingOut = authentication.signOut!();
  await fixture.waitForDescendant();
  const [descendant] = (await fixture.descendants()).running;
  const [logout] = await fixture.invocations('auth logout');
  assert.ok(descendant && logout, 'the sign-out command and its descendant have started');
  const kill = process.kill.bind(process);
  let deferredSignal: NodeJS.Signals | number | undefined;
  const hold = t.mock.method(process, 'kill', (pid: number, signal?: NodeJS.Signals | number) => {
    // Hold only this fixture's group and its members until the disposal caller receives its receipt.
    if (signal && (pid === -logout.pid || pid === logout.pid || pid === descendant)) {
      deferredSignal = signal;
      return true;
    }
    return kill(pid, signal);
  });
  try {
    assert.deepEqual(await instance.dispose(), { cleanup: 'owed' });
    assert.equal(process.kill(descendant, 0), true);
  } finally {
    hold.mock.restore();
    if (deferredSignal) {
      kill(descendant, deferredSignal);
      kill(logout.pid, deferredSignal);
    }
  }
  assert.equal((await signingOut).status, 'accepted');
  await until(async () => (await fixture.descendants()).running.length === 0);
});
