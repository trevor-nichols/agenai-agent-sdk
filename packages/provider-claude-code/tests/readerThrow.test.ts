// ------------------------------------------------------------------------------------------------
//                readerThrow.test.ts - A reader's throw(cause) releases it as return() does and rejects with the caller's cause
// ------------------------------------------------------------------------------------------------
// Through the public driver on both routes: the turn reader (behind the context-usage wrapper and the credential boundary) and
// the sign-in reader. The registry releases its readers itself; the raw route reaches the provider's own throw().

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentInstanceId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry } from '@agen-ai/agent-runtime';
import { createClaudeCodeProviderDriver } from '@agen-ai/provider-claude-code/node';

import { createAuthenticationFixture, readProgress, settledWithin, startLogin } from './support/authenticationFixture.js';
import { result } from './support/planPeer.js';
import { controlsIn, INITIALIZE, openRealPeer, settlesWithin, until, userFramesIn } from './support/realPeer.js';

const interrupted = [{ awaitUser: 'thrown-prompt' }, { awaitControl: 'interrupt' }, { respond: 'interrupt' }, { write: result('thrown-prompt', 1) }];
const rejection = (work: Promise<unknown>, cause: Error) => work.then(() => 'resolved', (error: unknown) => (error === cause ? 'the cause' : String(error)));

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';

  for (const pulling of [true, false]) {
    test(`${route}: throw() on a running turn reader ${pulling ? 'with a pull pending' : 'between pulls'} releases it, interrupts once and rejects with the cause`,
      async (t) => {
        const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: interrupted }, {}, direct);
        const session = await peer.session();
        const caller = new AbortController();
        const reader = session.startTurn({ turnId: parseAgentTurnId('reader-throw'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }],
          signal: caller.signal }).outputs[Symbol.asyncIterator]();
        await reader.next();
        await until(async () => userFramesIn(await peer.traffic()).length === 1);
        const pending = pulling ? reader.next() : undefined;
        const cause = new Error('the application stopped reading');
        const thrown = rejection(reader.throw!(cause), cause);
        assert.equal((await settlesWithin(350, thrown)).outcome, 'resolved');
        assert.equal(await thrown, 'the cause');
        if (pending) assert.deepEqual(await settledWithin(pending, 350), { done: true, value: undefined });
        assert.deepEqual(await settledWithin(reader.next(), 350), { done: true, value: undefined });
        await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1, 5_000);
        await session.close({ reason: 'shutdown' });
        assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
        assert.equal(caller.signal.aborted, false);
      });
  }

  test(`${route}: an application generator's throw() through yield* reaches the turn reader with its cause`, async (t) => {
    const peer = await openRealPeer(t, { responses: { initialize: [INITIALIZE] }, steps: interrupted }, {}, direct);
    const session = await peer.session();
    const outputs = session.startTurn({ turnId: parseAgentTurnId('yield-throw'), interactionMode: 'default', parts: [{ type: 'text', text: 'Go.' }] }).outputs;
    async function* relay() { yield* outputs; }
    const reader = relay();
    await reader.next();
    await until(async () => userFramesIn(await peer.traffic()).length === 1);
    const cause = new Error('the application stopped reading');
    assert.equal(await rejection(reader.throw(cause), cause), 'the cause');
    await until(async () => controlsIn(await peer.traffic(), 'interrupt').length === 1, 5_000);
    await session.close({ reason: 'shutdown' });
    assert.equal(controlsIn(await peer.traffic(), 'interrupt').length, 1);
  });

  test(`${route}: throw() on a sign-in reader awaiting the user releases it, rejects with the cause, and a later sign-in starts`, async (t) => {
    const fixture = await createAuthenticationFixture(t);
    const driver = createClaudeCodeProviderDriver({ pathToClaudeCodeExecutable: fixture.claude.path, env: fixture.env, limits: { credentialReadMs: 100 } });
    const definition = { providerKey: driver.providerKey, instanceId: parseAgentInstanceId('reader-throw'), driverConfiguration: {} };
    const registry = direct ? undefined : await createAgentProviderRegistry({ drivers: [driver], definitions: [definition] });
    const instance = registry?.requireInstance(definition.instanceId) ?? await driver.materialize(definition);
    t.after(() => registry?.dispose() ?? instance.dispose());
    const { authentication } = instance.adapter;
    if (authentication.kind !== 'supported') return assert.fail('sign-in is supported');
    const events = startLogin({ authentication }, 'thrown-sign-in');
    assert.equal((await readProgress(events)).status, 'awaiting_user');
    const pending = events.next();
    const cause = new Error('the application stopped reading');
    assert.equal(await rejection(events.throw!(cause), cause), 'the cause');
    assert.deepEqual(await settledWithin(pending, 500), { done: true, value: undefined });
    assert.deepEqual(await settledWithin(events.next(), 500), { done: true, value: undefined });
    // The attempt was stopped, not left running until its own deadline: a later sign-in starts once that stop settles.
    let tries = 0;
    await until(async () => {
      const attemptId = `after-thrown-sign-in-${tries += 1}`;
      if ((await readProgress(startLogin({ authentication }, attemptId))).status !== 'awaiting_user') return false;
      await authentication.cancel({ attemptId } as never);
      return true;
    }, 3_000);
  });
}
