// ------------------------------------------------------------------------------------------------
//                client.test.ts - Codex JSON-RPC response correlation - Dependencies: client, transport
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexAppServerClient } from '../src/node/client.js';
import {
  createScriptedCodexAppServerTransport,
  type ScriptedCodexAppServerTransport,
} from '../src/node/transport.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

function createClient(transport: ScriptedCodexAppServerTransport): CodexAppServerClient {
  return new CodexAppServerClient({
    transport,
    idPrefix: 'codex-client-test',
  });
}

test('Codex API-key initialization waits for the correlated ephemeral login and preserves other notifications', async () => {
  const warning = { method: 'configWarning', params: { summary: 'fixture warning' } } as const;
  const account = { method: 'account/updated', params: { authMode: 'apiKey', planType: null } } as const;
  const transport = createScriptedCodexAppServerTransport([
    { id: 'codex-client-test-1', result: { userAgent: 'codex_cli_rs/0.163.0' } }, warning,
    { id: 'codex-client-test-2', result: { type: 'apiKey' } },
  ]);
  let key: string | undefined = 'fake-bootstrap-key';
  const client = createClient({ ...transport, takeApiKey() { const value = key; key = undefined; return value; } });
  try {
    let settled = false;
    const initialized = client.initialize().then((value) => { settled = true; return value; });
    await waitForSentMethod(transport, 'account/login/start');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
    assert.deepEqual(transport.sentMessages.map((entry) => 'method' in entry ? entry.method : null), ['initialize', 'initialized', 'account/login/start']);
    const initialize = transport.sentMessages[0];
    const clientInfo = initialize && 'params' in initialize
      ? (initialize.params as { clientInfo?: { name?: string; title?: string } }).clientInfo
      : undefined;
    assert.deepEqual([clientInfo?.name, clientInfo?.title], ['agen_ai_provider_codex', 'AgenAI Agents SDK']);
    assert.deepEqual(transport.sentMessages.at(-1), {
      id: 'codex-client-test-2', method: 'account/login/start', params: { type: 'apiKey', apiKey: 'fake-bootstrap-key' },
    });
    transport.push({ method: 'account/login/completed', params: {
      loginId: null, success: true, error: null, onboardingEntrypoint: null, addedByNewerCodex: { kept: true },
    } });
    transport.push(account);
    assert.deepEqual(await initialized, { userAgent: 'codex_cli_rs/0.163.0' });
    assert.equal(key, undefined);
    assert.deepEqual(await client.readMessage(), warning);
    assert.deepEqual(await client.readMessage(), account);
  } finally { await client.close(); }
});

test('Codex API-key bootstrap failures close the transport and cannot replay login or start work', async (t) => {
  const completion = { loginId: null, success: true, error: null };
  for (const [name, response, params, failure] of [
    ['wrong response', { type: 'chatgpt' }, completion, /codex_api_key_login_response_invalid/u],
    ['failed completion', { type: 'apiKey' }, { ...completion, success: false, error: 'private upstream error' }, /codex_api_key_login_refused/u],
    ['malformed completion', { type: 'apiKey' }, { ...completion, success: 'yes' }, /codex_api_key_login_completion_invalid/u],
  ] as const) {
    await t.test(name, async () => {
      const transport = createScriptedCodexAppServerTransport([
        { id: 'codex-client-test-1', result: {} }, { id: 'codex-client-test-2', result: response },
        { method: 'account/login/completed', params },
      ]);
      let closes = 0;
      const client = createClient({ ...transport, takeApiKey: () => 'fake-bootstrap-key',
        async close() { closes += 1; await transport.close(); },
      });
      await assert.rejects(client.initialize(), failure);
      assert.equal(closes, 1);
      await assert.rejects(client.initialize(), /closed/u);
      await assert.rejects(client.startThread({}), /closed/u);
      assert.equal(transport.sentMessages.length, 3);
    });
  }
  await t.test('missing completion is abortable and closes before returning', async () => {
    const transport = createScriptedCodexAppServerTransport([
      { id: 'codex-client-test-1', result: {} }, { id: 'codex-client-test-2', result: { type: 'apiKey' } },
    ]);
    const client = createClient({ ...transport, takeApiKey: () => 'fake-bootstrap-key' });
    const controller = new AbortController();
    const failed = assert.rejects(client.initialize(controller.signal), /aborted/u);
    await waitForSentMethod(transport, 'account/login/start');
    controller.abort();
    await failed;
    await assert.rejects(transport.send({ method: 'thread/start', params: {} }), /closed/u);
  });
  await t.test('notification overflow closes without dropping into session work', async () => {
    const transport = createScriptedCodexAppServerTransport([
      { id: 'codex-client-test-1', result: {} }, { id: 'codex-client-test-2', result: { type: 'apiKey' } },
      ...Array.from({ length: 65 }, () => ({ method: 'configWarning', params: {} })),
    ]);
    const client = createClient({ ...transport, takeApiKey: () => 'fake-bootstrap-key' });
    await assert.rejects(client.initialize(), /codex_api_key_login_notification_capacity/u);
    await assert.rejects(client.startThread({}), /closed/u);
    assert.equal(transport.sentMessages.length, 3);
  });
});

