// ------------------------------------------------------------------------------------------------
//                mcpDiscoveryControls.test.ts - Native control liveness around MCP learning
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import fs, { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseAgentApprovalOptionId, parseAgentRequestId } from '@agen-ai/agent-protocol';
import type { AgentOptions, SDKMessage, SDKUserMessage, SendOptions } from '@cursor/sdk';
import { createCursorProviderDriver } from '../src/node/index.js';
import { createScriptedCursorSdk } from '../src/testing/index.js';
import { collect, definition, events, fakeKey, open, sessionInput, turn } from './support.js';
import { compatibility } from './support/recordings.js';
import { mcpWorkspace, holdReads } from './support/mcpFixtures.js';

for (const maximumQueuedItems of [4, 8, 16]) {
  test(`a pending MCP read and native Task attribution cannot hide steering consumption (${maximumQueuedItems})`,
    { timeout: 5_000 }, async (t) => {
      const { workspace, file } = await mcpWorkspace(t);
      const ready = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
      const { registry, instance } = await open({ limits: { maximumQueuedItems }, settingSources: ['project'], sdk: async () => ({
        ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
          const agent = await sdk.Agent.create(options);
          return { ...agent, async send(_message: string | SDKUserMessage, options?: SendOptions) {
            return {
              async *stream() {
                // This Task observation keeps the publication head waiting for attribution.
                yield { type: 'task', agent_id: 'unattributed-child', run_id: compatibility.result.id,
                  status: 'running', text: 'Child output' } satisfies SDKMessage;
                ready.resolve();
                await finished.promise;
              },
              async wait() { await finished.promise; return compatibility.result; },
              async cancel() { finished.resolve(); },
              async steer(text: string) {
                await options?.onDelta?.({ update: { type: 'turn-ended' } });
                await options?.onDelta?.({ update: { type: 'user-message-appended',
                  userMessage: { type: 'user_message', session_id: 'fixture-session', text } } });
                finished.resolve();
                return 'complete_delivered' as const;
              },
            };
          } };
        } },
      }) });
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const gate = holdReads(t, file);
      const output = collect(session.startTurn(turn).outputs);
      try {
        await Promise.all([gate.scans[0]!.entered.promise, ready.promise]);
        assert(session.steering.kind === 'supported');
        const receipt = await session.steering.steerTurn({ turnId: turn.turnId, parts: [{ type: 'text', text: 'Continue.' }] });
        assert.equal(receipt.status, 'delivered');
        assert.equal(events(await output).findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
      } finally {
        gate.release();
        finished.resolve();
        await output.catch(() => undefined);
        await registry.dispose();
      }
    });
}

for (const maximumQueuedItems of [2, 4]) {
  test(`an abort from the native-entry observer prevents send after MCP learning (${maximumQueuedItems})`,
    { timeout: 5_000 }, async (t) => {
      const { workspace, file } = await mcpWorkspace(t);
      const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
      // The runtime invokes its application observer before calling the driver.
      // Enter the provider port directly to exercise its native-entry observer.
      const instance = await createCursorProviderDriver({ credentials: { apiKey: fakeKey },
        limits: { maximumQueuedItems }, settingSources: ['project'], sdk: async () => sdk }).materialize(definition);
      const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
      const gate = holdReads(t, file);
      const abort = new AbortController();
      const entered = Promise.withResolvers<void>();
      const output = collect(session.startTurn({ ...turn, signal: abort.signal, onProviderExecutionStarted() {
        entered.resolve();
        abort.abort();
      } }).outputs);
      const departed = assert.rejects(output, { name: 'AbortError' });
      try {
        await Promise.all([gate.scans[0]!.entered.promise, entered.promise]);
        await departed;
        assert.deepEqual(await session.close({ reason: 'other' }), { cleanup: 'completed' });
        assert.equal(sdk.calls.send.length, 0);
      } finally {
        gate.release();
        await output.catch(() => undefined);
        await instance.dispose();
      }
    });
}

