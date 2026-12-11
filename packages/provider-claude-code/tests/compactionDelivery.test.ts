// ------------------------------------------------------------------------------------------------
//                compactionDelivery.test.ts - An application's callback failure against the runtime's refusal, on both routes
// ------------------------------------------------------------------------------------------------
// Only a failure of the application's own callback is reported, once, and every later output still reaches it (OpenCode's
// review 45 A classes 1 and 2). What the runtime refused is recognized by its origin (`isAgentRuntimeDeliveryRefusal`), never by
// its class, code or cause, so an application error built like a refusal is still the application's.

import assert from 'node:assert/strict';
import test from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { AgentProviderContractError, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import { CLAUDE_CODE_PROVIDER_KEY } from '@agen-ai/provider-claude-code';

import { compacting, invocation, typeOf } from './support/compaction.js';
import { openDriverInstance, openTestInstance, sessionConfiguration } from './support/harness.js';
import { until } from './support/realPeer.js';

const FAILED = 'claude_code_application_callback_failed';

async function compactingSession(t: Parameters<typeof openTestInstance>[0], direct: boolean) {
  const reports: string[] = [];
  const onDiagnostic = ({ reasonCode }: { reasonCode: string }) => { reports.push(reasonCode); };
  const { instance, sdk, directory } = direct ? await openDriverInstance(t, [compacting], { onDiagnostic })
    : await openTestInstance(t, [compacting], { onDiagnostic });
  const session = await instance.adapter.createSession({ sessionId: parseAgentSessionId('compact-delivery'), workingDirectory: directory,
    configuration: sessionConfiguration, onBindingCreated: () => undefined });
  if (session.operations.kind !== 'supported') throw new Error('compaction is offered');
  const { operations } = session;
  const revision = (await operations.listOperations()).operations[0]!.revision;
  const failures = () => reports.filter((code) => code === FAILED).length;
  /** Claude's compaction turn ended and the provider handed on every output it produced, then read Claude's context usage. */
  const handedAll = () => until(() => sdk.received.controls.some((control) => control.action === 'contextUsage'));
  return { session, operations, revision, failures, handedAll };
}

/** The runtime's refusal as an application could build it: same class, code and cause. */
const lookAlike = (cause: unknown) => new AgentProviderContractError(CLAUDE_CODE_PROVIDER_KEY, 'session_closed',
  'The session closed before the application accepted this output.', { cause });

for (const direct of [true, false]) {
  const route = direct ? 'raw' : 'registry';
  for (const throws of [true, false]) {
    const fail = (error: unknown) => { if (throws) throw error; return Promise.reject(error); };

    test(`${route}: a callback that ${throws ? 'throws' : 'rejects'} once is reported once, and every later output still reaches it`, async (t) => {
      const { session, operations, revision, failures } = await compactingSession(t, direct);
      const published: string[] = [];
      const result = await operations.invokeOperation({ ...invocation('compact-once', revision),
        onOutput: (output: AgentProviderOutput) => { published.push(typeOf(output)); return published.length === 1 ? fail(new Error('application failed')) : undefined; } });
      await session.close({ reason: 'shutdown' });
      assert.equal(result.status, 'completed');
      assert.equal(failures(), 1);
      assert.ok(published.slice(1).includes('item.completed') && published.at(-1) === 'context.usage.updated', published.join());
    });

    test(`${route}: an application error built like the runtime's refusal is the application's, reported once`, async (t) => {
      const { session, operations, revision, failures } = await compactingSession(t, direct);
      const published: string[] = [];
      const result = await operations.invokeOperation({ ...invocation('compact-look-alike', revision),
        onOutput: (output: AgentProviderOutput) => {
          published.push(typeOf(output));
          return published.length === 1 ? fail(lookAlike(new DOMException('The application stopped.', 'AbortError'))) : undefined;
        } });
      await session.close({ reason: 'shutdown' });
      assert.equal(result.status, 'completed');
      assert.equal(failures(), 1);
      assert.ok(published.slice(1).includes('item.completed') && published.at(-1) === 'context.usage.updated', published.join());
    });

    test(`${route}: a callback that aborts its caller, then ${throws ? 'throws' : 'rejects'} with the refusal's shape and that abort as cause, is reported`, async (t) => {
      const { session, operations, revision, failures, handedAll } = await compactingSession(t, direct);
      const caller = new AbortController();
      const reason = new DOMException('The caller left.', 'AbortError');
      const published: string[] = [];
      const result = await operations.invokeOperation({ ...invocation('compact-left', revision), signal: caller.signal,
        onOutput: (output: AgentProviderOutput) => {
          published.push(typeOf(output));
          if (published.length > 1) return undefined;
          caller.abort(reason);
          return fail(lookAlike(reason));
        } });
      assert.equal(result.status, 'accepted');
      await handedAll();
      // Both routes still hand the compaction's later output to the session's callback (the registry admits output for an
      // invocation that settled); only the application's own failure is reported.
      await until(() => published.includes('context.usage.updated'), 5_000).catch(() => assert.fail(published.join()));
      await session.close({ reason: 'shutdown' });
      assert.equal(failures(), 1);
      assert.ok(published.includes('item.completed'), published.join());
    });
  }

  test(`${route}: a callback that awaits the session's close and then throws is reported`, async (t) => {
    const { session, operations, revision, failures } = await compactingSession(t, direct);
    const closed = Promise.withResolvers<void>();
    let calls = 0;
    const result = Promise.resolve(operations.invokeOperation({ ...invocation('compact-close-then-throw', revision),
      onOutput: async () => {
        calls += 1;
        if (calls > 1) return;
        await session.close({ reason: 'shutdown' });
        closed.resolve();
        throw new Error('application failed after close');
      } }));
    const settled = await result.then((value) => value.status, (error: Error) => error.name);
    await closed.promise;
    await until(() => failures() > 0, 5_000).catch(() => undefined);
    // Raw: Claude's own outcome (the recorded compaction may finish before close interrupts it). Registry: the close ended it.
    if (direct) assert.ok(['completed', 'canceled'].includes(settled), settled);
    else assert.equal(settled, 'AbortError');
    assert.equal(failures(), 1);
  });
}
