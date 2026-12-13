// ------------------------------------------------------------------------------------------------
//                credentialPorts.test.ts - Differential credential coverage for non-turn ports
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgentOperationId, parseAgentOperationInvocationId, parseAgentSessionId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { RunResult, SDKMessage } from '@cursor/sdk';
import type { CursorAgent } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { routes, withCredentialRoute } from './support/credentialRoutes.js';
import { fixture, twin, mask } from './support/credentialPorts.js';

for (const route of routes) test(`readiness, catalog, binding and turn error guard ${route}`, async () => {
  async function read(value: string) {
    const native = createScriptedCursorSdk({ ...fixture, rows: [], version: `1.4.2-${value}`,
      result: { id: 'run-fixture', status: 'error', error: { message: `native route failed with ${value}` } } });
    const seen: string[] = [];
    const diagnostic: string[] = [];
    const sdk = { ...native, Cursor: { ...native.Cursor, models: { async list() { return [
      { id: 'auto', displayName: 'Auto', parameters: [{ id: 'effort', values: [{ value: 'low', displayName: `Low ${value}` }] }] },
      { id: 'composer / custom', displayName: `Composer ${value}`, description: `A note ${value}.`,
        parameters: [{ id: 'effort', displayName: `Effort ${value}`, values: [{ value: 'high', displayName: `High ${value}` }] },
          { id: 'precision', displayName: `Precision ${value}`, values: [{ value: 'fast', displayName: `Fast ${value}` }] }] },
    ]; } } } };
    return withCredentialRoute(route, sdk, async ({ registry, instance }) => {
      const ready = await registry.checkReadiness(definition.instanceId);
      const catalog = await instance.configuration!.listConfiguration();
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      const failure = output.find((event) => event.type === 'runtime.error')?.payload.error.message;
      return { ready, catalog, binding: session.binding, failure, seen, diagnostic, writes: native.calls.send };
    }, {
      displayPolicy(value) { seen.push(value); return value; },
      onDiagnostic(event) { diagnostic.push(event.reasonCode); },
    });
  }

  const secret = await read(fakeKey);
  const ordinary = await read(twin);
  assert(!JSON.stringify(secret).includes(fakeKey));
  assert.equal(secret.ready.version, '1.4.2-[REDACTED]');
  const authSource = route === 'environment' ? 'environment' : route === 'browser-login' ? 'stored_login' : 'api_key_option';
  assert.equal((secret.ready.diagnostics.data as { authSource?: string }).authSource, authSource);
  assert(!secret.diagnostic.includes('cursor_sdk_version_private'));
  assert.equal(ordinary.ready.status, secret.ready.status);
  assert.deepEqual(secret.catalog, JSON.parse(mask(JSON.stringify(ordinary.catalog))!));
  const effort = secret.catalog.fields.find(({ key }) => key === 'model-param.effort');
  assert.deepEqual(effort?.fieldKind === 'single_select' && effort.options.map(({ optionId }) => optionId),
    ['cursor-default', 'high', 'low']);
  assert.deepEqual(secret.seen, ordinary.seen.map(mask));
  assert.deepEqual(secret.binding, ordinary.binding);
  assert.equal(secret.failure, mask(ordinary.failure));
  assert.deepEqual(secret.writes, ordinary.writes);

  for (const value of [fakeKey, twin]) {
    const agentId = `agent-${value}`;
    const runId = `run-${value}`;
    const sdk = createScriptedCursorSdk({ ...fixture, agentId, result: { ...fixture.result, id: runId },
      rows: fixture.rows.map((row) => row.source === 'message' && row.payload !== null && typeof row.payload === 'object'
        ? { ...row, payload: { ...row.payload, agent_id: agentId, run_id: runId } } : row),
    });
    const binding = await withCredentialRoute(route, sdk, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      assert.equal(session.binding.conversationId, agentId);
      const first = events(await collect(session.startTurn(turn).outputs));
      const initialEnd = first.at(-1);
      assert(initialEnd?.type === 'turn.completed' && initialEnd.payload.outcome === 'completed');
      assert.equal(session.configuration.kind, 'selectable');
      const changed = await session.configuration.applyConfigurationSelection({ selection: {
        key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
        value: { fieldKind: 'single_select', optionId: 'enabled' },
      } });
      assert.equal(changed.status, 'completed');
      await session.close({ reason: 'idle' });
      assert(!JSON.stringify(first.map(({ payload }) => payload)).includes(fakeKey));
      return session.binding;
    });
    await withCredentialRoute(route, sdk, async ({ instance }) => {
      assert.equal(instance.adapter.resumption.kind, 'supported');
      const resumed = await instance.adapter.resumption.resumeSession({ ...sessionInput,
        sessionId: parseAgentSessionId('session:resumed-probe'), binding,
      });
      assert.deepEqual(resumed.binding, binding);
      assert.deepEqual(sdk.calls.resume.map((call) => call.agentId), [agentId, agentId]);
      const second = events(await collect(resumed.startTurn(turn).outputs));
      const end = second.at(-1);
      assert(end?.type === 'turn.completed' && end.payload.outcome === 'completed');
      assert(!JSON.stringify(second.map(({ payload }) => payload)).includes(fakeKey));
    });
    assert.equal(sdk.calls.close.length, 3);
  }
});

