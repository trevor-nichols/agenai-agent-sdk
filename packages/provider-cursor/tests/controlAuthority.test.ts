// ------------------------------------------------------------------------------------------------
//                controlAuthority.test.ts - One private account and team across Cursor Local admission
// ------------------------------------------------------------------------------------------------

import './support/isolatedHome.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseAgentSessionId, type AgentSessionBinding } from '@agen-ai/agent-protocol';
import type { SdkAuthStatus } from '@cursor/sdk';

import { parseCursorControlReceipt } from '../src/index.js';
import { createCursorControlledProvider, type CursorSdkModule } from '../src/node/index.js';
import { createScriptedCursorSdk, loadCursorFixture } from '../src/testing/index.js';
import { collect, definition, fakeKey, sessionInput, turn } from './support.js';
import { controlPeer } from './support/controlPeer.js';
import { cursorSdkCallCensus } from './support/sdkCallCensus.js';
import type { McpAuthDecision } from './support/selectionPlatform.js';

// Node runs this file in its own process. The fixture preload removes CURSOR_* but leaves aliases.
for (const key of Object.keys(process.env)) {
  if (/^(?:CURSOR|GROK_BUILD)_API_KEY$/iu.test(key)) delete process.env[key];
}

const fixture = await loadCursorFixture('compatibility');
const backendUrl = 'https://api2.cursor.sh';
const email = 'private-account@example.invalid';
const teamId = 81234799;
const loggedIn = { status: 'logged-in', backendUrl, email, apiKeyExpiresAtMs: Date.now() + 600_000 } as const;
type Approval = ReturnType<Parameters<typeof createCursorControlledProvider>[0]['readApproval']>;
type ListOptions = Parameters<CursorSdkModule['Cursor']['models']['list']>[0];

test('controlled direct opening keeps the approved session when the binding callback mutates the caller input', async t => {
  const app = await controlPeer(t, { direct: true });
  const { input, launch } = await app.approve();
  const scope = { instanceId: definition.instanceId, sessionId: input.sessionId, workingDirectory: app.workspace };
  const replacement = parseAgentSessionId('other-session');
  const bindings: string[] = [];
  let checksAtBinding = 0;
  const opening = {
    ...input,
    onBindingCreated(binding: AgentSessionBinding) {
      bindings.push(binding.conversationId);
      checksAtBinding = app.approvalScopes.length;
      opening.sessionId = replacement;
    },
  };
  const session = await app.adapter.createSession(opening);
  try {
    assert.equal(opening.sessionId, replacement);
    const outputs = await collect(session.startTurn({ ...turn, interactionMode: launch.interactionMode }).outputs);
    const events = outputs.flatMap(output => output.kind === 'event' ? [output.event] : []);
    assert.deepEqual(events.flatMap(event => event.type === 'turn.completed'
      ? [[event.sessionId, event.turnId, event.payload.outcome]] : []), [[scope.sessionId, turn.turnId, 'completed']]);
    assert.ok(events.every(event => event.sessionId === scope.sessionId));
    assert.deepEqual(launch.proposal.scope, scope);
    assert.ok(checksAtBinding > 0 && app.approvalScopes.length > checksAtBinding);
    for (const approved of app.approvalScopes) assert.deepEqual(approved, scope);
    assert.equal(app.sends.length, 1);
  } finally {
    await session.close({ reason: 'other' });
    await app.owner.dispose();
  }
  const receipt = parseCursorControlReceipt(launch.receipt());
  assert.deepEqual(bindings, [receipt.ids.sessionId]);
  assert.equal(receipt.terminal, 'completed');
  assert.equal(receipt.cleanup, 'confirmed');
  await app.assertReleased();
});

