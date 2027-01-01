// ------------------------------------------------------------------------------------------------
//                controlledAdvanced.ts - An inert Cursor Local peer for approved agent and send options
// ------------------------------------------------------------------------------------------------

import './isolatedHome.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import type { AgentStructuredOutputRequest } from '@agen-ai/agent-protocol';
import type { AgentProviderStartTurnInput } from '@agen-ai/agent-runtime';
import type { AgentOptions, RunResult, SendOptions } from '@cursor/sdk';
import { parseCursorControlReceipt, type CursorControlSelection } from '../../src/index.js';
import { createCursorControlledProvider, type CursorAgent } from '../../src/node/index.js';
import { collect, definition, events, fakeKey, sessionInput, turn } from '../support.js';
import { cursorSdkCallCensus } from './sdkCallCensus.js';

type Options = Parameters<typeof createCursorControlledProvider>[0];
// Only the fixture observes these optional 1.7 fields. Older supported peers omit them from their declarations.
type ObservedCreate = AgentOptions & { local?: NonNullable<AgentOptions['local']> & {
  onToolApproval?: (request: { kind: 'read'; path: string }, context: { signal: AbortSignal }) => Promise<unknown>;
  onMcpElicitation?: (request: { mode: 'url'; toolCallId: string; serverName: string; elicitationId: string;
    url: string; host: string; message: string }) => Promise<unknown>;
} };
type ObservedSend = SendOptions & { limits?: unknown; outputSchema?: unknown; signal?: AbortSignal };
type Hooks = {
  readApproval?: () => void;
  readAuthority?: () => void;
  beforeHandle?: (options: ObservedSend) => Promise<void>;
  beforeResult?: (options: ObservedSend, create: ObservedCreate) => Promise<void>;
  stream?: (options: ObservedSend) => Promise<void>;
  result?: Partial<RunResult> & { structuredOutput?: unknown };
  release?: () => Promise<void>;
  usage?: RunResult['usage'];
};

