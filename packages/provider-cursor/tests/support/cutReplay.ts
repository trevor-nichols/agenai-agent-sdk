// ------------------------------------------------------------------------------------------------
//                 cutReplay.ts - Drive each provider exit after an exact SDK wire prefix
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { parseAgentTurnId } from '@agen-ai/agent-protocol';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import type { InteractionUpdate, SDKConnectionState, SendOptions } from '@cursor/sdk';
import { createCursorProviderDriver, type CursorProviderOptions } from '../../src/node/index.js';
import { createScriptedCursorSdk, type CursorFixture } from '../../src/testing/index.js';
import { collect, definition, events, sessionInput, turn } from '../support.js';
import { withCredentialOptions, type Route } from './credentialRoutes.js';

export const exits = ['crash', 'cancel', 'interrupt', 'close', 'finish', 'dispose'] as const;
export type Exit = typeof exits[number];
export const smallQueue = { maximumQueuedItems: 8 } as const;
export const pausedReader = () => new Promise<void>((resolve) => setImmediate(resolve));

interface CutSetup {
  readonly finalText?: string;
  readonly connectionAt?: { readonly row: CursorFixture['rows'][number]; readonly state: SDKConnectionState };
  readonly preceding?: CursorFixture['rows'];
  readonly idle?: readonly InteractionUpdate[];
  readonly lateOnSend?: readonly InteractionUpdate[];
  readonly immediate?: boolean;
  readonly credentialRoute?: Route | 'none';
  readonly displayPolicy?: ProviderDisplayPolicy;
  readonly smallBound?: boolean;
  readonly idlePressure?: 'resume' | 'close';
  readonly mcpServers?: CursorProviderOptions['mcpServers'];
}