for (const scenario of ['approved', 'revoked', 'authority changed', 'rejected after revocation']) {
  test(`controlled Local MCP sign-in rechecks a pending positive answer (${scenario})`, async t => {
    const validated = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<McpAuthDecision>();
    const requests: string[] = [];
    let delivered: McpAuthDecision | undefined;
    const app = await controlPeer(t, {
      direct: true,
      async onMcpAuthRequest({ toolCallId }) {
        requests.push(toolCallId);
        // Local waits for its inline executor request before it can return the Run.
        if (toolCallId === 'auth-1') return { kind: 'approved' };
        return answer.promise;
      },
    });
    const { launch, submit, session } = await app.open();
    try {
      const auth = app.creates[0]?.local?.onMcpAuthRequest;
      assert.ok(auth);
      const early = auth({ serverName: 'local-fixture', toolCallId: 'before-run' });
      app.hooks.run = run => {
        const pending = auth({ serverName: 'local-fixture', toolCallId: 'during-send' });
        return {
          id: run.id, agentId: run.agentId, requestId: run.requestId, model: run.model,
          cancel: () => run.cancel(), stream: () => run.stream(),
          async wait() {
            validated.resolve();
            delivered = await pending;
            return run.wait();
          },
        };
      };
      const completed = submit();
      await Promise.race([validated.promise, completed.then(() => assert.fail('Missing Run.wait'))]);
      assert.equal(launch.receipt().send, 'dispatched');
      assert.deepEqual(requests, ['before-run', 'auth-1', 'during-send']);
      assert.equal(app.evidence.mcpAnswer, undefined);
      if (scenario === 'authority changed') app.host.authority = 'new-authority';
      else if (scenario !== 'approved') launch.revoke();
      const decision: McpAuthDecision = scenario === 'rejected after revocation'
        ? { kind: 'rejected', reason: 'No sign-in.' } : { kind: 'approved' };
      answer.resolve(decision);
      assert.deepEqual(await early, decision.kind === 'approved' ? undefined : decision);
      await completed;
      const denied = scenario === 'revoked' || scenario === 'authority changed';
      assert.deepEqual(delivered, denied ? undefined : decision);
      assert.equal(app.sends.length, 1);
      assert.equal(launch.receipt().terminal, 'completed');
    } finally {
      answer.resolve({ kind: 'rejected', reason: 'Fixture closed.' });
      await session.close({ reason: 'other' });
      await app.owner.dispose();
    }
    assert.equal(parseCursorControlReceipt(launch.receipt()).cleanup, 'confirmed');
  });
}

for (const scenario of ['resolved', 'rejected', 'threw synchronously', 'interrupted']) {
  test(`controlled MCP approval ends at native settlement before the terminal is consumed (${scenario})`, async t => {
    const settled = Promise.withResolvers<void>();
    const drain = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<McpAuthDecision>();
    const app = await controlPeer(t, {
      direct: true,
      async onMcpAuthRequest({ toolCallId }) {
        return toolCallId === 'pending' ? answer.promise : { kind: 'approved' };
      },
    });
    const { launch, session, submit } = await app.open();
    const auth = app.creates[0]?.local?.onMcpAuthRequest;
    assert.ok(auth);
    const request = { serverName: 'local-fixture', toolCallId: 'pending' };
    let pending: ReturnType<typeof auth> | undefined;
    app.hooks.run = run => ({
      id: run.id, agentId: run.agentId, requestId: run.requestId, model: run.model,
      cancel: () => run.cancel(),
      wait: scenario === 'threw synchronously' ? () => {
        pending = auth(request);
        throw new Error('Offline wait threw');
      } : async () => {
        pending = auth(request);
        const result = await run.wait();
        // Resume the test after both the native promise and its observers have run.
        setImmediate(settled.resolve);
        if (scenario === 'interrupted') await drain.promise;
        if (scenario === 'rejected') throw Object.assign(new Error('Offline wait failed'), { code: 'ECONNRESET' });
        return result;
      },
      async *stream() {
        yield* run.stream();
        if (scenario === 'threw synchronously') settled.resolve();
        await drain.promise;
      },
    });
    const completed = submit();
    try {
      await Promise.race([settled.promise, completed.then(() => assert.fail('No native wait'))]);
      assert.equal(session.interruption.kind, 'supported');
      const stop = scenario === 'interrupted'
        ? session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' }) : undefined;
      assert.equal(launch.receipt().send, 'dispatched');
      assert.equal(launch.receipt().terminal, undefined);
      assert.ok(pending);
      answer.resolve({ kind: 'approved' });
      const late = auth({ ...request, toolCallId: 'late' });
      assert.deepEqual(await Promise.all([pending, late]), [undefined, undefined]);
      drain.resolve();
      await stop;
    } finally {
      answer.resolve({ kind: 'rejected', reason: 'Fixture closed.' });
      drain.resolve();
      await completed;
      await session.close({ reason: 'other' });
      await app.owner.dispose();
    }
    const receipt = parseCursorControlReceipt(launch.receipt());
    assert.equal(receipt.cleanup, 'confirmed');
    assert.equal(receipt.observations.some(fact => fact.kind === 'uncertain'), false);
  });
}

