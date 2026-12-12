// ------------------------------------------------------------------------------------------------
//                authStore.test.ts - Every instance on one OpenCode auth store shares one login and sign-out owner (D46, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { parseAgentInstanceId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderOutput, type ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';

import { OPENCODE_PROVIDER_KEY } from '../src/index.js';
import { openCodeRecordingPath } from '../src/testing/index.js';
import { createAttachedOpenCodeInstance, createOpenCodeAttachHarness } from './support/attachHarness.js';
import { createOpenCodeHarness, type OpenCodeHarness, until } from './support/harness.js';
import { openCodeTestDriver } from './support/openCodeDriver.js';

const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
const options = { limits: { loginPollIntervalMs: 20, serverStartTimeoutMs: 10_000 } };

/** Two OpenAI accounts and an Anthropic one; OpenCode's default model is OpenAI's. */
function integrations() {
  const connections: Record<string, unknown[]> = {
    openai: [{ type: 'credential', id: 'cred_openai_key', label: 'OpenAI', method: 'key' },
      { type: 'credential', id: 'cred_openai_oauth', label: 'OpenAI 2', method: 'oauth' }],
    anthropic: [{ type: 'credential', id: 'cred_anthropic', label: 'Anthropic', method: 'key' }],
  };
  return { ...catalogs.integrations, data: catalogs.integrations.data.map((entry: { id: string }) => ({ ...entry, connections: connections[entry.id] ?? [] })) };
}
const providers = { data: [...catalogs.providers.data, { id: 'anthropic', integrationID: 'anthropic', name: 'Anthropic' }] };
const CANCEL_FAILURES = 2;

function port(instance: ValidatedMaterializedAgentProviderInstance) {
  const authentication = instance.adapter.authentication;
  assert.ok(authentication.kind === 'supported' && authentication.signOut);
  return { ...authentication, signOut: authentication.signOut };
}
const login = (instance: ValidatedMaterializedAgentProviderInstance, attemptId: string, methodId = 'openai:chatgpt-browser') =>
  port(instance).start({ attemptId, flow: 'browser', methodId })[Symbol.asyncIterator]();
const outcome = (output: IteratorResult<AgentProviderOutput>) =>
  output.value?.kind === 'authentication' ? [output.value.progress.status, output.value.progress.error?.code].filter(Boolean) : [];
const calls = (requests: readonly Readonly<Record<string, any>>[], method: string, prefix: string) =>
  requests.filter((entry) => entry.kind === 'request' && entry.method === method && entry.path.startsWith(prefix)).map((entry) => entry.path).sort();

/** A second instance on the harness's OpenCode binary and home, so on the same auth store. */
async function sameHome(harness: OpenCodeHarness) {
  const instanceId = parseAgentInstanceId('opencode-same-home');
  const registry = await createAgentProviderRegistry({ drivers: [openCodeTestDriver(options)], definitions: [{
    providerKey: OPENCODE_PROVIDER_KEY, instanceId,
    driverConfiguration: { binaryPath: join(harness.root, 'bin', 'opencode'), env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: harness.home } },
  }] });
  return { instance: registry.requireInstance(instanceId), dispose: () => registry.dispose() };
}

test('two instances attached to one OpenCode: a login on one refuses the other\'s login and sign-out until OpenCode confirms its cancel', async () => {
  const scenario = { events: ['native-turn' as const], integrations: integrations(), providers };
  const late: unknown[] = [];
  const harness = await createOpenCodeAttachHarness(scenario, { options: { ...options,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push(entry.operation); } } });
  const elsewhere = await createOpenCodeAttachHarness(scenario, { options });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  const first = login(harness.instance, 'login:first');
  try {
    assert.deepEqual(outcome(await first.next()), ['awaiting_user']);
    assert.deepEqual(outcome(await login(second.instance, 'login:second').next()), ['failed', 'opencode_login_in_progress']);
    assert.deepEqual(calls(harness.requests(), 'POST', '/api/integration/openai/connect/oauth'), ['/api/integration/openai/connect/oauth']);
    const aborted = new AbortController();
    const blocked = port(second.instance).signOut({ signal: aborted.signal });
    aborted.abort();
    const refused = await blocked;
    assert.deepEqual([refused.status, refused.error?.code], ['failed', 'opencode_login_in_progress']);
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'), [], 'no account is removed while a login may save one');

    const independent = login(elsewhere.instance, 'login:elsewhere');
    assert.deepEqual(outcome(await independent.next()), ['awaiting_user'], 'another server is another auth store');

    assert.deepEqual(await port(harness.instance).cancel({ attemptId: 'login:first' }), { status: 'canceled' }, 'OpenCode confirmed the cancel');
    assert.deepEqual(outcome(await first.next()), ['canceled']);
    assert.equal((await first.next()).done, true);
    const next = login(second.instance, 'login:next');
    assert.deepEqual(outcome(await next.next()), ['awaiting_user']);
    await port(second.instance).cancel({ attemptId: 'login:next' });
    await port(elsewhere.instance).cancel({ attemptId: 'login:elsewhere' });
    await Promise.all([next.return?.(), independent.return?.()]);
  } finally {
    await first.return?.();
    await second.dispose();
    await elsewhere.dispose();
    await harness.dispose();
  }
  assert.deepEqual(late, [], 'the reader received the attempt\'s outcome, and nothing else reports it');
});

