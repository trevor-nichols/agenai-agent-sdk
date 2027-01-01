// ------------------------------------------------------------------------------------------------
//                controlPeer.ts - Installed Cursor Local peer, isolated consent and scripted boundary failures
// ------------------------------------------------------------------------------------------------

import './isolatedHome.mjs';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

import { parseAgentSessionId } from '@agen-ai/agent-protocol';
import { createAgentProviderRegistry, type AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import type { AgentOptions, ModelSelection, SendOptions } from '@cursor/sdk';

import type { CursorControlField, CursorControlSelection } from '../../src/index.js';
import { createCursorControlledProvider, type CursorAgent, type CursorRun, type CursorSdkModule } from '../../src/node/index.js';
import { collect, definition, fakeKey, sessionInput, turn } from '../support.js';
import { cursorSdkCallCensus } from './sdkCallCensus.js';
import { selectionPeer } from './selectionPlatform.js';

type Options = Parameters<typeof createCursorControlledProvider>[0];
type CatalogOptions = Parameters<CursorSdkModule['Cursor']['models']['list']>[0];
type Hook = () => void | Promise<void>;

export function selection(fast = 'false', context = 'standard'): CursorControlSelection {
  return { model: { id: 'tern-2', params: [{ id: 'fast', value: fast }, { id: 'context', value: context }] } };
}

type Fixture = { sandboxReady?: boolean; cursorTeamId?: number; direct?: boolean; missingList?: boolean;
  onMcpAuthRequest?: Options['onMcpAuthRequest'] };
export async function controlPeer(t: TestContext, fixture: Fixture = {}) {
  const { sandboxReady, cursorTeamId = 42, direct = false, missingList = false, onMcpAuthRequest } = fixture;
  const peer = await selectionPeer(t);
  const native = peer.sdk;
  const hooks: {
    list?: Hook;
    create?: Hook;
    dispose?: Hook;
    closeOnly?: boolean;
    reservations?: 'multiple' | 'paged' | 'foreign';
    beforeReservationCancel?: Hook;
    model?: () => ModelSelection | undefined;
    agentId?: string;
    beforeSendReply?: Hook;
    sendFailure?: Error;
    sendReply?: CursorRun;
    run?: (run: CursorRun) => CursorRun;
  } = {};
  const lists: CatalogOptions[] = [];
  const creates: AgentOptions[] = [];
  const sends: (SendOptions | undefined)[] = [];
  const reservationReads: string[] = [];
  const messages: Parameters<CursorAgent['send']>[0][] = [];
  const lifecycle = { close: 0, dispose: 0 };
  let originalId: string | undefined;

  // Instrument only the public SDK port. The SDK keeps ownership of resolution, reservation and settlement.
  const census = cursorSdkCallCensus({
    version: native.version,
    Cursor: { models: {
      async list(options) {
        lists.push(options);
        await hooks.list?.();
        return native.Cursor.models.list(options);
      },
    } },
    Agent: {
      async listRuns(...args: Parameters<NonNullable<CursorSdkModule['Agent']['listRuns']>>) {
        reservationReads.push(args[0]);
        const page = await native.Agent.listRuns!(...args);
        const [first] = page.items;
        if (!first) return page;
        switch (hooks.reservations) {
          case 'multiple': return { ...page, items: [first, first] };
          case 'paged': return { ...page, nextCursor: 'next' };
          case 'foreign': return { ...page, items: [Object.create(first, { agentId: { value: 'foreign' } })] };
        }
        const beforeCancel = hooks.beforeReservationCancel;
        if (!beforeCancel || page.items.length !== 1) return page;
        const observed = Object.create(first, { cancel: { configurable: true, value: async () => {
          await beforeCancel();
          return first.cancel();
        } } });
        return { ...page, items: [observed] };
      },
      async create(options): Promise<CursorAgent> {
        creates.push(options);
        await hooks.create?.();
        const agent = await native.Agent.create(options);
        originalId = agent.agentId;
        const handle: CursorAgent = {
          get agentId() { return hooks.agentId ?? agent.agentId; },
          get model() { return hooks.model ? hooks.model() : agent.model; },
          async send(message, overrides) {
            messages.push(structuredClone(message));
            sends.push(overrides);
            if (hooks.beforeSendReply) await hooks.beforeSendReply();
            if (hooks.sendFailure) throw hooks.sendFailure;
            if (hooks.sendReply) return hooks.sendReply;
            const run = await agent.send(message, overrides);
            return hooks.run ? hooks.run(run) : run;
          },
          close() { lifecycle.close++; agent.close(); },
          async [Symbol.asyncDispose]() {
            lifecycle.dispose++;
            await agent[Symbol.asyncDispose]();
            await hooks.dispose?.();
          },
        };
        // Simulate a JS handle losing its asynchronous release method.
        const release = handle[Symbol.asyncDispose];
        return Object.defineProperty(handle, Symbol.asyncDispose, { get: () => hooks.closeOnly ? undefined : release });
      },
    },
  });

  // Retain each census wrapper once. The installed SDK exposes stable method identities.
  const sdk: CursorSdkModule = {
    version: census.version,
    Cursor: { models: { list: census.Cursor.models.list } },
    Agent: { create: census.Agent.create, ...(!missingList && { listRuns: census.Agent.listRuns }) },
  };
  const host: { authority: string | null; approval: ReturnType<Options['readApproval']> } = {
    authority: 'private-account-revision', approval: null,
  };
  const approvalScopes: Parameters<Options['readApproval']>[0][] = [];
  const provider = createCursorControlledProvider({
    version: 1, credentials: { apiKey: fakeKey }, cursorTeamId, sandboxReady, agentStore: peer.store, sdk: async () => sdk,
    ...(onMcpAuthRequest && { onMcpAuthRequest }),
    readAuthority: () => host.authority,
    readApproval(scope) { approvalScopes.push({ ...scope }); return host.approval; },
  });
  const { instanceId } = definition;
  const owner = direct ? await provider.driver.materialize(definition)
    : await createAgentProviderRegistry({ drivers: [provider.driver], definitions: [definition] });
  peer.resources.owner = owner;
  const { adapter } = 'requireInstance' in owner ? owner.requireInstance(instanceId) : owner;
  const workingDirectory = peer.workspace;
  const discover = (signal?: AbortSignal) => provider.discover({ instanceId, workingDirectory, signal });
  async function choose(selectionInput = selection(), requireBeforeInput?: readonly CursorControlField[]) {
    const discovery = await discover();
    assert.equal(discovery.kind, 'available', JSON.stringify(discovery.kind === 'unavailable' ? discovery.reason : null));
    return { discovery, sessionId: parseAgentSessionId('control-session'), selection: selectionInput, requireBeforeInput,
      expiresAtMs: Date.now() + 60_000 };
  }
  async function approve(...args: Parameters<typeof choose>) {
    const input = await choose(...args);
    const result = provider.prepare(input);
    assert.equal(result.kind, 'ready', JSON.stringify(result.kind === 'rejected' ? result.reason : null));
    const { launch } = result;
    host.approval = launch.approval;
    return { launch, input: { ...sessionInput, workingDirectory, sessionId: input.sessionId, configuration: launch.sessionConfiguration } };
  }
  async function open(...args: Parameters<typeof choose>) {
    const { input, launch } = await approve(...args);
    const session = await adapter.createSession(input);
    async function submit(overrides: Partial<AgentProviderStartTurnInput> = {}) {
      return collect(session.startTurn({ ...turn, interactionMode: launch.interactionMode, ...overrides }).outputs);
    }
    return { input, launch, session, submit };
  }
  async function execute(...args: Parameters<typeof choose>) {
    const { session, launch, submit } = await open(...args);
    const outputs = await submit();
    assert.equal(await session.close({ reason: 'idle' }), undefined);
    assert.equal(await owner.dispose(), undefined);
    return { launch, outputs, receipt: launch.receipt() };
  }
  async function cleanUnresolvedFixture() {
    // Test teardown alone knows the real identity, which the controlled provider never received.
    delete peer.resources.owner;
    assert.ok(originalId);
    const { items } = await native.Agent.listRuns!(originalId, { runtime: 'local', cwd: workingDirectory, store: peer.store });
    for (const run of items) if (run.status === 'running') await run.cancel();
  }
  async function assertReleased() {
    assert.ok(originalId);
    const { items } = await native.Agent.listRuns!(originalId, { runtime: 'local', cwd: workingDirectory, store: peer.store });
    assert.ok(items.every((run) => run.status !== 'running'));
  }
  return { ...peer, provider, owner, adapter, lists, creates, sends, reservationReads, messages, hooks, host, lifecycle, approvalScopes,
    discover, choose, approve, open, execute, assertReleased, cleanUnresolvedFixture };
}

/** Pause send and wait independently. Only a verified run consumes the installed reservation. */
export function heldRun(app: Awaited<ReturnType<typeof controlPeer>>, created: string,
  identity: 'matching' | 'foreign' | 'omitted' | 'throwing', streamFailure: boolean) {
  const sent = Promise.withResolvers<void>(), reply = Promise.withResolvers<void>();
  const streaming = Promise.withResolvers<void>(), settle = Promise.withResolvers<void>();
  const calls = { agentId: 0, stream: 0, wait: 0, cancel: 0 };
  app.hooks.beforeSendReply = () => { sent.resolve(); return reply.promise; };
  const handle = (native?: CursorRun): CursorRun => ({
    get agentId() {
      if (++calls.agentId > 1) return created;
      if (identity === 'throwing') throw new Error('private ID error');
      return identity === 'omitted' ? undefined : native?.agentId ?? 'foreign-agent';
    },
    id: native?.id ?? 'foreign-run', requestId: native?.requestId ?? 'foreign-request', model: native?.model,
    async *stream() {
      calls.stream++;
      streaming.resolve();
      if (streamFailure) throw new Error('private stream failure');
      if (native) yield* native.stream();
    },
    async wait() {
      calls.wait++;
      await settle.promise;
      return native ? native.wait() : { id: 'foreign-run', requestId: 'foreign-request', status: 'finished' };
    },
    async cancel() { calls.cancel++; await native?.cancel(); },
  });
  if (identity === 'matching') app.hooks.run = handle;
  else app.hooks.sendReply = handle();
  return { sent: sent.promise, reply: reply.resolve, streaming: streaming.promise, settle: settle.resolve, calls };
}