export async function atCut(recording: CursorFixture, rows: CursorFixture['rows'], exit: Exit, ordered: boolean, keys: readonly string[] = [],
  setup: CutSetup = {}) {
  const { preceding: prior, idle, immediate, lateOnSend } = setup;
  const result = exit === 'crash'
    ? { id: recording.result.id, status: 'error' as const, error: { code: 'fixture_cut', message: 'Native executor cut' } }
    : { id: recording.result.id, status: exit === 'finish' ? 'finished' as const : 'cancelled' as const,
      ...(setup.finalText === undefined ? {} : { result: setup.finalText }) };
  const sdk = createScriptedCursorSdk({ ...recording, rows, result }, { ordered });
  const earlier = prior === undefined ? undefined : createScriptedCursorSdk({ ...recording, rows: prior,
    result: { id: recording.result.id, status: 'finished' } }, { ordered });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let canceled = 0;
  let lateDelivered = 0;
  let lateCallback: SendOptions['onDelta'];
  let idleCloseWriter: Promise<void> | undefined;
  const ingress = { ...sdk, Agent: { ...sdk.Agent, async create(...options: Parameters<typeof sdk.Agent.create>) {
    const agent = await sdk.Agent.create(...options);
    const precedingAgent = await earlier?.Agent.create(...options);
    let first = true;
    return { ...agent, ...(setup.idlePressure === 'close' ? {
      async [Symbol.asyncDispose]() {
        await idleCloseWriter;
        await agent[Symbol.asyncDispose]();
      },
    } : {}), async send(...input: Parameters<typeof agent.send>) {
      if (precedingAgent && first) {
        first = false;
        lateCallback = input[1]?.onDelta;
        return precedingAgent.send(...input);
      }
      for (const update of lateOnSend ?? []) {
        assert(lateCallback, 'the first native run supplied its callback');
        await lateCallback({ update });
        lateDelivered++;
      }
      const onDelta = input[1]?.onDelta;
      const connection = setup.connectionAt;
      const anchor = connection?.row;
      const run = await agent.send(input[0], connection ? {
        ...input[1],
        async onDelta(envelope) {
          if (envelope.update === anchor?.payload) input[1]?.local?.onConnectionStateChange?.(connection.state);
          await onDelta?.(envelope);
        },
      } : input[1]);
      return { ...run, async *stream() {
        yield* await run.stream();
        entered.resolve();
        await release.promise;
      }, async wait() {
        await release.promise;
        return run.wait();
      }, async cancel() {
        canceled++;
        release.resolve();
        await run.cancel();
      } };
    } };
  } } };
  // The registry deliberately aborts its caller's reader on close. Observe
  // the provider's SPI directly to see what it still flushes during close.
  return withCredentialOptions(setup.credentialRoute ?? 'none', ingress, async (options, signIn) => {
    const instance = await createCursorProviderDriver(options).materialize(definition);
    try {
      await signIn(instance.adapter.authentication);
      const session = await instance.adapter.createSession(sessionInput);
      const preceding = earlier === undefined ? [] : await collect(session.startTurn({
        ...turn, turnId: parseAgentTurnId('turn:detached-prefix'),
      }).outputs);
      const idleWriters: Promise<void>[] = [];
      for (const update of idle ?? []) {
        assert(lateCallback, 'the first native run supplied its callback');
        const write = lateCallback({ update });
        if (setup.idlePressure) idleWriters.push(Promise.resolve(write));
        else await write;
      }
      if (setup.idlePressure) {
        await Promise.all(idleWriters.slice(0, -1));
        let fulfilled = false;
        void idleWriters.at(-1)!.then(() => { fulfilled = true; });
        await pausedReader();
        assert.equal(fulfilled, false, 'the over-capacity idle callback waits for a receiver');
        if (setup.idlePressure === 'close') {
          idleCloseWriter = idleWriters.at(-1);
          await session.close({ reason: 'other' });
          await Promise.all(idleWriters);
          assert.equal(canceled, 0);
          assert.equal(sdk.calls.send.length, 0);
          return events(preceding);
        }
      }
      const abort = new AbortController();
      const execution = session.startTurn({ ...turn, signal: abort.signal });
      function stop() {
        if (exit === 'close') return session.close({ reason: 'other' });
        if (exit === 'dispose') return instance.dispose();
        if (exit === 'interrupt') {
          assert(session.interruption.kind === 'supported');
          return Promise.resolve(session.interruption.interruptTurn({ turnId: turn.turnId, reason: 'user_requested' })).then((result) => {
            assert.equal(result.status, 'canceled');
          });
        }
        if (exit === 'cancel' && immediate) abort.abort();
        release.resolve();
      }
      // Capture the control before any await can let the provider start its SDK run.
      const earlyStop = immediate ? stop() : undefined;
      if (setup.smallBound) await pausedReader();
      const output = collect(execution.outputs);
      const departed = immediate && exit === 'cancel' ? assert.rejects(output, { name: 'AbortError' }) : undefined;
      try {
        if (immediate) await earlyStop;
        else {
          await Promise.race([entered.promise, output.then(() => { throw new Error('output closed before native cut'); })]);
          await stop();
        }
        assert.equal(canceled, Number(!immediate && (exit === 'close' || exit === 'dispose' || exit === 'interrupt')));
        assert.deepEqual(sdk.calls.wire, rows);
        assert.equal(sdk.calls.send.length, immediate ? 0 : 1);
        assert.equal(lateDelivered, lateOnSend?.length ?? 0);
        if (earlier) assert.deepEqual(earlier.calls.wire, prior);
        if (departed) {
          await departed;
          await Promise.all(idleWriters);
          return events(preceding);
        }
        const continued = await output;
        await Promise.all(idleWriters);
        return events([...preceding, ...continued]);
      } finally { release.resolve(); }
    } finally { await instance.dispose(); }
  }, { ...(keys.length ? { extraSecretValues: keys } : {}), ...(setup.displayPolicy ? { displayPolicy: setup.displayPolicy } : {}),
    ...(setup.smallBound ? { limits: smallQueue } : {}), ...(setup.mcpServers ? { mcpServers: setup.mcpServers } : {}) });
}