test('an attempt OpenCode may still hold outlives the instance that started it: another instance on that server waits for its release', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers,
    oauth: { 'openai:chatgpt-token-sharing': { dropStart: true } } }, { options });
  const first = await createAttachedOpenCodeInstance({ url: harness.server().url,
    options: { limits: { ...options.limits, disposeTimeoutMs: 500 } } });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  try {
    await assert.rejects(login(first.instance, 'login:lost', 'openai:chatgpt-token-sharing').next(), { reasonCode: 'opencode_login_start_unconfirmed' });
    await assert.rejects(Promise.resolve(first.instance.dispose()), {
      message: 'opencode_instance_dispose_deadline_exceeded', owed: ['integration.connect.oauth'],
    });
    assert.deepEqual(outcome(await login(second.instance, 'login:blocked').next()), ['failed', 'opencode_login_in_progress']);
    await harness.server().stop();
    await harness.restartServer();
    const after = login(second.instance, 'login:after-restart');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user'], 'the new OpenCode process holds no attempt');
    await port(second.instance).cancel({ attemptId: 'login:after-restart' });
    await after.return?.();
    await first.dispose();
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

test('disposing an instance whose login waits for the user keeps the store until OpenCode confirms the cancel', async () => {
  const late: unknown[] = [];
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], integrations: integrations(), providers,
    oauth: { 'openai:chatgpt-browser': { cancelFailures: CANCEL_FAILURES } } }, { options });
  const first = await createAttachedOpenCodeInstance({ url: harness.server().url, options: { ...options,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push(entry.operation); },
  } });
  const second = await createAttachedOpenCodeInstance({ url: harness.server().url, options });
  try {
    const waiting = login(first.instance, 'login:disposed');
    assert.deepEqual(outcome(await waiting.next()), ['awaiting_user']);
    const following = waiting.next();
    await first.dispose();
    await assert.rejects(following, { name: 'AbortError' });
    assert.deepEqual(late, [], 'only disposal requested the cancel');
    assert.equal(calls(harness.requests(), 'DELETE', '/api/integration/openai/connect/oauth/').length, 1, 'the disposal sent OpenCode\'s cancel');
    assert.deepEqual(outcome(await login(second.instance, 'login:blocked').next()), ['failed', 'opencode_login_in_progress'],
      'OpenCode answered the disposal\'s cancel 503, so it may still hold the attempt');
    const after = login(second.instance, 'login:after-confirmed-cancel');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user'], 'OpenCode confirmed a later cancel, so the store is free');
    await port(second.instance).cancel({ attemptId: 'login:after-confirmed-cancel' });
    await after.return?.();
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

test('two instances on one OpenCode home: an unsettled sign-out refuses the other\'s login, and its retry there keeps the original integration', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers, credentialRemovalFailures: 1 },
    { options, driverConfiguration: { credentials: 'harness-login' } });
  const second = await sameHome(harness);
  try {
    assert.deepEqual(await port(harness.instance).signOut(), { status: 'accepted' }, 'OpenCode refused one OpenAI removal');
    assert.deepEqual(outcome(await login(second.instance, 'login:during-sign-out').next()), ['failed', 'opencode_sign_out_in_progress']);
    const scenario = join(harness.root, 'bin', 'opencode-peer', 'scenario.json');
    writeFileSync(scenario, JSON.stringify({ ...JSON.parse(readFileSync(scenario, 'utf8')), defaultModel: { id: 'model', providerID: 'anthropic' } }));
    assert.deepEqual(await port(second.instance).signOut(), { status: 'completed' });
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/credential/'),
      ['/api/credential/cred_openai_key', '/api/credential/cred_openai_key', '/api/credential/cred_openai_oauth'], 'Anthropic\'s account stays');
    const after = login(harness.instance, 'login:after-sign-out');
    assert.deepEqual(outcome(await after.next()), ['awaiting_user']);
    await port(harness.instance).cancel({ attemptId: 'login:after-sign-out' });
    await after.return?.();
  } finally {
    await second.dispose();
    await harness.dispose();
  }
});

for (const native of [true, false]) {
  test(`pre-aborted authentication calls send nothing through the ${native ? 'direct' : 'validated'} driver`, async () => {
    let requests = 0;
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers },
      { native, driverConfiguration: { credentials: 'harness-login' }, options: { fetch(url, init) {
        requests++;
        return fetch(url, init);
      } } });
    const before = requests;
    try {
      const auth = port(harness.instance);
      const signal = AbortSignal.abort();
      const aborted = { name: 'AbortError' };
      const attemptId = 'login:test-value-0000';
      const { listMethods } = auth;
      assert.ok(listMethods);
      await assert.rejects(async () => auth.signOut({ signal }), aborted);
      await assert.rejects(async () => listMethods({ signal }), aborted);
      await assert.rejects(async () => auth.cancel({ attemptId, signal }), aborted);
      await assert.rejects(auth.start({ signal, attemptId, flow: 'browser' })[Symbol.asyncIterator]().next(), aborted);
    } finally {
      await harness.dispose();
    }
    assert.equal(requests, before);
  });
}