test('browser login settles partial URL matches and omits only a whole protected URL', async (t) => {
  const previous = process.env.CURSOR_API_KEY;
  delete process.env.CURSOR_API_KEY;
  t.after(() => { if (previous !== undefined) process.env.CURSOR_API_KEY = previous; });
  const wholeUrl = 'https://cursor.com/login?challenge=opaque-protected-url';
  const run = async (url: string) => {
    const sdk = createScriptedCursorSdk(fixture);
    let signedIn = false;
    const { registry, instance } = await open({
      credentials: 'harness-login', extraSecretValues: [fakeKey, wholeUrl],
      sdk: async () => ({ ...sdk, Cursor: { ...sdk.Cursor, auth: {
        async status() { return signedIn ? { status: 'logged-in', backendUrl: process.env.CURSOR_BACKEND_URL ?? 'https://api2.cursor.sh' }
          : { status: 'logged-out' }; },
        async login(input) {
          input?.onLoginUrl?.(url);
          input?.signal?.throwIfAborted();
          signedIn = true;
          return { apiKey: 'test-only-minted-credential', apiKeyExpiresAtMs: Date.now() + 60_000 };
        },
        async logout() {},
      } } }),
    });
    try {
      const auth = instance.adapter.authentication;
      if (auth.kind !== 'supported') throw new Error('Missing browser login.');
      return await collect(auth.start({ attemptId: 'attempt:private-url', flow: 'browser' }));
    } finally { await registry.dispose(); }
  };
  const progress = (entries: readonly AgentProviderOutput[]) => entries.flatMap((entry) => entry.kind === 'authentication' ? [entry.progress] : []);
  let cases = 0;
  const base = 'https://cursor.com/login?challenge=';
  for (const [url, visible] of [
    [base + fakeKey, base + '[REDACTED]'], [base + fakeKey.slice(0, -2), base + '[REDACTED]'],
    [base + fakeKey.slice(0, -2) + 'ZZ', base + fakeKey.slice(0, -2) + 'ZZ'],
    [base + twin, base + twin], [wholeUrl, undefined],
  ] as const) {
    const replay = await run(url);
    const auth = progress(replay);
    assert.deepEqual(auth.map(({ status }) => status), ['awaiting_user', 'completed']);
    assert.equal(auth[0]?.verificationUrl, visible);
    assert.deepEqual(auth[0]?.interaction, visible === undefined ? undefined : { kind: 'browser', url: visible });
    if (visible !== url) assert(!JSON.stringify(replay).includes(url));
    const warnings = replay.flatMap((entry) => entry.kind === 'evidence' ? [entry.evidence.data] : []);
    assert.deepEqual(warnings, visible === undefined ? [{ code: 'cursor_login_url_private',
      message: 'Cursor supplied a login URL that cannot be displayed.' }] : []);
    cases++;
  }
  assert.equal(cases, 5);
});

test('readiness omits an entirely protected SDK version with a content-free diagnostic', async () => {
  const sdk = createScriptedCursorSdk({ ...fixture, rows: [], version: fakeKey });
  const { registry } = await open({ sdk: async () => sdk, extraSecretValues: [fakeKey] });
  try {
    const ready = await registry.checkReadiness(definition.instanceId);
    assert.equal(ready.status, 'ready');
    assert.equal(ready.version, undefined);
    assert.equal((ready.diagnostics.data as { versionIssue?: string }).versionIssue, 'cursor_sdk_version_private');
  } finally { await registry.dispose(); }
});

test('version normalization retains an ordinary prefix that diverges in the native field', async () => {
  const version = '1.4.2-testvalue-000';
  const sdk = createScriptedCursorSdk({ ...fixture, rows: [], version: 'Cursor\n' + version + ' ready' });
  const { registry } = await open({ sdk: async () => sdk, extraSecretValues: [version + '-secret'] });
  try {
    assert.equal((await registry.checkReadiness(definition.instanceId)).version, version);
  } finally { await registry.dispose(); }
});

test('native errors publish their nested cause text through the display guard', async () => {
  let cases = 0;
  for (const route of routes) for (const ordered of [false, true]) {
    async function run(value: string) {
      const native = createScriptedCursorSdk(fixture, { ordered });
      const cause = new Error(`transport ${value}`, { cause: { response: { text: `detail ${value}` } } });
      const error = new Error('native send failed', { cause });
      const sdk = { ...native, Agent: { ...native.Agent, async create(options: Parameters<typeof native.Agent.create>[0]) {
        return { ...await native.Agent.create(options), async send() { throw error; } };
      } } };
      return withCredentialRoute(route, sdk, async ({ instance }) => {
        const session = await instance.adapter.createSession(sessionInput);
        const output = events(await collect(session.startTurn(turn).outputs));
        const end = output.at(-1);
        assert(end?.type === 'turn.completed' && end.payload.outcome === 'failed');
        return output.find((entry) => entry.type === 'runtime.error')?.payload.error.message;
      });
    }
    const ordinary = await run(twin);
    assert.equal(ordinary, `native send failed\ntransport ${twin}\ndetail ${twin}`);
    assert.equal(await run(fakeKey), mask(ordinary));
    cases++;
  }
  assert.equal(cases, routes.length * 2);
});

