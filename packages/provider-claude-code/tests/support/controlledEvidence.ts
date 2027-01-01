// ------------------------------------------------------------------------------------------------
//                controlledEvidence.ts - Scripted Claude Code session with one SDK reader and captured writes
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';

import { parseAgentSessionId, parseAgentTurnId, type AgentRequest, type AgentRequestResolution } from '@agen-ai/agent-protocol';
import { createControlReceipt } from '@agen-ai/provider-kit';

import { claudeCodeControlSchema, parseClaudeCodeControlReceipt } from '../../src/controlReceipt.js';
import { claudeCodeControlFields, type ClaudeCodeControlField } from '../../src/controlTypes.js';
import type { ClaudeCodeControlRuntime } from '../../src/node/controls/runtime.js';
import type { ClaudeCodeUserMessage, NativeRecord } from '../../src/node/sdk/contracts.js';
import { createClaudeCodeRuntime, type ClaudeCodeRuntimeInput } from '../../src/node/session/runtime.js';

export const model = { value: 'sonnet', resolvedModel: 'claude-sonnet-4-6', displayName: 'Sonnet' };
const turnId = parseAgentTurnId('controlled-evidence');

export function fixture(t: TestContext, options: {
  plan?: boolean; missing?: boolean; inheritEffort?: boolean; pushFails?: boolean; onReserve?: () => void; route?: 'harness-login' | 'api-key';
  inheritedMode?: 'unreported' | 'default' | 'acceptEdits';
  beforePrompt?: ClaudeCodeRuntimeInput['beforePrompt'];
  flowLimits?: ClaudeCodeRuntimeInput['flowLimits']; fastMode?: boolean;
} = {}) {
  const nativeSessionId = randomUUID();
  const sessionId = parseAgentSessionId('controlled-evidence');
  const permissionMode = options.plan ? 'plan' : 'default';
  const initialMode = options.inheritedMode === 'unreported' ? undefined : options.inheritedMode ?? permissionMode;
  const selection = { model: model.value, settingSources: [], strictMcpConfig: true,
    mcpServers: 'empty', ...(!options.inheritedMode && { permissionMode }), ...(!options.inheritEffort && { effort: 'high' as const }),
    ...(options.fastMode !== undefined && { fastMode: options.fastMode }) } as const;
  const observer = createControlReceipt(claudeCodeControlSchema, {
    launchId: randomUUID(), proposalRevision: 'test', runtime: { version: 'test', route: options.route ?? 'harness-login' },
    selection, requireBeforeInput: (['permissionMode', 'effort'] as const).filter(field => field in selection),
  });
  for (const key of Object.keys(selection) as (keyof typeof selection)[]) observer.sent(key, 'queryOptions.' + key, selection[key]);
  if (initialMode) observer.reported('permissionMode', 'initialize', initialMode);
  if (!options.missing) observer.reported('effort', 'settings', 'high');
  const guards: (() => void)[] = [];
  const permissionModes = ['default', 'plan', 'acceptEdits'];
  const control: ClaudeCodeControlRuntime = {
    sessionId, nativeSessionId, workingDirectory: process.cwd(), selection, observer,
    executableVersion: 'test', expiresAtMs: Date.now() + 10_000, checkAccount() {},
    menu: { version: 1, fields: claudeCodeControlFields, models: [model], permissionModes, exclusions: [] },
    check() { for (const guard of guards) guard(); },
    guard: guard => guards.push(guard),
    reserveSend() { options.onReserve?.(); control.check(); observer.dispatch(); },
  };
  let consumption: Promise<unknown> | undefined;
  const runtime = createClaudeCodeRuntime({
    control, sessionId, nativeSessionId, cwd: control.workingDirectory, fresh: true, usageOrigin: () => 'unknown',
    structuredOutput: false, diagnostics: { harnessLogs: [] }, reporter: { fail() {}, finish() {} } as never,
    now: () => new Date(), bypassPermissionsAvailable: false, permissionModes, interruptGraceMs: 250, beforePrompt: options.beforePrompt,
    flowLimits: options.flowLimits,
    owe(name, work) { if (name === 'prompt') consumption = work; },
  });
  let readers = 0;
  let stopped = false;
  const exit = Promise.withResolvers<void>();
  let wake = Promise.withResolvers<void>();
  const frames: NativeRecord[] = [];
  const writes: ClaudeCodeUserMessage[] = [];
  const modes: string[] = [];
  function end() { stopped = true; exit.resolve(); wake.resolve(); }
  runtime.attach({
    query: {
      async *[Symbol.asyncIterator]() {
        readers++;
        while (!stopped || frames.length) {
          if (!frames.length) { await wake.promise; wake = Promise.withResolvers<void>(); }
          while (frames.length) yield frames.shift()!;
        }
      },
    },
    control: { async setPermissionMode(mode: string) { modes.push(mode); } },
    initialization: { raw: {}, models: [model], capabilities: new Set(), ...(initialMode && { permissionMode: initialMode }) },
    input: { push(message: ClaudeCodeUserMessage) {
      writes.push(message);
      if (options.pushFails) throw new Error('queue write failed');
    } },
    close: async () => { end(); return true; }, exited: () => exit.promise, owed: () => false,
  } as never);
  t.after(async () => { end(); await runtime.close(); assert.equal(readers, 1); assert.deepEqual(modes, []); });
  const feed = (...messages: NativeRecord[]) => {
    for (const message of messages) frames.push({ uuid: randomUUID(), session_id: nativeSessionId, ...message });
    wake.resolve();
  };
  const parts = [{ type: 'text' as const, text: 'Review.' }];
  const turn = { turnId, interactionMode: permissionMode, parts } as const;
  const start = async (onProviderExecutionStarted?: () => void) => {
    const execution = runtime.startTurn({ ...turn, onProviderExecutionStarted });
    const reader = execution.outputs[Symbol.asyncIterator]();
    const first = await reader.next();
    assert.ok(!first.done && first.value.kind === 'event' && first.value.event.type === 'turn.started');
    return async (answer?: (request: AgentRequest) => AgentRequestResolution) => {
      for (let next = await reader.next(); !next.done; next = await reader.next()) {
        const output = next.value;
        if (output.kind === 'event' && output.event.type === 'request.opened') {
          assert.ok(answer);
          const resolution = answer(output.event.payload.request);
          assert.equal((await execution.resolveRequest({ resolution })).status, 'delivered');
          assert.equal((await execution.resolveRequest({ resolution })).status, 'rejected');
        }
        if (output.kind === 'event' && output.event.type === 'turn.completed') return output.event.payload.outcome;
      }
      return assert.fail('missing terminal');
    };
  };
  const read = () => parseClaudeCodeControlReceipt(observer.receipt());
  const values = (field: ClaudeCodeControlField, kind: 'reported' | 'used' = 'reported') => read().observations.flatMap(fact =>
    fact.kind === kind && fact.field === field ? [fact.value] : []);
  return { runtime, nativeSessionId, observer, writes, turn, start, feed, read, values, consumption: () => consumption };
}
