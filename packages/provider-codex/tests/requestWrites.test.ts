// ------------------------------------------------------------------------------------------------
//                requestWrites.test.ts - A request leaves only while its caller still waits and the client is unsealed - Dependencies: client, transport
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { CodexAppServerClient } from '../src/node/client.js';
import type { CodexAppServerOutboundMessage } from '../src/node/protocol.js';
import { createScriptedCodexAppServerTransport, type CodexAppServerTransport } from '../src/node/transport.js';

// ------------------------------------------------------------------------------------------------
//                Fixtures
// ------------------------------------------------------------------------------------------------

const USER_AGENT = { userAgent: 'codex_cli_rs/0.167.2 (Ubuntu 24.4.0; x86_64) unknown' };

const methods = (sent: readonly CodexAppServerOutboundMessage[]) => sent.flatMap((message) => 'method' in message ? [message.method] : []);

/** A scripted Codex whose `onSent` runs as each message reaches it. */
function writtenClient(onSent: (message: CodexAppServerOutboundMessage) => void = () => {}) {
  const base = createScriptedCodexAppServerTransport([{ id: 'codex-write-test-1', result: USER_AGENT }]);
  const transport: CodexAppServerTransport = {
    ...base,
    configuration: { cwd: '/workspace' },
    async send(message) {
      await base.send(message);
      onSent(message);
    },
  };
  return { base, client: new CodexAppServerClient({ transport, idPrefix: 'codex-write-test' }) };
}

async function sentMethod(base: { readonly sentMessages: readonly CodexAppServerOutboundMessage[] }, method: string): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!methods(base.sentMessages).includes(method)) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${method}.`);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

// ------------------------------------------------------------------------------------------------
//                Abort And Seal Before The Write
// ------------------------------------------------------------------------------------------------

test('an opening aborted as Codex receives `initialized` never sends its configuration read', async () => {
  const controller = new AbortController();
  const { base, client } = writtenClient((message) => {
    if ('method' in message && message.method === 'initialized') controller.abort();
  });
  try {
    await assert.rejects(client.initialize(controller.signal), /abort/iu);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(methods(base.sentMessages), ['initialize', 'initialized']);
  } finally {
    await client.close();
  }
});

for (const sealedAt of ['initialize', 'initialized'] as const) {
  test(`a seal as \`${sealedAt}\` reaches Codex ends the handshake there: nothing after it is written and no opening begins`, async () => {
    let closing: Promise<void> | undefined;
    const { base, client } = writtenClient((message) => {
      if ('method' in message && message.method === sealedAt) closing = client.sealForClose();
    });
    try {
      await assert.rejects(client.initialize(new AbortController().signal), /closed/iu);
      await closing;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.deepEqual(methods(base.sentMessages), sealedAt === 'initialize' ? ['initialize'] : ['initialize', 'initialized']);
    } finally {
      await client.close();
    }
  });
}

test('a request whose start seals the client for close is never written', async () => {
  const { base, client } = writtenClient();
  let closing: Promise<void> | undefined;
  await assert.rejects(client.startThreadCompaction({
    threadId: 'thread-sealed',
    onProviderExecutionStarted: () => { closing = client.sealForClose(); },
  }), /closed/u);
  await closing;
  await client.close();
  assert.deepEqual(methods(base.sentMessages), []);
});

test('while the step before the seal runs, only its own requests are written', async () => {
  const { base, client } = writtenClient();
  const release = Promise.withResolvers<void>();
  const restoring = client.sealForClose(async () => {
    await release.promise;
    const update = client.updateThreadSettings({ threadId: 'thread-restore', approvalPolicy: 'never' }, { beforeSeal: true });
    await sentMethod(base, 'thread/settings/update');
    const written = base.sentMessages.find((message) => 'method' in message && message.method === 'thread/settings/update');
    if (written && 'id' in written) base.push({ id: written.id, result: {} });
    await update;
  });
  // The step is running and held open when the unrelated read is asked for.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const unrelated = client.readConfig({ cwd: '/another/directory' });
  void unrelated.catch(() => undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const beforeRelease = methods(base.sentMessages);

  release.resolve();
  await restoring;
  await client.close();

  await assert.rejects(unrelated, /closed/u);
  assert.deepEqual([beforeRelease, methods(base.sentMessages)], [[], ['thread/settings/update']]);
});