function environment(t: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

async function account(t: TestContext, credentials: 'harness-login' | { apiKey: string } = 'harness-login') {
  const workingDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'cursor-control-account-')));
  const store = join(workingDirectory, 'synthetic-login');
  writeFileSync(store, 'fixture revision 1');
  const scripted = createScriptedCursorSdk(fixture);
  const lists: ListOptions[] = [];
  const state: {
    path: string;
    identity: SdkAuthStatus;
    authority: string | null;
    approval: Approval;
    beforeStatus?: () => void | Promise<void>;
    beforeList?: () => void;
    beforeApproval?: () => void;
    reads: number;
  } = { path: store, identity: loggedIn, authority: 'private-account-revision', approval: null, reads: 0 };
  const port = cursorSdkCallCensus({
    ...scripted, getDefaultSdkAuthPath: () => state.path,
    // The scripted agent never reserves an initial run.
    Agent: { ...scripted.Agent, async listRuns() { return { items: [] }; } },
    Cursor: {
      auth: {
        async status() {
          state.reads++;
          const snapshot = state.identity;
          await state.beforeStatus?.();
          return snapshot;
        },
        async login() { throw new Error('Login is never part of a status read.'); },
        async logout() { throw new Error('Unexpected logout.'); },
      },
      models: {
        async list(options) {
          lists.push(options);
          state.beforeList?.();
          return [{ id: 'tern-2', displayName: 'Tern 2' }];
        },
      },
    },
  });
  // Preserve the real SDK's stable method identities while retaining sent-call instrumentation.
  const sdk = {
    ...port, Agent: { create: port.Agent.create, listRuns: port.Agent.listRuns },
    Cursor: { models: { list: port.Cursor.models.list }, auth: { ...port.Cursor.auth!, status: port.Cursor.auth!.status } },
  };
  const options = {
    version: 1 as const, credentials, cursorTeamId: teamId, sdk: async () => sdk,
    readAuthority: () => state.authority,
    readApproval() { state.beforeApproval?.(); return state.approval; },
  };
  const provider = createCursorControlledProvider(options);
  const owner = await provider.driver.materialize(definition);
  t.after(async () => {
    try { assert.equal(await owner.dispose(), undefined); }
    finally { rmSync(workingDirectory, { force: true, recursive: true }); }
  });
  const discover = (signal?: AbortSignal) => provider.discover({ instanceId: definition.instanceId, workingDirectory, signal });
  async function approve() {
    const discovery = await discover();
    assert.equal(discovery.kind, 'available');
    const result = provider.prepare({ discovery, sessionId: sessionInput.sessionId, selection: { model: { id: 'tern-2' } },
      expiresAtMs: Date.now() + 60_000 });
    assert.equal(result.kind, 'ready');
    const { launch } = result;
    state.approval = launch.approval;
    const open = () => owner.adapter.createSession({ ...sessionInput, workingDirectory, configuration: launch.sessionConfiguration });
    return { open, launch };
  }
  function rotate() {
    writeFileSync(store + '.new', 'fixture revision 2');
    renameSync(store + '.new', store);
  }
  return { discover, approve, rotate, lists, state, options, sdk, store, owner, calls: scripted.calls,
    authentication: owner.adapter.authentication };
}