test('MCP discovery timeout preserves native ancestry and retirement before a late answer', { timeout: 5_000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'cursor-mcp-retirement-'));
  const file = join(workspace, '.cursor', 'mcp.json');
  const blocked = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const retired = Promise.withResolvers<void>();
  const answered = Promise.withResolvers<void>();
  const maximumQueuedItems = 8;
  const requestId = 'persisted-request';
  const child = 'native-child';
  const refs = { agent_id: 'native-parent', run_id: compatibility.result.id };
  const task = { ...refs, type: 'tool_call', name: 'task', call_id: 'native-task',
    args: { description: 'Inspect', prompt: 'Inspect', agentId: child } } as const;
  const fragments = Array.from({ length: maximumQueuedItems + 1 }, (_, index) => `Parent ${index}. `);
  const frames: SDKMessage[] = [
    { ...refs, type: 'request', request_id: requestId },
    { ...refs, type: 'task', agent_id: child, status: 'running', text: 'Earlier child text. ' },
    { ...task, status: 'running' },
    ...fragments.map((text): SDKMessage => ({ ...refs, type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text }] } })),
    { ...task, status: 'completed', result: { status: 'success', value: { agentId: child, isBackground: false } } },
    { ...refs, type: 'status', status: 'FINISHED' },
  ];
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, '{"mcpServers":{}}');
  let arrivals = 0;
  let nativeSends = 0;
  let nativeCancels = 0;
  const diagnostics: { code: string; arrival: number }[] = [];
  const sdk = createScriptedCursorSdk({ ...compatibility, rows: [] });
  const { registry, instance } = await open({ limits: { maximumQueuedItems }, settingSources: ['project'], sdk: async () => ({
    ...sdk, Agent: { ...sdk.Agent, async create(options: AgentOptions) {
      const agent = await sdk.Agent.create(options);
      return { ...agent, async send() {
        nativeSends++;
        return {
          supports: () => true,
          async *stream() {
            await entered.promise;
            for (const frame of frames) {
              arrivals++;
              yield frame;
            }
            retired.resolve();
            await answered.promise;
          },
          async wait() { await retired.promise; return compatibility.result; },
          async cancel() { nativeCancels++; retired.resolve(); answered.resolve(); },
        };
      } };
    } },
  }), onDiagnostic({ reasonCode: code }) { diagnostics.push({ code, arrival: arrivals }); } });
  const session = await instance.adapter.createSession({ ...sessionInput, workingDirectory: workspace });
  const opener = fs.open;
  const intercepted = t.mock.method(fs, 'open', async (path: unknown, ...args: unknown[]) => {
    if (path === file) { entered.resolve(); await blocked.promise; }
    return Reflect.apply(opener, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  let inputEntries = 0;
  const execution = session.startTurn(turn);
  const output = collect(execution.outputs);
  const timeout = setTimeout(() => retired.reject(new Error('The MCP read blocked native retirement.')), 3_000);
  try {
    await retired.promise;
    assert.equal(arrivals, fragments.length + 5);
    // Cursor persists request metadata, but its headless runner owns prompt answers.
    await assert.rejects(execution.resolveRequest({ resolution: {
      requestKind: 'approval', requestId: parseAgentRequestId(requestId),
      disposition: 'selected', optionId: parseAgentApprovalOptionId('allow-once'),
    }, onProviderExecutionStarted() { inputEntries++; } }), { code: 'request_resolution_mismatch' });
    answered.resolve();
    const observed = events(await output);
    assert.equal(inputEntries, 0);
    assert.equal(nativeSends, 1);
    assert.equal(nativeCancels, 0);
    assert.deepEqual(diagnostics, [{ code: 'cursor_credential_discovery_timeout', arrival: 0 }]);
    assert.equal(observed[1]?.type === 'runtime.warning' && observed[1].payload.code, 'cursor_credential_discovery_timeout');
    assert.equal(observed.some((event) => event.type === 'request.opened'), false);
    assert.equal(observed.filter((event) => event.type === 'runtime.warning'
      && event.payload.code === 'cursor_request_unanswerable').length, 1);
    assert.equal(new Set(observed.flatMap((event) => event.type === 'collaboration.updated'
      ? [event.payload.node.collaborationId] : [])).size, 1);
    assert.equal(observed.flatMap((event) => event.type === 'content.delta' ? [event.payload.delta] : []).join(''),
      'Earlier child text. ' + fragments.join(''));
    assert.equal(observed.findLast((event) => event.type === 'turn.completed')?.payload.outcome, 'completed');
  } finally {
    clearTimeout(timeout);
    blocked.resolve();
    answered.resolve();
    await output.catch(() => undefined);
    intercepted.mock.restore();
    syncBuiltinESMExports();
    await registry.dispose();
    await rm(workspace, { recursive: true, force: true });
  }
});