async function waitForSentMethod(
  transport: ScriptedCodexAppServerTransport,
  method: string,
  count = 1,
): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (transport.sentMessages.filter((message) => (
    'method' in message && message.method === method
  )).length < count) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function abortSteer(
  client: CodexAppServerClient,
  transport: ScriptedCodexAppServerTransport,
): Promise<void> {
  const controller = new AbortController();
  const request = client.steerTurn({
    threadId: 'thread-active',
    expectedTurnId: 'turn-active',
    input: [{ type: 'text', text: 'Run the integration tests.' }],
    signal: controller.signal,
  });
  const rejected = assert.rejects(request, /turn\/steer aborted/u);
  await waitForSentMethod(transport, 'turn/steer');
  controller.abort();
  await rejected;
}

// ------------------------------------------------------------------------------------------------
//                Late Response Isolation
// ------------------------------------------------------------------------------------------------

test('Codex client discards late responses from aborted requests', async (t) => {
  await t.test('while an active turn is reading notifications', async () => {
    const transport = createScriptedCodexAppServerTransport();
    const client = createClient(transport);
    try {
      await abortSteer(client, transport);
      const notification = {
        method: 'turn/completed',
        params: { threadId: 'thread-active', turn: { id: 'turn-active' } },
      } as const;
      const nextMessage = client.readMessage();
      transport.push({ id: 'codex-client-test-1', result: { turnId: 'turn-active' } });
      transport.push(notification);

      assert.deepEqual(await nextMessage, notification);
    } finally {
      await client.close();
    }
  });

  await t.test('before a subsequent request and turn reader begin', async () => {
    const transport = createScriptedCodexAppServerTransport();
    const client = createClient(transport);
    try {
      await abortSteer(client, transport);
      transport.push({
        id: 'codex-client-test-1',
        error: { code: -32602, message: 'turn is no longer active' },
      });

      const config = client.readConfig();
      await waitForSentMethod(transport, 'config/read');
      transport.push({ id: 'codex-client-test-2', result: { model: 'gpt-5.6' } });
      assert.deepEqual(await config, { model: 'gpt-5.6' });

      const notification = {
        method: 'turn/started',
        params: { threadId: 'thread-next', turn: { id: 'turn-next' } },
      } as const;
      const nextMessage = client.readMessage();
      transport.push(notification);

      assert.deepEqual(await nextMessage, notification);
    } finally {
      await client.close();
    }
  });

  await t.test('and a second reply to a request already answered', async () => {
    const transport = createScriptedCodexAppServerTransport();
    const client = createClient(transport);
    try {
      const config = client.readConfig();
      await waitForSentMethod(transport, 'config/read');
      transport.push({ id: 'codex-client-test-1', result: { model: 'gpt-5.6' } });
      assert.deepEqual(await config, { model: 'gpt-5.6' });

      const notification = { method: 'turn/started', params: { threadId: 'thread-next', turn: { id: 'turn-next' } } } as const;
      const nextMessage = client.readMessage();
      transport.push({ id: 'codex-client-test-1', result: { model: 'duplicate' } });
      transport.push(notification);

      assert.deepEqual(await nextMessage, notification);
    } finally {
      await client.close();
    }
  });

  await t.test('without letting abandoned requests hold capacity, while every late reply, the oldest included, is dropped', async () => {
    const transport = createScriptedCodexAppServerTransport();
    const client = createClient(transport);
    try {
      for (let index = 0; index < 1_030; index += 1) {
        const controller = new AbortController();
        const request = client.readConfig({ signal: controller.signal });
        const rejected = assert.rejects(request, /config\/read aborted/u);
        // Abandoned once written, so only the abort itself can take it out of the pending table.
        await waitForSentMethod(transport, 'config/read', index + 1);
        controller.abort();
        await rejected;
      }

      const config = client.readConfig();
      await waitForSentMethod(transport, 'config/read', 1_031);
      transport.push({ id: 'codex-client-test-1031', result: { model: 'gpt-5.6' } });
      assert.deepEqual(await config, { model: 'gpt-5.6' });

      const notification = { method: 'turn/started', params: { threadId: 'thread-next', turn: { id: 'turn-next' } } } as const;
      const nextMessage = client.readMessage();
      transport.push({ id: 'codex-client-test-1', result: { model: 'late' } });
      transport.push({ id: 'codex-client-test-1030', result: { model: 'late' } });
      transport.push(notification);
      assert.deepEqual(await nextMessage, notification);
    } finally {
      await client.close();
    }
  });
});

