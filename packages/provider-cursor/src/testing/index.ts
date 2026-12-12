// ------------------------------------------------------------------------------------------------
//                index.ts - Scripted Cursor SDK for offline public consumers
// ------------------------------------------------------------------------------------------------

import { scriptedTurn } from './fixtures/cursorSdk142.js';
import { capturedCancel, capturedMcp, capturedNested, capturedPlan, capturedSteer, capturedSummary, capturedTurn } from './fixtures/liveCursor142.js';
import { syntheticModels } from './fixtures/syntheticModels.js';
import type { AgentOptions, ConversationStep, InteractionUpdate, RunResult, SDKMessage, SDKUserMessage, SendOptions } from '@cursor/sdk';
import type { CursorAgent, CursorRun, CursorSdkModule } from '../node/options.js';

export type CursorSdkFixtureRow =
  | { readonly source: 'delta'; readonly payload: InteractionUpdate }
  | { readonly source: 'step'; readonly payload: ConversationStep }
  | { readonly source: 'message'; readonly payload: SDKMessage };

export interface CursorFixture {
  readonly origin: string;
  readonly version: string;
  readonly agentId: string;
  readonly recordedStream?: boolean;
  readonly rows: readonly { readonly source: 'delta' | 'step' | 'message'; readonly payload: unknown; readonly callbackFields?: Readonly<Record<string, unknown>> }[];
  readonly result: RunResult;
}

export async function loadCursorFixture(name: 'turn' | 'plan' | 'summary' | 'steer' | 'mcp' | 'cancel' | 'nested' | 'compatibility' = 'turn'): Promise<CursorFixture> {
  const fixtures = { turn: capturedTurn, plan: capturedPlan, summary: capturedSummary, steer: capturedSteer,
    mcp: capturedMcp, cancel: capturedCancel, nested: capturedNested, compatibility: scriptedTurn };
  return structuredClone(fixtures[name]);
}

export interface ScriptedCursorSdk extends CursorSdkModule {
  readonly calls: {
    readonly create: AgentOptions[];
    readonly resume: Array<{ agentId: string; options?: Partial<AgentOptions> }>;
    readonly send: Array<{ message: string | SDKUserMessage; mode?: SendOptions['mode'] }>;
    readonly close: string[];
    readonly wire: CursorFixture['rows'][number][];
    readonly ingress: unknown[];
    readonly effects: string[];
    readonly streamSupport: boolean[];
  };
}

