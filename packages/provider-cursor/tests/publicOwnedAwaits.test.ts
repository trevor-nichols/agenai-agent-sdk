import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';
import type { AgentProviderSession, AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import type { CursorProviderOptions, CursorSdkModule } from '../src/node/index.js';
import { awaitAddress, observeAwaitSites, type WaitSite } from './support/awaitSites.js';
import { mcpWorkspace } from './support/mcpFixtures.js';
import { publicLifecycleCensus } from './support/publicLifecycleCensus.js';

const { waits } = publicLifecycleCensus();
const { observer, deregister } = observeAwaitSites(waits);
test.after(deregister);
const { createCursorProviderDriver } = await import('../src/node/index.js');
const { createScriptedCursorSdk } = await import('../src/testing/index.js');
const { collect, definition, fakeKey, open, sessionInput, turn } = await import('./support.js');
const { recordings } = await import('./support/recordings.js');
const recording = recordings.at(-2)!;

function pauseAt(target: WaitSite) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let observed = false;
  observer.hold = (site, value) => {
    if (site !== target || observed) return value;
    observed = true;
    reached.resolve();
    // The public receipt keeps its original abort protection. Only the work
    // that the provider already owns beneath it waits for this barrier.
    return Promise.resolve(value).finally(() => release.promise);
  };
  return { reached: reached.promise, release() { delete observer.hold; release.resolve(); } };
}

const name = (site: WaitSite) =>
  `${site.kind} ${site.owner} ${site.expression.slice(0, 64)} ${awaitAddress(site)}`;

const materialization = waits.filter(({ owner }) => owner.endsWith('driver.createInstance') ||
  owner.endsWith('createCursorProviderDriver.materialize') || owner.includes(' installedCursorVersion'));
