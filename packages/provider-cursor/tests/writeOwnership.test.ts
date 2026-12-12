import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, MaterializedAgentProviderInstance, ValidatedMaterializedAgentProviderInstance } from '@agen-ai/agent-runtime';
import type { CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { awaitAddress, observeAwaitSites, type WaitSite } from './support/awaitSites.js';
import { installedCursorRelease } from './support/releaseRecords.js';
import { cursorSdkCallCensus } from './support/sdkCallCensus.js';
import { publicLifecycleCensus } from './support/publicLifecycleCensus.js';

const census = publicLifecycleCensus();
const { observer, deregister } = observeAwaitSites(census.waits);
test.after(deregister);
const { createCursorProviderDriver } = await import('../src/node/index.js');
const { createScriptedCursorSdk } = await import('../src/testing/index.js');
const { collect, definition, fakeKey, open, sessionInput, turn } = await import('./support.js');
const { compatibility } = await import('./support/recordings.js');

type Session = AgentProviderSession;
type Start = (signal: AbortSignal) => unknown | Promise<unknown>;

const operations = ['archive', 'unarchive', 'delete', 'reload-settings', 'summarize'] as const;
type Operation = typeof operations[number];

const invoke = (session: Session, operation: Operation): Start => signal => {
  assert.equal(session.operations.kind, 'supported');
  return session.operations.invokeOperation({ invocation: {
    invocationId: parseAgentOperationInvocationId(`ownership:${operation}`), expectedRevision: 1,
    operationId: parseAgentOperationId(`cursor-${operation}`), values: [],
  }, observationTurnId: turn.turnId, signal });
};

const close = (session: Session): Start => signal => session.close({ reason: 'other', signal });

type Context = {
  instance: MaterializedAgentProviderInstance | ValidatedMaterializedAgentProviderInstance;
  session(): Promise<Session>;
  turn(session: Session): Promise<void>;
};

type Row = { route: string; write: string; before: string; after: string; prepare(ctx: Context): Start | Promise<Start> };
const rows: readonly Row[] = [
  { route: 'open', write: 'Agent.create', before: 'AbortError', after: 'cursor_operation_aborted',
    prepare: ({ instance }) => signal => instance.adapter.createSession({ ...sessionInput, signal }) },
  { route: 'resume', write: 'Agent.resume', before: 'AbortError', after: 'cursor_operation_aborted',
    async prepare({ instance, session }) {
      const { binding } = await session();
      assert.equal(instance.adapter.resumption.kind, 'supported');
      const { resumeSession } = instance.adapter.resumption;
      return signal => resumeSession({ ...sessionInput, binding, signal });
    } },
  { route: 'setting selection', write: 'Agent.resume', before: 'AbortError', after: 'accepted',
    async prepare(ctx) {
      const session = await ctx.session();
      await ctx.turn(session);
      assert.equal(session.configuration.kind, 'selectable');
      const { applyConfigurationSelection } = session.configuration;
      return signal => applyConfigurationSelection({ signal, selection: {
        key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
        value: { fieldKind: 'single_select', optionId: 'enabled' },
      } });
    } },
  ...operations.map((operation, index): Row => ({
    route: operation, write: ['Agent.archive', 'Agent.unarchive', 'Agent.delete', 'agent.reload', 'agent.summarize'][index]!,
    before: 'AbortError', after: 'accepted',
    async prepare({ session }) { return invoke(await session(), operation); },
  })),
  { route: 'delete reserved run', write: 'run.cancel', before: 'AbortError', after: 'accepted',
    async prepare({ session }) { return invoke(await session(), 'delete'); } },
  { route: 'prompt', write: 'agent.send', before: 'AbortError', after: 'AbortError',
    async prepare({ session }) {
      const current = await session();
      return signal => collect(current.startTurn({ ...turn, signal }).outputs);
    } },
  { route: 'interrupt', write: 'run.cancel', before: 'canceled', after: 'accepted',
    async prepare(ctx) {
      const session = await ctx.session();
      await ctx.turn(session);
      assert.equal(session.interruption.kind, 'supported');
      const { interruptTurn } = session.interruption;
      return signal => interruptTurn({ turnId: turn.turnId, reason: 'user_requested', signal });
    } },
  { route: 'steer', write: 'run.steer', before: 'rejected', after: 'delivery_uncertain',
    async prepare(ctx) {
      const session = await ctx.session();
      await ctx.turn(session);
      assert.equal(session.steering.kind, 'supported');
      const { steerTurn } = session.steering;
      return signal => steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'Fixture follow-up.' }], signal });
    } },
  ...['agent.close', 'agent.[Symbol.asyncDispose]', 'run.cancel'].map((write): Row => ({
    route: write === 'run.cancel' ? 'close reserved run' : 'close', write, before: 'owed', after: 'owed',
    async prepare({ session }) { return close(await session()); },
  })),
  { route: 'login', write: 'auth.login', before: 'canceled', after: 'done',
    prepare: ({ instance }) => async signal => {
      assert.equal(instance.adapter.authentication.kind, 'supported');
      const reader = instance.adapter.authentication.start({ attemptId: 'attempt:ownership', flow: 'browser', signal })[Symbol.asyncIterator]();
      if (!signal.aborted) {
        const aborted = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        assert.equal((await reader.next()).done, false);
        await aborted;
      }
      const output = await reader.next();
      return { status: output.done ? 'done' : output.value.kind === 'authentication' ? output.value.progress.status : 'unexpected' };
    } },
  { route: 'sign-out', write: 'auth.logout', before: 'canceled', after: 'accepted',
    prepare: ({ instance }) => signal => {
      assert.equal(instance.adapter.authentication.kind, 'supported');
      return instance.adapter.authentication.signOut?.({ signal });
    } },
];