export async function controlledRun(t: TestContext, fixture: {
  peer?: 'old' | 'unknown' | 'unmarked';
  handlers?: Pick<Options, 'onToolApproval' | 'onMcpElicitation'>;
} = {}) {
  const workingDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'cursor-controlled-run-')));
  const host: { authority: string | null; approval: ReturnType<Options['readApproval']> } = {
    authority: 'private-revision', approval: null,
  };
  const creates: ObservedCreate[] = [];
  const sends: ObservedSend[] = [];
  const messages: Parameters<CursorAgent['send']>[0][] = [];
  const calls = { cancel: 0, stream: 0, wait: 0 };
  const hooks: Hooks = {};
  const agentId = 'local-fixture';
  const id = 'run-fixture';
  const requestId = 'request-fixture';
  const port = cursorSdkCallCensus({
    ...(fixture.peer !== 'unknown' && { version: fixture.peer === 'old' ? '1.4.2' : '1.7.0' }),
    ...(!fixture.peer && { RUN_LIMIT_REACHED_CODE: 'run_limit_reached' as const }),
    Cursor: { models: {
      async list() { return [{ id: 'gpt-5.2', displayName: 'GPT' }, { id: 'tern-2', displayName: 'Tern' }]; },
    } },
    Agent: {
      async listRuns() { return { items: [] }; },
      async create(create): Promise<CursorAgent> {
        creates.push(create);
        const { model } = create;
        return {
          agentId, model,
          async send(message, options = {}) {
            messages.push(structuredClone(message));
            sends.push(options);
            await hooks.beforeHandle?.(options);
            return {
              id, requestId, model, agentId, usage: hooks.usage,
              async *stream() {
                calls.stream++;
                await hooks.stream?.(options);
              },
              async wait() {
                calls.wait++;
                await hooks.beforeResult?.(options, create);
                // Preserve accessors so the test double never reads an unsafe candidate on the provider's behalf.
                return Object.defineProperties({ id, requestId, model, status: 'finished' as const },
                  Object.getOwnPropertyDescriptors(hooks.result ?? {}));
              },
              async cancel() { calls.cancel++; },
              async steer() { return 'revert_to_followup'; },
            };
          },
          close() {},
          async [Symbol.asyncDispose]() { await hooks.release?.(); },
        };
      },
    },
  });
  // The account guard must see stable method identities across successive census reads.
  const sdk = {
    ...port, Agent: { create: port.Agent.create, listRuns: port.Agent.listRuns }, Cursor: { models: { list: port.Cursor.models.list } },
  };
  const provider = createCursorControlledProvider({
    version: 1, credentials: { apiKey: fakeKey }, cursorTeamId: 42, sdk: async () => sdk,
    readAuthority() { hooks.readAuthority?.(); return host.authority; },
    readApproval() { hooks.readApproval?.(); return host.approval; },
    extraSecretValues: ['withheld-value'],
    ...fixture.handlers,
  });
  const owner = await provider.driver.materialize(definition);
  let disposed = false;
  t.after(async () => {
    try { if (!disposed) assert.equal(await owner.dispose(), undefined); }
    finally { rmSync(workingDirectory, { recursive: true, force: true }); }
  });
  const found = await provider.discover({ instanceId: definition.instanceId, workingDirectory });
  assert.equal(found.kind, 'available', JSON.stringify(found.kind === 'unavailable' ? found.reason : null));
  const discovery = found;

  function prepare(choice: Partial<CursorControlSelection> = {}, output?: AgentStructuredOutputRequest) {
    return provider.prepare({
      discovery, sessionId: sessionInput.sessionId, expiresAtMs: Date.now() + 60_000,
      selection: { model: { id: 'gpt-5.2' }, ...choice }, ...(output && { output }),
    });
  }

  async function open(...args: Parameters<typeof prepare>) {
    const result = prepare(...args);
    assert.equal(result.kind, 'ready', JSON.stringify(result.kind === 'rejected' ? result.reason : null));
    const { launch } = result;
    host.approval = launch.approval;
    const session = await owner.adapter.createSession({ ...sessionInput, workingDirectory, configuration: launch.sessionConfiguration });
    async function submit(overrides: Partial<AgentProviderStartTurnInput> = {}) {
      const output = launch.readOutput?.();
      return collect(session.startTurn({
        ...turn, interactionMode: launch.interactionMode, ...(output && { output }), ...overrides,
      }).outputs);
    }
    async function close(expected: 'confirmed' | 'owed' = 'confirmed') {
      const closed = await session.close({ reason: 'idle' });
      const released = await owner.dispose();
      disposed = true;
      for (const result of [closed, released]) {
        if (expected === 'owed') assert.partialDeepStrictEqual(result, { kind: 'cleanup_owed' });
        else assert.equal(result, undefined);
      }
      const receipt = launch.receipt();
      assert.equal(receipt.cleanup, expected);
      assert.deepEqual(parseCursorControlReceipt(JSON.parse(JSON.stringify(receipt))), receipt);
      assert.doesNotMatch(JSON.stringify([launch, receipt]), /CURSOR_FIXTURE_KEY|Use native tools|private-|withheld-value|example.invalid/u);
      return receipt;
    }
    return { launch, session, submit, close };
  }

  async function execute(...args: Parameters<typeof prepare>) {
    const { submit, close } = await open(...args);
    const outputs = await submit();
    const receipt = await close();
    assert.equal(sends.length, 1);
    return { outputs, receipt, terminal: terminalOf(outputs) };
  }
  return { creates, sends, calls, messages, host, hooks, prepare, open, execute, discovery, capabilities: owner.capabilities };
}

export function terminalOf(outputs: Awaited<ReturnType<typeof collect>>) {
  const terminals = events(outputs).flatMap(event => event.type === 'turn.completed' ? [event.payload] : []);
  assert.equal(terminals.length, 1);
  return terminals[0]!;
}

export function assertUsage(outputs: Parameters<typeof events>[0], value = 8) {
  const observations = events(outputs).flatMap(event => event.type === 'usage.observed' ? [event.payload] : []);
  assert.deepEqual(observations.map(({ measurement }) => measurement.kind === 'delta'
    ? measurement.counters.outputTokens : measurement.kind), [{ kind: 'at_least', value, reasons: ['coverage_unknown'] }]);
}