test('Codex client sends nothing once closing has begun', async () => {
  const transport = createScriptedCodexAppServerTransport();
  const client = createClient(transport);
  const closing = client.sealForClose();
  await assert.rejects(client.readConfig({ cwd: '/another/directory' }), /closed/u);
  await closing;
  await client.close();
  assert.deepEqual(transport.sentMessages, []);
});

test('Codex client never answers an aborted caller from an earlier read', async () => {
  const base = createScriptedCodexAppServerTransport([{ id: 'codex-client-test-1', result: { userAgent: 'codex_cli_rs/0.167.2' } }]);
  const client = createClient({ ...base, configuration: { cwd: '/workspace' } });
  try {
    const initialized = client.initialize();
    await waitForSentMethod(base, 'configRequirements/read');
    base.push({ id: 'codex-client-test-2', result: { config: {} } });
    base.push({ id: 'codex-client-test-3', result: { requirements: null } });
    await initialized;
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(within(client.readConfig({ cwd: '/workspace', signal: controller.signal })), /aborted/u);
    assert.equal(base.sentMessages.filter((message) => 'method' in message && message.method === 'config/read').length, 1);
  } finally {
    await client.close();
  }
});

/** Fails a wait that outlasts `ms` instead of hanging the test. */
function within<T>(promise: Promise<T>, ms = 1_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([promise, new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
  })]).finally(() => clearTimeout(timer));
}

/** A client whose opening read is in flight: `initialize` answered, `config/read` sent and not yet answered. */
async function readingClient() {
  const base = createScriptedCodexAppServerTransport([{ id: 'codex-client-test-1', result: { userAgent: 'codex_cli_rs/0.167.2' } }]);
  const client = createClient({ ...base, configuration: { cwd: '/workspace', boundMs: 5_000 } });
  const initialized = client.initialize();
  // A test that closes the client before the read answers leaves this rejected.
  void initialized.catch(() => undefined);
  await waitForSentMethod(base, 'configRequirements/read');
  base.push({ id: 'codex-client-test-3', result: { requirements: null } });
  return { base, client, initialized };
}

test('Codex client holds an error Codex answers while the opening read runs until that read settles', async () => {
  const { base, client, initialized } = await readingClient();
  try {
    let rejected = false;
    const models = client.listModels().catch((error: unknown) => { rejected = true; return error; });
    await waitForSentMethod(base, 'model/list');
    base.push({ id: 'codex-client-test-4', error: { code: -32603, message: 'model list failed' } });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    assert.equal(rejected, false, 'the error waits for the read');
    base.push({ id: 'codex-client-test-2', result: { config: {} } });
    await initialized;
    assert.match(String(await within(models)), /model list failed/u);
  } finally {
    await client.close();
  }
});

test("Codex client ends a held error's wait at once when its caller aborts", async () => {
  const { base, client } = await readingClient();
  try {
    const controller = new AbortController();
    const models = client.listModels({ signal: controller.signal });
    void models.catch(() => undefined);
    await waitForSentMethod(base, 'model/list');
    base.push({ id: 'codex-client-test-4', error: { code: -32603, message: 'model list failed' } });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    controller.abort();
    await assert.rejects(within(models, 200), /aborted/u);
  } finally {
    await client.close();
  }
});

test('a retained native refusal survives the RPC deadline while the configuration read guards its text', async () => {
  const { base, client, initialized } = await readingClient();
  try {
    const controller = new AbortController();
    const cancel = client.cancelAccountLogin({ loginId: 'test-login', signal: controller.signal, keepOnceSent: true });
    const refused = assert.rejects(cancel, /native cancel refused/u);
    await waitForSentMethod(base, 'account/login/cancel');
    base.push({ id: 'codex-client-test-4', error: { code: -32603, message: 'native cancel refused' } });
    // A following notification proves the receive loop already routed the refusal.
    base.push({ method: 'configWarning', params: { summary: 'test-value-0000' } });
    await within(client.readMessage());
    controller.abort();
    base.push({ id: 'codex-client-test-2', result: { config: {} } });
    await initialized;
    await refused;
  } finally {
    await client.close();
  }
});