async function exercise(row: Row, timing: 'before' | 'after', route: 'driver' | 'registry', site?: WaitSite) {
  const usesRun = row.route === 'steer' || row.route === 'interrupt';
  const sdk = createScriptedCursorSdk(compatibility);
  const received = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const abort = new AbortController();
  const stream = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  const outputs: Promise<unknown>[] = [];
  const sent: string[] = [];
  const diagnostics: string[] = [];
  let observing = false;
  let cancelReserved = row.route.endsWith('reserved run');
  let signedIn = row.route === 'sign-out';

  async function receive<T>(member: string, work: () => T | Promise<T>) {
    if (observing && member === row.write) {
      sent.push(member);
      received.resolve();
      await answer.promise;
    }
    return work();
  }

  const agent = (native: Awaited<ReturnType<typeof sdk.Agent.create>>) => {
    const wrapped = { ...native,
      async send(...args: Parameters<typeof native.send>) {
        const run = await receive('agent.send', () => native.send(...args));
        return { ...run,
          async *stream() {
            if (usesRun) { running.resolve(); await stream.promise; }
            yield* run.stream();
          },
          cancel: () => receive('run.cancel', () => run.cancel()),
          steer: (text: string) => receive('run.steer', () => run.steer!(text)),
        };
      },
      summarize: () => receive('agent.summarize', () => native.summarize!()),
      reload: () => receive('agent.reload', () => undefined),
      close: () => receive('agent.close', () => native.close()),
      [Symbol.asyncDispose]: () => receive('agent.[Symbol.asyncDispose]', () => native[Symbol.asyncDispose]()),
    };
    if (row.write === 'agent.close') Reflect.deleteProperty(wrapped, Symbol.asyncDispose);
    return wrapped;
  };
  const port: CursorSdkModule = {
    version: installedCursorRelease(),
    Agent: {
      async create(input) { return agent(await receive('Agent.create', () => sdk.Agent.create(input))); },
      async resume(id, options) { return agent(await receive('Agent.resume', () => sdk.Agent.resume!(id, options))); },
      archive: () => receive('Agent.archive', () => undefined),
      unarchive: () => receive('Agent.unarchive', () => undefined),
      delete: () => receive('Agent.delete', () => undefined),
      async listRuns(id) {
        if (!cancelReserved) return { items: [], nextCursor: undefined };
        const run = await (await sdk.Agent.create({ model: { id: 'auto' } })).send('reserved');
        return { items: [{ ...run, id: 'reserved', agentId: id, status: 'running' as const,
          supports: operation => run.supports?.(operation) ?? false,
          unsupportedReason: () => undefined, conversation: async () => [], onDidChangeStatus: () => () => {},
          async cancel() { await receive('run.cancel', () => run.cancel()); cancelReserved = false; },
        }], nextCursor: undefined };
      },
    },
    Cursor: {
      ...sdk.Cursor,
      auth: {
        async status() {
          return signedIn ? { status: 'logged-in', backendUrl: 'https://api2.cursor.sh' } : { status: 'logged-out' };
        },
        async login(input = {}) {
          input.onLoginUrl?.('https://cursor.com/login?challenge=fixture-write-owner');
          return receive('auth.login', () => { input.signal?.throwIfAborted(); return { apiKey: fakeKey, apiKeyExpiresAtMs: Date.now() + 60_000 }; });
        },
        logout: () => receive('auth.logout', () => { signedIn = false; }),
      },
    },
  };
  const options: CursorProviderOptions = { sdk: async () => port, settingSources: [],
    credentials: row.write.startsWith('auth.') ? 'harness-login' : { apiKey: fakeKey },
    onDiagnostic({ reasonCode, fieldPath }) {
      if (fieldPath === row.write && reasonCode.startsWith('cursor_unawaited_call_')) diagnostics.push(reasonCode);
    },
  };
  const { instance, registry } = route === 'registry' ? await open(options)
    : { instance: await createCursorProviderDriver({ ...options, sdk: async () => cursorSdkCallCensus(port) }).materialize(definition), registry: undefined };

  try {
    const start = await row.prepare({
      instance, session: async () => instance.adapter.createSession(sessionInput),
      async turn(session) {
        const output = collect(session.startTurn(turn).outputs);
        outputs.push(output);
        await (usesRun ? running.promise : output);
      },
    });
    observing = true;
    if (site && timing === 'after') observer.enter = entering => { if (entering === site) reached.resolve(); };
    if (timing === 'before') abort.abort();
    const work = Promise.resolve().then(() => start(abort.signal)).then(result => {
      if (result === undefined) return 'returned';
      if (typeof result === 'object' && result && 'status' in result) return result.status;
      if (typeof result === 'object' && result && 'cleanup' in result) return result.cleanup;
      return 'unexpected completion';
    }, (error: unknown) => error instanceof Error && 'error' in error
      ? (error.error as { code?: string }).code : error instanceof Error ? error.name : String(error));
    if (timing === 'after') {
      await received.promise;
      if (site) await reached.promise;
      abort.abort();
    }
    const registryClose = route === 'registry' && row.route.startsWith('close');
    const expected = timing === 'before'
      ? route === 'registry' ? 'AbortError' : row.before
      : registryClose ? 'AbortError' : row.after;
    assert.equal(await Promise.race([work, tick('pending')]), expected);
    assert.deepEqual(sent, timing === 'before' ? [] : [row.write]);
    assert.deepEqual(diagnostics, []);
  } finally {
    delete observer.enter;
    observing = false;
    answer.resolve();
    stream.resolve();
    await Promise.all(outputs);
    if (registry) await registry.dispose();
    else assert.deepEqual(await instance.dispose(), { cleanup: 'completed' });
  }
  // The caller's abort canceled the login and the summarize, and their reports carry that outcome.
  assert.deepEqual(diagnostics, timing === 'before' ? [] :
    [row.write === 'auth.login' || row.write === 'agent.summarize' ? 'cursor_unawaited_call_canceled' : 'cursor_unawaited_call_completed']);
}