for (const site of materialization) {
  test(`driver materialization abort at ${name(site)}`, { timeout: 8_000 }, async () => {
    let loads = 0;
    const loader = Promise.withResolvers<void>();
    const loading = Promise.withResolvers<void>();
    const direct = site.kind === 'delegated wait';
    const driver = createCursorProviderDriver({ settingSources: [], async sdk() {
      loads++;
      loading.resolve();
      if (direct) await loader.promise;
      return import('@cursor/sdk');
    } });
    await assert.rejects(async () => driver.materialize({ ...definition, signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(loads, 0);

    const gate = direct ? undefined : pauseAt(site);
    const reached = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<unknown>();
    observer.enter = (other, value) => {
      if (other === site) reached.resolve();
      if (other.owner.endsWith('createCursorDisposal.receipt')) cleanup.resolve(value);
    };
    const caller = new AbortController();
    const receipt = assert.rejects(Promise.resolve().then(() => driver.materialize({ ...definition, signal: caller.signal })), { name: 'AbortError' });
    void receipt.catch(() => undefined);
    try {
      await reached.promise;
      if (direct) await loading.promise;
      caller.abort();
      assert.equal(await Promise.race([receipt.then(() => 'aborted'), tick('pending')]), 'aborted');
      assert.equal(loads, Number(site.expression !== 'credentialGuard.refreshMcpCredentials()'));
    } finally {
      gate?.release();
      loader.resolve();
      await cleanup.promise;
      delete observer.enter;
    }
  });
}

type Flow = 'open' | 'mcp-callback' | 'select' | 'delete' | 'reload' | 'summarize' | 'turn' | 'image';
type Cut = { flow: Flow; sent?: string; releasedLease?: 'candidate' | 'previous' };

function ownedCut({ owner, expression, kind }: WaitSite): Cut | undefined {
  if (kind !== 'await') return undefined;
  if (owner.endsWith('openAgent') && expression === 'refreshCredentials(signal)') return { flow: 'open' };
  if (owner.endsWith('reconfigure') && expression === 'refreshCredentials(signal)') return { flow: 'select' };
  if (owner.endsWith('reconfigure') && expression === 'abandon()') return { flow: 'select', sent: 'Agent.resume', releasedLease: 'candidate' };
  if (owner.endsWith('applyConfigurationSelection.result.work') && expression === 'previous(write)') {
    return { flow: 'select', sent: 'Agent.resume', releasedLease: 'previous' };
  }
  if (owner.includes('cursorAgentOptions.local.onMcpAuthRequest')) return { flow: 'mcp-callback', sent: 'Agent.create' };
  if (owner.includes('ownCursorInitialRun') && expression.startsWith("native.call('read initial run'")) return { flow: 'delete' };
  if (owner.endsWith('invokeOperation') && expression === 'input.refreshCredentials(signal)') return { flow: 'reload' };
  if (owner.endsWith('invokeOperation.drained.result') || (owner.endsWith('invokeOperation.drained') && expression === 'execution.done')) {
    return { flow: 'summarize', sent: 'agent.summarize' };
  }
  if (owner.endsWith('cursorTurnMessage.verified')) return { flow: 'image' };
  if (owner.endsWith('startTurn.execution.start.message')) return { flow: 'turn' };
  if (owner.endsWith('startCursorRun.done') && (['Promise.resolve()', 'learning'].includes(expression) ||
    expression.startsWith('observations.read('))) return { flow: 'turn' };
  if (owner.endsWith('startCursorRun.done.settled') || owner.endsWith('startCursorRun.delta') ||
    (owner.includes('startCursorRun.done') && ["native.invoke(() => entered.stream())", "native.invoke(() => stream!.next())",
      "post('message', next.value)"].includes(expression))) return { flow: 'turn', sent: 'agent.send' };
  return undefined;
}

function operation(session: AgentProviderSession, flow: 'delete' | 'reload' | 'summarize', signal: AbortSignal) {
  assert.equal(session.operations.kind, 'supported');
  const member = flow === 'reload' ? 'reload-settings' : flow;
  return session.operations.invokeOperation({
    invocation: { invocationId: parseAgentOperationInvocationId(`await:${flow}`), operationId: parseAgentOperationId(`cursor-${member}`),
      expectedRevision: 1, values: [] },
    observationTurnId: turn.turnId, signal, onOutput() {},
  });
}

async function imageTurn(t: TestContext): Promise<AgentProviderStartTurnInput> {
  const { workspace } = await mcpWorkspace(t);
  const path = join(workspace, 'input.png');
  const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await writeFile(path, data);
  return { ...turn, parts: [{ type: 'image', source: { type: 'local_file', path, mediaType: 'image/png',
    byteSize: data.length, widthPixels: 1, heightPixels: 1, sha256: createHash('sha256').update(data).digest('hex') } }] };
}

for (const site of waits) {
  const cut = ownedCut(site);
  if (!cut) continue;
  const { flow } = cut;
  for (const route of ['driver', 'registry'] as const) {
    test(`${route} ${cut.flow} abort at owned ${name(site)}`, { timeout: 8_000 }, async t => {
      const sdk = createScriptedCursorSdk({
        ...recording,
        rows: [{ source: 'delta', payload: { type: 'thinking-delta', text: 'Offline fixture.' } }, ...recording.rows],
      }, { ordered: true });
      const sent: string[] = [];
      const reports: { field: string; code: string }[] = [];
      let observe = false;
      const send = (member: string) => { if (observe) sent.push(member); };
      const port: CursorSdkModule = {
        ...sdk, Agent: { ...sdk.Agent,
          async create(options) {
            send('Agent.create');
            if (cut.flow === 'mcp-callback') await options.local?.onMcpAuthRequest?.({ serverName: 'fixture-server', toolCallId: 'fixture-call' });
            const agent = await sdk.Agent.create(options);
            return { ...agent,
              send(...args) { send('agent.send'); return agent.send(...args); },
              summarize() { send('agent.summarize'); return agent.summarize!(); },
              async reload() { send('agent.reload'); },
            };
          },
          async resume(...args) {
            send('Agent.resume');
            const candidate = await sdk.Agent.resume!(...args);
            return cut.releasedLease === 'candidate' ? { ...candidate, agentId: 'fixture-mismatched-agent' } : candidate;
          },
          async delete() { send('Agent.delete'); },
          async listRuns() { return { items: [], nextCursor: undefined }; },
        },
      };
      const options: CursorProviderOptions = {
        settingSources: ['project'], sdk: async () => port,
        async onMcpAuthRequest() { return { kind: 'rejected', reason: 'Offline fixture.' }; },
        onDiagnostic({ reasonCode, fieldPath }) {
          if (fieldPath && reasonCode.startsWith('cursor_unawaited_call_')) reports.push({ field: fieldPath, code: reasonCode });
        },
      };
      const { instance, registry } = route === 'registry' ? await open(options)
        : { instance: await createCursorProviderDriver({ credentials: { apiKey: fakeKey }, ...options }).materialize(definition), registry: undefined };
      try {
        async function sessionForCut() {
          if (flow === 'open' || flow === 'mcp-callback') return undefined;
          const session = await instance.adapter.createSession(sessionInput);
          if (flow === 'select') await collect(session.startTurn(turn).outputs);
          return session;
        }
        let session = await sessionForCut();
        const prompt = flow === 'image' ? await imageTurn(t) : turn;
        function run(signal: AbortSignal): unknown {
          if (!session) return instance.adapter.createSession({ ...sessionInput, signal });
          if (flow === 'turn' || flow === 'image') return collect(session.startTurn({ ...prompt, signal }).outputs);
          if (flow !== 'select' && flow !== 'open' && flow !== 'mcp-callback') return operation(session, flow, signal);
          assert.equal(session.configuration.kind, 'selectable');
          return session.configuration.applyConfigurationSelection({ signal, selection: {
            key: 'auto-review', expectedCatalogRevision: 1, expectedFieldRevision: 1,
            value: { fieldKind: 'single_select', optionId: 'enabled' },
          } });
        }
        const outcome = (signal: AbortSignal) => Promise.resolve().then(() => run(signal)).then(value =>
          typeof value === 'object' && value && 'status' in value ? value.status : 'returned', (error: unknown) => {
          if (error instanceof Error && 'error' in error && typeof error.error === 'object' && error.error && 'code' in error.error) return error.error.code;
          if (error instanceof Error) return error.name;
          throw error;
        });
        observe = true;
        assert.equal(await Promise.race([outcome(AbortSignal.abort()), tick('pending')]), 'AbortError');
        assert.deepEqual(sent, []);
        if (session) {
          observe = false;
          await session.close({ reason: 'other' });
          session = await sessionForCut();
          observe = true;
        }
        const gate = pauseAt(site);
        const caller = new AbortController();
        const receipt = outcome(caller.signal);
        try {
          await gate.reached;
          caller.abort();
          const expected = flow === 'mcp-callback' ? 'cursor_operation_aborted'
            : flow === 'summarize' || cut.releasedLease ? 'accepted'
              : flow === 'delete' || flow === 'select' ? 'canceled' : 'AbortError';
          assert.equal(await Promise.race([receipt, tick('pending')]), expected);
          assert.deepEqual(sent, cut.sent ? [cut.sent] : []);
        } finally {
          observe = false;
          gate.release();
          await receipt;
        }
      } finally { await (registry ?? instance).dispose(); }
      const expected = cut.sent ? [cut.sent] : [];
      if (cut.releasedLease === 'previous') expected.push('agent.[Symbol.asyncDispose]');
      assert.deepEqual(reports.map(({ field }) => field).sort(), expected.sort());
    });
  }
}