export function createScriptedCursorSdk(fixture: CursorFixture, { ordered = fixture.recordedStream ?? false, nativeCatalog = false }:
  { ordered?: boolean; nativeCatalog?: boolean } = {}): ScriptedCursorSdk {
  const calls: ScriptedCursorSdk['calls'] = { create: [], resume: [], send: [], close: [], wire: [], ingress: [], effects: [], streamSupport: [] };

  function agent(id: string): CursorAgent {
    let closed = false;
    const close = () => { if (!closed) calls.close.push(id); closed = true; };
    return {
      agentId: id, model: undefined,
      async send(message, options) {
        calls.send.push({ message, ...(options?.mode === undefined ? {} : { mode: options.mode }) });
        return run(options, fixture, typeof message === 'string' ? message : message.text);
      },
      async summarize() {
        calls.effects.push('summarize');
        if (fixture.recordedStream) return run(undefined, structuredClone(capturedSummary));
        return run(undefined, {
          ...fixture, rows: [
            { source: 'message', payload: { type: 'summary', agent_id: id, run_id: fixture.result.id, status: 'running' } satisfies SDKMessage },
            { source: 'message', payload: { type: 'summary', agent_id: id, run_id: fixture.result.id, status: 'completed' } satisfies SDKMessage },
          ],
        });
      },
      close,
      async [Symbol.asyncDispose]() { close(); },
    };
  }

  function run(options?: SendOptions, source = fixture, originalText?: string): CursorRun {
    const result = Promise.withResolvers<RunResult>();
    let canceled = false;
    let settled = false;
    let originalAppended = false;
    return {
      supports(operation) {
        if (operation !== 'stream') return false;
        calls.streamSupport.push(ordered);
        return ordered;
      },
      async *stream() {
        try {
          for (const [index, row] of source.rows.entries()) {
            if (canceled) break;
            calls.wire.push(row);
            if (row.source === 'message') {
              calls.ingress.push(row.payload);
              yield row.payload as SDKMessage;
            }
            if (row.source === 'delta' && options?.onDelta) {
              const envelope = { ...row.callbackFields,
                update: row.payload as Parameters<NonNullable<SendOptions['onDelta']>>[0]['update'] };
              originalAppended ||= envelope.update.type === 'user-message-appended';
              calls.ingress.push(envelope);
              await options.onDelta(envelope);
              if (ordered && !source.recordedStream) {
                const mirror = scriptMirror(envelope.update, source);
                const next = source.rows[index + 1];
                if (mirror && !(next?.source === 'message' && isScriptMirror(mirror, next.payload))) {
                  calls.ingress.push(mirror);
                  yield mirror;
                }
              }
            }
            if (row.source === 'step' && options?.onStep) {
              const envelope = { ...row.callbackFields,
                step: row.payload as Parameters<NonNullable<SendOptions['onStep']>>[0]['step'] };
              calls.ingress.push(envelope);
              await options.onStep(envelope);
            }
          }
        } finally {
          settled = true;
          result.resolve(canceled ? { id: source.result.id, status: 'cancelled' } : source.result);
        }
      },
      async wait() {
        const terminal = await result.promise;
        calls.ingress.push(terminal);
        return terminal;
      },
      async cancel() { calls.effects.push('cancel'); canceled = true; },
      async steer(text) {
        // Synthetic control even in hybrid playback: the recorded rows remain
        // fixed, so this simulates the acknowledgment and an append for new input.
        calls.effects.push('steer');
        if (canceled || settled || !options?.onDelta) return 'revert_to_followup';
        const emitAppend = async (text: string) => {
          const update: InteractionUpdate = { type: 'user-message-appended',
            userMessage: { type: 'user_message', session_id: source.agentId, text } };
          calls.ingress.push({ update });
          await options.onDelta!({ update });
        };
        if (!originalAppended && originalText !== undefined) {
          originalAppended = true;
          await emitAppend(originalText);
        }
        await options.onDelta({ update: { type: 'turn-ended' } });
        await emitAppend(text);
        return 'complete_delivered';
      },
    };
  }

  return {
    version: fixture.version, calls,
    Agent: {
      async create(options) { calls.create.push(options); return agent(fixture.agentId); },
      async resume(agentId, options) { calls.resume.push({ agentId, ...(options === undefined ? {} : { options }) }); return agent(agentId); },
    },
    Cursor: {
      models: { async list() { return nativeCatalog ? structuredClone(syntheticModels) : [
        { id: 'auto', displayName: 'Auto' },
        { id: 'composer-fixture', displayName: 'Composer fixture', parameters: [
          { id: 'effort', displayName: 'Effort', values: [{ value: 'low', displayName: 'Low' }, { value: 'high', displayName: 'High' }] },
        ] },
      ]; } },
    },
  };
}

function scriptMirror(update: InteractionUpdate, source: CursorFixture): SDKMessage | undefined {
  const context = { agent_id: source.agentId, run_id: source.result.id };
  switch (update.type) {
    case 'text-delta': return { ...context, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: update.text }] } };
    case 'thinking-delta': return { ...context, type: 'thinking', text: update.text };
    case 'thinking-completed': return { ...context, type: 'thinking', text: '', thinking_duration_ms: update.thinkingDurationMs };
    case 'tool-call-started': case 'tool-call-completed': case 'partial-tool-call':
      return { ...context, type: 'tool_call', call_id: update.callId, name: update.toolCall.type,
        status: update.type === 'tool-call-completed' ? 'completed' : 'running',
        args: update.toolCall.args, ...('result' in update.toolCall ? { result: update.toolCall.result } : {}) };
    default: return undefined;
  }
}

function isScriptMirror(mirror: SDKMessage, value: unknown) {
  if (!value || typeof value !== 'object' || !('type' in value) || value.type !== mirror.type) return false;
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(value));
  if (mirror.type === 'tool_call') return mirror.call_id === record.call_id && mirror.status === record.status;
  if (mirror.type === 'assistant') return JSON.stringify(mirror.message) === JSON.stringify(record.message);
  return mirror.type === 'thinking' && mirror.text === record.text && mirror.thinking_duration_ms === record.thinking_duration_ms;
}