const session = 'adapter.createSession().';
const methodByRoute = new Map([
  ['open', 'adapter.createSession'], ['resume', 'adapter.resumption.resumeSession'],
  ['setting selection', session + 'configuration.applyConfigurationSelection'],
  ...[...operations, 'delete reserved run'].map(operation => [operation, session + 'operations.invokeOperation'] as const),
  ['prompt', session + 'startTurn'], ['interrupt', session + 'interruption.interruptTurn'], ['steer', session + 'steering.steerTurn'],
  ['close', session + 'close'], ['close reserved run', session + 'close'],
  ['login', 'adapter.authentication.start'], ['sign-out', 'adapter.authentication.signOut'],
]);
const prefix = './node:createCursorProviderDriver().materialize().';
const methods = census.methods.filter(({ hasSignal }) => hasSignal).map(({ path }) => path);
const selected = methods.flatMap(method => rows.filter(row => method === prefix + methodByRoute.get(row.route)));
assert.equal(selected.length, rows.length, 'Every native write permutation has a declared caller.');

for (const route of ['driver', 'registry'] as const) for (const row of selected) for (const timing of ['before', 'after'] as const) {
  test(`${route} ${row.route}: abort ${timing} Cursor receives ${row.write}`, { timeout: 8_000 }, () => exercise(row, timing, route));
}

function sentWriteAt({ owner, expression }: WaitSite): string | undefined {
  if (owner.endsWith('open') || owner.endsWith('openAgent.agent')) return 'open';
  if (owner.endsWith('reconfigure.candidate') || owner.endsWith('applyConfigurationSelection.result')) return 'setting selection';
  if (owner.endsWith('settleOperation.receipt') || owner.endsWith('settleOperation.result') ||
    owner.endsWith('withSession') || expression === 'manage(write)' || owner.endsWith('createCursorJoinedWrite.wait')) return 'archive';
  if (expression === 'initialRun?.release(write, signal)' || expression.startsWith("native.dispatch('cancel unclaimed initial run'")) return 'delete reserved run';
  if (expression.startsWith("native.dispatch('reload settings'")) return 'reload-settings';
  if (owner.endsWith('invokeOperation.receipt') || expression === 'execution.outputs') return 'summarize';
  if (owner.endsWith('startCursorRun.interrupt')) return 'interrupt';
  if (owner.endsWith('createCursorSteering.steer') && expression === 'write.observe') return 'steer';
  if (owner.endsWith('next.output') || owner.endsWith('createCursorPublication.next') || expression.startsWith('input.start(delta')) return 'prompt';
  if (owner.endsWith('createCursorAuthentication.signOut') ||
    (owner.endsWith('startSignOut.settled') && expression.startsWith("native.dispatch('logout'"))) return 'sign-out';
  if (owner.endsWith('createCursorAuthentication.start.run.result') ||
    (owner.endsWith('createCursorAuthentication.start.run') && expression.startsWith("native.dispatch('login'"))) return 'login';
  if (owner.endsWith('close.waited')) return 'close';
  return undefined;
}

for (const site of census.waits) {
  const operation = sentWriteAt(site);
  if (operation === undefined) continue;
  const row = selected.find(candidate => candidate.route === operation);
  assert(row, operation);
  for (const route of ['driver', 'registry'] as const) {
    test(`${route} ${operation}: census ${site.kind} ${site.owner} ${site.expression.slice(0, 60)} ${awaitAddress(site)}`, { timeout: 8_000 }, async () => {
      await exercise(row, 'before', route);
      await exercise(row, 'after', route, site);
    });
  }
}
