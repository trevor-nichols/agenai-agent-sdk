// ------------------------------------------------------------------------------------------------
//                driver.test.ts - Authority across materialization, discovery and final send
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, renameSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import { parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import {
  agentCleanupOwed, createAgentProviderSessionCleanupError, isAgentProviderSessionCleanupErrorFor, type AgentProviderCreateSessionInput,
} from '@agen-ai/agent-runtime';
import { createFakeAgentProvider } from '@agen-ai/agent-runtime/testing';
import type { ControlApproval } from '../../src/index.js';
import { buildControlConfiguration, createControlledProvider } from '../../src/node/index.js';

const sessionId = parseAgentSessionId('task-session');

async function fixture(t: TestContext) {
  const fake = createFakeAgentProvider();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kit-control-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workingDirectory = join(root, 'workspace');
  mkdirSync(workingDirectory);
  const { instanceId, providerKey } = fake.definition;
  let approved: ControlApproval<'example'> | null = null;
  let writes = 0;
  const hooks: {
    read?: () => void; discover?: () => Promise<void>; opening?: (input: AgentProviderCreateSessionInput) => Promise<void>;
    write?: () => void; verify?: () => void; disposal?: Promise<void>;
  } = {};
  const api = createControlledProvider<'example', { enabled: boolean }, { enabled: boolean }, 'enabled'>({
    version: 1, readAuthority() { hooks.read?.(); return 'current'; }, readApproval: () => approved,
  }, {
    providerKey,
    schema: {
      provider: 'example',
      fields: { enabled: { scope: 'turn', earliest: 'during_run', destinations: ['test'], sources: ['read'],
        accepts: (v) => typeof v === 'boolean' } },
    },
    async materialize(definition, current) {
      const raw = await fake.driver.materialize(definition);
      const catalog = await raw.configuration!.listConfiguration();
      return {
        instance: {
          ...raw,
          async dispose() {
            if (hooks.disposal) await hooks.disposal;
            return raw.dispose();
          },
          adapter: {
            ...raw.adapter,
            async createSession(input) {
              if (hooks.opening) {
                const execution = current();
                await hooks.opening(input);
                execution.observer.bind({ sessionId: 'reserved-native-session' });
                execution.check();
              }
              const session = await raw.adapter.createSession(input);
              return { ...session, startTurn(turn) {
                hooks.write?.();
                current().reserveSend([{ field: 'enabled', destination: 'test', value: false }]);
                writes += 1;
                return session.startTurn(turn);
              } };
            },
          },
        },
        check: () => hooks.verify?.(),
        async discover({ check }) {
          await hooks.discover?.();
          check();
          return { menu: { enabled: true }, runtime: { version: '1', route: 'fixture' } };
        },
        prepare({ selection }) {
          return { catalog, sessionConfiguration: buildControlConfiguration(catalog, {}), fields: selection, interactionMode: 'default' };
        },
      };
    },
  });
  const instance = await api.driver.materialize(fake.definition);
  t.after(() => instance.dispose());
  const discover = (signal?: AbortSignal) => api.discover({ instanceId, workingDirectory, signal });
  async function choose() {
    const discovery = await discover();
    assert.equal(discovery.kind, 'available');
    return { discovery, sessionId, selection: { enabled: false }, expiresAtMs: Date.now() + 60_000 };
  }
  async function prepare() {
    const result = api.prepare(await choose());
    assert.equal(result.kind, 'ready');
    approved = result.launch.approval;
    const input = { sessionId, workingDirectory, configuration: result.launch.sessionConfiguration, onBindingCreated() {} };
    return { create: () => instance.adapter.createSession(input), input, launch: result.launch };
  }
  async function open() {
    const { create, launch } = await prepare();
    return { session: await create(), launch };
  }
  return { api, fake, instance, discover, choose, prepare, open, workingDirectory, hooks, writes: () => writes };
}

test('an impossible demand fails in prepare, leaving the discovery available for an amended choice', async (t) => {
  const { choose, api } = await fixture(t);
  const input = await choose();
  const first = api.prepare({ ...input, requireBeforeInput: ['enabled'] });
  assert.equal(first.kind, 'rejected');
  assert.equal(first.reason.code, 'unsupported');
  assert.equal(first.reason.field, 'enabled');
  assert.deepEqual(first.receipt.ids, {});
  const result = api.prepare(input);
  assert.equal(result.kind, 'ready');
  input.selection.enabled = true;
  assert.equal(result.launch.proposal.selection.enabled, false);
  assert.equal(api.prepare(input).kind, 'rejected');
});

test('a stale generation cannot reuse a same-ID registration or a copy of its discovery', async (t) => {
  const { choose, api, instance, fake } = await fixture(t);
  const input = await choose();
  assert.equal(api.prepare({ ...input, discovery: { ...input.discovery } }).kind, 'rejected');
  await instance.dispose();
  const next = await api.driver.materialize(fake.definition);
  t.after(() => next.dispose());
  assert.equal(api.prepare(input).kind, 'rejected');
  assert.equal(api.prepare(await choose()).kind, 'ready');
});

test('canceled discovery cannot publish a menu when an abandoned read eventually completes', async (t) => {
  const { discover, hooks } = await fixture(t);
  const controller = new AbortController();
  const gate = Promise.withResolvers<void>();
  hooks.discover = () => gate.promise;
  const pending = discover(controller.signal);
  controller.abort();
  const result = await pending;
  assert.equal(result.kind, 'unavailable');
  assert.equal(result.reason.code, 'canceled');
  gate.resolve();
  assert.equal((await discover()).kind, 'unavailable');
});

test('a reentrant authority read invalidates even a swallowed nested discovery', async (t) => {
  const { discover, hooks } = await fixture(t);
  hooks.read = () => { void discover(); };
  assert.equal((await discover()).kind, 'unavailable');
});

test('retirement revokes input immediately but preserves ownership while a native opening unwinds', async t => {
  const { instance, hooks, prepare, writes } = await fixture(t);
  const { create, launch } = await prepare();
  hooks.opening = async () => {
    assert.deepEqual(await instance.dispose(), { kind: 'cleanup_owed', owed: ['session opening'] });
  };
  await assert.rejects(async () => create(), /canceled/u);
  assert.equal(launch.receipt().ids.sessionId, 'reserved-native-session');
  assert.equal(launch.receipt().refusal?.code, 'canceled');
  assert.equal(launch.receipt().cleanup, 'owed');
  assert.equal(writes(), 0);
  assert.equal(await instance.dispose(), undefined);
  assert.equal(launch.receipt().cleanup, 'confirmed');
});

for (const early of [false, true]) {
  test(`disposal retains a failed opening's cleanup owner (disposal started during opening: ${early})`, async t => {
    const { instance, hooks, prepare, api, fake, writes } = await fixture(t);
    const { create, input, launch } = await prepare();
    const owed = agentCleanupOwed(['session opening']);
    const releaseRaw = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let attempts = 0;
    let disposing: ReturnType<typeof instance.dispose> | undefined;
    hooks.opening = async openingInput => {
      if (early) {
        hooks.disposal = releaseRaw.promise;
        disposing = instance.dispose();
      }
      throw createAgentProviderSessionCleanupError({
        providerKey: fake.definition.providerKey, openingInput, errors: [new Error('Opening failed')],
        async retryCleanup() {
          if (++attempts === 1) throw new Error('Still owed');
          started.resolve();
          await finish.promise;
        },
      });
    };
    const failure: unknown = await Promise.resolve(create()).catch((error: unknown) => error);
    releaseRaw.resolve();
    assert.ok(isAgentProviderSessionCleanupErrorFor(failure, input));
    if (early) assert.deepEqual(await disposing, owed);
    assert.deepEqual(await instance.dispose(), owed);
    assert.equal(launch.receipt().cleanup, 'owed');
    assert.equal(attempts, 1);
    const retry = failure.retryCleanup();
    await started.promise;
    const disposal = instance.dispose();
    try {
      await assert.rejects(async () => api.driver.materialize(fake.definition));
      assert.equal(launch.receipt().cleanup, 'owed');
    } finally {
      finish.resolve();
    }
    await retry;
    assert.equal(await disposal, undefined);
    assert.equal(launch.receipt().cleanup, 'confirmed');
    assert.equal(fake.snapshot().instanceDisposeCount, 1);
    assert.equal(attempts, 2);
    assert.equal(writes(), 0);
    const next = await api.driver.materialize(fake.definition);
    await next.dispose();
  });
}

test('a close inside the final authority callback still reaches the native cleanup owner', async (t) => {
  const { open, fake, hooks, writes } = await fixture(t);
  const { session, launch } = await open();
  let closed: ReturnType<typeof session.close>;
  hooks.write = () => {
    hooks.read = () => { closed = session.close({ reason: 'shutdown' }); };
  };
  assert.throws(() => session.startTurn({ turnId: parseAgentTurnId('primary'), interactionMode: 'default',
    parts: [{ type: 'text', text: 'one input' }] }));
  await closed;
  assert.equal(fake.snapshot().closeCounts[sessionId], 1);
  assert.equal(launch.receipt().refusal?.code, 'canceled');
  assert.equal(writes(), 0);
});

for (const mutation of ['abort', 'directory', 'source revocation', 'async source check'] as const) {
  test(`final validation cannot hide ${mutation} before input`, async (t) => {
    const { open, workingDirectory, hooks, writes } = await fixture(t);
    const { session, launch } = await open();
    const controller = new AbortController();
    hooks.write = () => {
      if (mutation === 'source revocation') { hooks.verify = launch.revoke; return; }
      if (mutation === 'async source check') {
        hooks.verify = async () => { throw new Error('Private stale source details'); };
        return;
      }
      hooks.read = () => {
        if (mutation === 'abort') controller.abort();
        else {
          renameSync(workingDirectory, workingDirectory + '-old');
          mkdirSync(workingDirectory);
        }
      };
    };
    assert.throws(() => session.startTurn({ turnId: parseAgentTurnId('primary'), interactionMode: 'default',
      parts: [{ type: 'text', text: 'one input' }], signal: controller.signal }));
    assert.equal(launch.receipt().send, 'refused');
    assert.equal(launch.receipt().observations.some(event => event.kind === 'sent'), false);
    assert.equal(writes(), 0);
    await session.close({ reason: 'shutdown' });
  });
}

for (const boundary of ['already expired', 'consent', 'before reservation', 'final verification']) {
  test(`controlled turn deadlines stop input at the exact cutoff — ${boundary}`, async t => {
    let wall = Date.now();
    t.mock.method(Date, 'now', () => wall);
    const { open, hooks, writes } = await fixture(t);
    const { session, launch } = await open();
    const deadline = wall + 10_000;
    const input = { turnId: parseAgentTurnId('primary'), interactionMode: 'default' as const,
      parts: [{ type: 'text' as const, text: 'one input' }], deadlineAt: new Date(deadline).toISOString() };
    const expire = () => {
      wall = deadline;
      // A host callback cannot extend the deadline captured at entry.
      input.deadlineAt = new Date(wall + 60_000).toISOString();
    };
    let entered = false;
    if (boundary === 'already expired') wall = deadline;
    if (boundary === 'consent') hooks.read = expire;
    hooks.write = () => {
      entered = true;
      if (boundary === 'before reservation') expire();
      if (boundary === 'final verification') hooks.verify = expire;
    };
    assert.throws(() => session.startTurn(input));
    assert.equal(entered, boundary === 'before reservation' || boundary === 'final verification');
    assert.equal(writes(), 0);
    assert.equal(launch.receipt().send, 'refused');
    assert.equal(launch.receipt().refusal?.code, 'expired');
    assert.equal(launch.receipt().observations.some(event => event.kind === 'sent'), false);
    await session.close({ reason: 'shutdown' });
  });
}