for (const route of routes) test(`steering and compaction retain guarded native text through ${route}`, async () => {
  async function run(value: string) {
    const source = createScriptedCursorSdk({ ...fixture, rows: [] });
    const writes: string[] = [];
    const displayed: string[] = [];
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    function agent(native: CursorAgent): CursorAgent {
      return { ...native,
        async send() {
          return {
            async *stream() { started.resolve(); await finish.promise; },
            async wait() { await finish.promise; return { id: 'run', status: 'finished' }; },
            async cancel() { finish.resolve(); },
            async steer(text) { writes.push(text); throw new Error(`steer failed for ${value}`); },
          };
        },
        async summarize() {
          return {
            async *stream(): AsyncGenerator<SDKMessage> {},
            async wait(): Promise<RunResult> { return { id: 'summary', status: 'error', error: { message: `summary failed for ${value}` } }; },
            async cancel() {},
          };
        },
      };
    }
    const sdk = { ...source, Agent: { ...source.Agent,
      async create(input: Parameters<typeof source.Agent.create>[0]) { return agent(await source.Agent.create(input)); },
    } };
    return withCredentialRoute(route, sdk, async ({ instance }) => {
      try {
      const session = await instance.adapter.createSession(sessionInput);
      const pending = collect(session.startTurn(turn).outputs);
      await started.promise;
      if (session.steering.kind !== 'supported' || session.operations.kind !== 'supported') throw new Error('Missing native controls.');
      const steer = await session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: ' Preserve steering bytes.\n' }] });
      finish.resolve();
      await pending;
      const summarySession = await instance.adapter.createSession({ ...sessionInput, sessionId: parseAgentSessionId('session:summary') });
      if (summarySession.operations.kind !== 'supported') throw new Error('Missing compaction.');
      const output: AgentProviderOutput[] = [];
      const operation = await summarySession.operations.invokeOperation({
        invocation: { invocationId: parseAgentOperationInvocationId('summary'), operationId: parseAgentOperationId('cursor-summarize'),
          expectedRevision: 1, values: [] }, observationTurnId: turn.turnId,
        onOutput(entry) { output.push(entry); },
      });
      const error = events(output).find((event) => event.type === 'runtime.error')?.payload.error.message;
      return { steer, operation, error, writes, displayed };
      } finally { finish.resolve(); }
    }, { displayPolicy(text) { displayed.push(text); return text; } });
  }

  const privateReplay = await run(fakeKey);
  const ordinary = await run(twin);
  assert(!JSON.stringify(privateReplay).includes(fakeKey));
  assert.equal(privateReplay.steer.status, 'delivery_uncertain');
  assert.equal(privateReplay.operation.status, 'failed');
  assert.equal(privateReplay.error, 'summary failed for [REDACTED]');
  assert.deepEqual(privateReplay, JSON.parse(mask(JSON.stringify(ordinary))!));
  assert.deepEqual(privateReplay.writes, [' Preserve steering bytes.\n']);
});

for (const route of routes) test(`inspection guards the native child through ${route}`, async () => {
  async function run(value: string) {
    const args = { description: `Worker ${value}`, prompt: `Inspect ${value}`, agentId: `child-${value}` };
    const native = createScriptedCursorSdk({ ...fixture, rows: [
      { source: 'delta', payload: { type: 'tool-call-completed', callId: `call-${value}`, modelCallId: 'model', toolCall: {
        type: 'task', args, result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified', resultSuffix: `Done ${value}` } },
      } } },
    ] });
    return withCredentialRoute(route, native, async ({ instance }) => {
      const session = await instance.adapter.createSession(sessionInput);
      const output = events(await collect(session.startTurn(turn).outputs));
      const call = output.find((event) => event.type === 'collaboration.updated');
      if (session.collaboration.kind !== 'supported' || !call) throw new Error('Missing native task.');
      return session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId: call.payload.node.collaborationId } });
    });
  }
  const privateReplay = await run(fakeKey);
  const ordinary = await run(twin);
  const details = ({ title, objective, progress, status }: typeof privateReplay) => ({ title, objective, progress, status });
  assert(!JSON.stringify(privateReplay).includes(fakeKey));
  assert.deepEqual(details(privateReplay), JSON.parse(mask(JSON.stringify(details(ordinary)))!));
  assert.equal(privateReplay.progress, 'Done [REDACTED]');
});