for (const optional of [true, false]) {
  test(`stored login, private team and host revision bind all three reads and one create (optional fields ${optional})`, async t => {
    const app = await account(t);
    if (!optional) app.state.identity = { status: 'logged-in', backendUrl };
    // A JavaScript caller using the native spelling must never silently lose the team scope.
    const { cursorTeamId, ...withoutTeam } = app.options;
    assert.throws(() => createCursorControlledProvider({ ...withoutTeam, ...{ teamId: cursorTeamId } }), /cursorTeamId/u);
    assert.throws(() => createCursorControlledProvider({ ...app.options, ...{ teamId: cursorTeamId } }), /cursorTeamId/u);
    app.options.cursorTeamId++;
    const { open, launch } = await app.approve();
    const session = await open();
    await collect(session.startTurn({ ...turn, interactionMode: launch.interactionMode }).outputs);
    await session.close({ reason: 'other' });
    assert.deepEqual(app.lists, [{ teamId }, { teamId }, { teamId }]);
    assert.equal(app.calls.create.length, 1);
    assert.equal(app.calls.create[0]?.teamId, teamId);
    assert.equal(Object.hasOwn(app.calls.create[0]!, 'apiKey'), false);
    assert.equal(app.calls.send.length, 1);
    assert.equal(app.state.reads, 6);
    const receipt = parseCursorControlReceipt(launch.receipt());
    assert.equal(receipt.runtime?.route, 'harness_login');
    assert.equal(receipt.send, 'settled');
    const evidence = JSON.stringify([launch.proposal.runtime, receipt]);
    for (const value of [app.store, email, backendUrl, String(teamId), 'private-account-revision']) {
      assert.equal(evidence.includes(value), false);
    }
  });
}

for (const [label, identity] of [
  ['signed out', { status: 'logged-out' }], ['wrong backend', { ...loggedIn, backendUrl: 'https://example.invalid' }],
  ['expired', { ...loggedIn, apiKeyExpiresAtMs: Date.now() - 60_000 }], ['invalid expiry', { ...loggedIn, apiKeyExpiresAtMs: NaN }],
  ['blank account', { ...loggedIn, email: ' ' }], ['oversized account', { ...loggedIn, email: 'a'.repeat(1025) }],
] as const) {
  test(`unverified status prevents the first catalog read (${label})`, async t => {
    const app = await account(t);
    app.state.identity = identity;
    assert.equal((await app.discover()).kind, 'unavailable');
    assert.equal(app.lists.length, 0);
    assert.equal(app.calls.create.length, 0);
  });
}

for (const key of ['CURSOR_API_KEY', 'grok_build_api_key', 'CURSOR_API_KEY_FILE', 'CURSOR_SERVICE_ACCOUNT_KEY',
  'CURSOR_AGENT_SOCKET', 'CURSOR_BACKEND_URL']) {
  test(`stored login refuses competing ${key} before status, list or creation`, async t => {
    environment(t, key, key === 'CURSOR_BACKEND_URL' ? 'https://example.invalid' : fakeKey);
    const app = await account(t);
    const result = await app.discover();
    assert.equal(result.kind, 'unavailable');
    assert.equal(JSON.stringify(result).includes(fakeKey), false);
    assert.equal(app.state.reads, 0);
    assert.equal(app.lists.length, 0);
    assert.equal(app.calls.create.length, 0);
  });
}

