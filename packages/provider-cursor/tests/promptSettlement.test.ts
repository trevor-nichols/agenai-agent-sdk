import assert from 'node:assert/strict';
import test from 'node:test';
import { createCursorProviderDriver, type CursorProviderOptions } from '../src/node/index.js';
import { collect, definition, fakeKey, open, turn } from './support.js';
import { local } from './support/installed.js';

for (const route of ['driver', 'registry'] as const) {
  test(`the ${route} reader aborts before Cursor acknowledges a persisted prompt and reports the late send once`, async t => {
    const app = await local(t, async () => {});
    const sdk = await app.sdk();
    const order: string[] = [];
    const persisted = Promise.withResolvers<void>();
    const append = app.platform.appendRunMessage.bind(app.platform);
    app.platform.appendRunMessage = async row => {
      const answer = await append(row);
      if (row.type === 'request') persisted.resolve();
      return answer;
    };
    const create: typeof sdk.Agent.create = async options => {
      const agent = await sdk.Agent.create(options);
      const send = agent.send.bind(agent);
      const observed: typeof agent.send = (...args) => {
        const answer = send(...args);
        void answer.then(() => order.push('acknowledged'), () => order.push('refused'));
        return answer;
      };
      assert(Reflect.set(agent, 'send', observed));
      return agent;
    };
    const outcomes: string[] = [];
    const options: CursorProviderOptions = { sdk: async () => ({ ...sdk, Agent: { ...sdk.Agent, create } }), credentials: { apiKey: fakeKey }, settingSources: [],
      onDiagnostic({ reasonCode, fieldPath }) { if (fieldPath === 'agent.send') outcomes.push(reasonCode); },
    };
    const { instance, registry } = route === 'registry' ? await open(options)
      : { instance: await createCursorProviderDriver(options).materialize(definition), registry: undefined };
    try {
      const session = await instance.adapter.createSession(app.input);
      const caller = new AbortController();
      const reading = collect(session.startTurn({ ...turn, signal: caller.signal }).outputs).then(
        () => { order.push('reader'); return 'completed'; },
        (cause: Error) => { order.push('reader'); return cause.name; },
      );
      await persisted.promise;
      assert.deepEqual(order, []);
      caller.abort();
      const result = await reading;
      await session.close({ reason: 'other' });
      await (registry ?? instance).dispose();
      assert.deepEqual({ result, order, outcomes }, {
        result: 'AbortError', order: ['reader', 'acknowledged'], outcomes: ['cursor_unawaited_call_completed'],
      });
    } finally { await (registry ?? instance).dispose(); }
  });
}