for (const keepWaiting of [true, false]) {
  test(`joined sign-out reports each late native outcome only when its last application caller leaves (waiting=${keepWaiting})`, async () => {
    const late: unknown[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: integrations(), providers }, {
      driverConfiguration: { credentials: 'harness-login' },
      options: {
        onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push([entry.operation, entry.outcome]); },
        async fetch(url, init) {
          const reply = await fetch(url, init);
          if (init?.method === 'DELETE') { entered.resolve(); await release.promise; }
          return reply;
        },
      },
    });
    try {
      const first = new AbortController();
      const second = new AbortController();
      const auth = port(harness.instance);
      const one = auth.signOut({ signal: first.signal });
      await entered.promise;
      const two = auth.signOut({ signal: second.signal });
      first.abort();
      if (!keepWaiting) second.abort();
      assert.equal((await one).status, 'accepted');
      release.resolve();
      assert.equal((await two).status, keepWaiting ? 'completed' : 'accepted');
      if (!keepWaiting) await until(() => late.length === 2, 'both departed sign-out receipts');
    } finally {
      release.resolve();
      await harness.dispose();
    }
    assert.deepEqual(late, keepWaiting ? [] : Array(2).fill(['credential.remove', 'answered']));
  });
}

test('cancel after a completed login returns the attempt\'s outcome even if the caller immediately aborts', async () => {
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: catalogs.integrations,
    oauth: { 'openai:chatgpt-browser': { polls: 2, outcome: 'complete' } } }, { driverConfiguration: { credentials: 'harness-login' }, options });
  try {
    const iterator = login(harness.instance, 'login:test-value-0000');
    assert.deepEqual(outcome(await iterator.next()), ['awaiting_user']);
    assert.deepEqual(outcome(await iterator.next()), ['completed']);
    const controller = new AbortController();
    const receipt = port(harness.instance).cancel({ attemptId: 'login:test-value-0000', signal: controller.signal });
    controller.abort();
    // OpenCode saved the account: a cancel of the attempt that ended so is its definitive `completed` (the 08:00 ruling).
    assert.deepEqual(await receipt, { status: 'completed' });
    assert.deepEqual(calls(harness.requests(), 'DELETE', '/api/integration/'), []);
  } finally {
    await harness.dispose();
  }
});

test('cancel aborted at native dispatch reports its eventual answer once', async () => {
  const controller = new AbortController();
  const late: unknown[] = [];
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: catalogs.integrations,
    oauth: { 'openai:chatgpt-browser': { polls: 100, outcome: 'complete' } } }, { driverConfiguration: { credentials: 'harness-login' }, options: { ...options,
    onDiagnostic(entry) { if (entry.reasonCode === 'opencode_write_settled_unawaited') late.push([entry.operation, entry.outcome]); },
    fetch(url, init) {
      const reply = fetch(url, init);
      if (init?.method === 'DELETE') controller.abort();
      return reply;
    },
  } });
  const iterator = login(harness.instance, 'login:test-value-0000');
  try {
    assert.deepEqual(outcome(await iterator.next()), ['awaiting_user']);
    assert.equal((await port(harness.instance).cancel({ attemptId: 'login:test-value-0000', signal: controller.signal })).status, 'accepted');
    assert.deepEqual(outcome(await iterator.next()), ['canceled']);
  } finally {
    await iterator.return?.();
    await harness.dispose();
  }
  assert.deepEqual(late, []);
});

test('cancel while OpenCode lists the pre-login accounts prevents the OAuth start', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const harness = await createOpenCodeHarness({ events: ['native-turn'], integrations: catalogs.integrations }, {
    driverConfiguration: { credentials: 'harness-login' },
    options: { async fetch(url, init) {
      const response = await fetch(url, init);
      if (new URL(String(url)).pathname === '/api/integration/openai') {
        entered.resolve();
        await release.promise;
      }
      return response;
    } },
  });
  const id = 'login:test-value-0000';
  const iterator = login(harness.instance, id);
  try {
    const starting = iterator.next();
    await entered.promise;
    const controller = new AbortController();
    const cancel = port(harness.instance).cancel({ attemptId: id, signal: controller.signal });
    controller.abort();
    assert.deepEqual(await cancel, { status: 'accepted' });
    release.resolve();
    assert.deepEqual(outcome(await starting), ['canceled']);
    assert.deepEqual(calls(harness.requests(), 'POST', '/api/integration/openai/connect/oauth'), []);
  } finally {
    release.resolve();
    await iterator.return?.();
    await harness.dispose();
  }
});