for (const credentials of ['harness-login', { apiKey: fakeKey }] as const) {
  const route = credentials === 'harness-login' ? credentials : 'api-key';
  test(`controlled ${route} readiness makes no unscoped calls without authority`, async t => {
    const app = await account(t, credentials);
    app.state.authority = null;
    assert.equal(app.owner.authenticationState, undefined);
    const readiness = await app.owner.checkReadiness();
    assert.equal(readiness.status, 'unavailable');
    assert.equal(readiness.reason?.code, 'cursor_control_discovery_required');
    assert.match(readiness.reason!.message, /discover\(\)/u);
    assert.ok(app.owner.configuration);
    await assert.rejects(async () => app.owner.configuration!.listConfiguration());
    assert.equal((await app.discover()).kind, 'unavailable');
    assert.equal(app.state.reads, 0);
    assert.equal(app.lists.length, 0);
    assert.equal(app.calls.create.length, 0);
  });

  test(`only discovery probes the authorized team on ${route}, even after readiness and authority drift`, async t => {
    const app = await account(t, credentials);
    assert.equal((await app.owner.checkReadiness()).status, 'unavailable');
    assert.equal(app.state.reads, 0);
    assert.equal(app.lists.length, 0);
    await app.approve();
    const catalog = await app.owner.configuration!.listConfiguration();
    assert.deepEqual(catalog.fields.map(field => field.currentValue), ['tern-2']);
    assert.equal((await app.owner.checkReadiness()).reason?.code, 'cursor_control_discovery_required');
    app.state.authority = 'different-account';
    assert.equal((await app.owner.checkReadiness()).status, 'unavailable');
    await assert.rejects(async () => app.owner.checkReadiness({ signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(app.state.reads, credentials === 'harness-login' ? 2 : 0);
    assert.deepEqual(app.lists, [credentials === 'harness-login' ? { teamId } : { teamId, apiKey: fakeKey }]);
    assert.equal(app.calls.create.length, 0);
  });

  const variable = 'CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON';
  test(`an independent Local catalog refuses discovery on ${route}`, async t => {
    environment(t, variable, '[{"id":"private-model"}]');
    const app = await account(t, credentials);
    const result = await app.discover();
    assert.equal(result.kind, 'unavailable');
    assert.equal(result.reason.code, 'denied');
    assert.equal(result.reason.field, 'model');
    assert.equal(app.lists.length, 0);
    assert.equal(app.calls.create.length, 0);
  });

  test(`a Local catalog introduced in the last consent callback stops ${route} before dispatch`, async t => {
    const app = await account(t, credentials);
    const { open, launch } = await app.approve();
    const session = await open();
    const execution = session.startTurn({ ...turn, interactionMode: launch.interactionMode, onProviderExecutionStarted() {
      app.state.beforeApproval = () => environment(t, variable, '[{"id":"private-model"}]');
    } });
    await collect(execution.outputs);
    assert.equal(app.lists.length, 3);
    assert.equal(app.calls.send.length, 0);
    const receipt = parseCursorControlReceipt(launch.receipt());
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.refusal?.code, 'denied');
    assert.equal(receipt.refusal?.field, 'model');
    assert.equal(receipt.observations.some(row => row.kind === 'sent' && row.field === 'mode'), false);
    assert.doesNotMatch(JSON.stringify(receipt), /private-model/u);
    await session.close({ reason: 'other' });
  });
}

test('the explicit key route never attempts login status or a store read', async t => {
  const app = await account(t, { apiKey: fakeKey });
  rmSync(app.store);
  app.state.identity = { status: 'logged-out' };
  const { open, launch } = await app.approve();
  const session = await open();
  assert.equal(app.state.reads, 0);
  assert.deepEqual(app.lists, [{ teamId, apiKey: fakeKey }, { teamId, apiKey: fakeKey }]);
  assert.equal(app.calls.create[0]?.apiKey, fakeKey);
  assert.equal(launch.proposal.runtime.route, 'api_key');
  assert.equal(JSON.stringify(launch.receipt()).includes(fakeKey), false);
  await session.close({ reason: 'idle' });
});

for (const fault of ['absent', 'symlink', 'replaced during status', 'rotated during list', 'account revision'] as const) {
  test(`discovery refuses an unstable account (${fault})`, async t => {
    const app = await account(t);
    if (fault === 'absent') rmSync(app.store);
    if (fault === 'symlink') {
      renameSync(app.store, app.store + '.target');
      symlinkSync(app.store + '.target', app.store);
    }
    if (fault === 'replaced during status') app.state.beforeStatus = app.rotate;
    if (fault === 'rotated during list') app.state.beforeList = () => { app.state.identity = { ...loggedIn, email: 'next@example.invalid' }; };
    if (fault === 'account revision') app.state.beforeList = () => { app.state.authority = 'new-account'; };
    assert.equal((await app.discover()).kind, 'unavailable');
    assert.equal(app.lists.length, fault === 'rotated during list' || fault === 'account revision' ? 1 : 0);
    assert.equal(app.calls.create.length, 0);
  });
}

test('canceling a pending status read refuses discovery and its late answer cannot list models', async t => {
  const app = await account(t);
  const begin = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  app.state.beforeStatus = () => { begin.resolve(); return late.promise; };
  const caller = new AbortController();
  const result = app.discover(caller.signal);
  await begin.promise;
  caller.abort();
  try {
    const refusal = await result;
    assert.equal(refusal.kind, 'unavailable');
    assert.equal(refusal.reason.code, 'canceled');
  } finally { late.resolve(); }
  assert.equal(app.lists.length, 0);
});

test('an active account operation prevents opening under a previously approved login', async t => {
  const app = await account(t);
  const { open, launch } = await app.approve();
  const begin = Promise.withResolvers<void>();
  const late = Promise.withResolvers<void>();
  app.state.beforeStatus = () => { begin.resolve(); return late.promise; };
  const auth = app.authentication;
  assert.equal(auth.kind, 'supported');
  const running = collect(auth.start({ attemptId: 'fixture:concurrent-login', flow: 'browser' }));
  await begin.promise;
  try {
    await assert.rejects(async () => open());
    assert.equal(app.calls.create.length, 0);
    assert.equal(launch.receipt().send, 'refused');
  } finally {
    late.resolve();
    await running;
  }
});

for (const drift of ['file', 'path', 'email', 'expiry', 'host', 'status method', 'SDK version', 'consent during read'] as const) {
  test(`the original launch cannot open after changed ${drift}`, async t => {
    const app = await account(t);
    const { open, launch } = await app.approve();
    if (drift === 'file') app.rotate();
    if (drift === 'path') app.state.path += '.changed';
    if (drift === 'email') app.state.identity = { ...loggedIn, email: 'other@example.invalid' };
    if (drift === 'expiry') app.state.identity = { ...loggedIn, apiKeyExpiresAtMs: loggedIn.apiKeyExpiresAtMs + 1 };
    if (drift === 'host') app.state.authority = null;
    if (drift === 'status method') app.sdk.Cursor.auth.status = async () => loggedIn;
    if (drift === 'SDK version') app.sdk.version = '999.0.0';
    if (drift === 'consent during read') app.state.beforeStatus = () => { app.state.approval = null; };
    await assert.rejects(async () => open());
    assert.equal(app.calls.create.length, 0);
    assert.equal(parseCursorControlReceipt(launch.receipt()).send, 'refused');
  });
}

for (const drift of ['status', 'consent', 'file', 'service account', 'sandbox policy'] as const) {
  test(`changed ${drift} stops the first send and records no sent mode`, async t => {
    const app = await account(t);
    const { open, launch } = await app.approve();
    const session = await open();
    if (drift === 'status') app.state.beforeList = () => { app.state.identity = { status: 'logged-out' }; };
    const output = session.startTurn({ ...turn, interactionMode: launch.interactionMode, onProviderExecutionStarted() {
      app.state.beforeApproval = () => {
        if (drift === 'file') app.rotate();
        if (drift === 'consent') app.state.approval = null;
        if (drift === 'service account') environment(t, 'CURSOR_SERVICE_ACCOUNT_KEY', fakeKey);
        if (drift === 'sandbox policy') environment(t, 'CURSOR_SANDBOX_POLICY_DIR', app.store);
      };
    } });
    await collect(output.outputs);
    assert.equal(app.calls.send.length, 0);
    const receipt = parseCursorControlReceipt(launch.receipt());
    assert.equal(receipt.send, 'refused');
    assert.equal(receipt.observations.some(row => row.kind === 'sent' && row.field === 'mode'), false);
    await session.close({ reason: 'other' });
    assert.deepEqual(app.calls.close, [fixture.agentId]);
  });
}
