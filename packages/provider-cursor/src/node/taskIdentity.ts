// ------------------------------------------------------------------------------------------------
//                taskIdentity.ts - Identity facts carried by Cursor observations
// ------------------------------------------------------------------------------------------------

import type { CursorObservation } from './ingress.js';
import { cursorDeltaUpdate, record, string } from './native.js';
import { nativeToolPayload } from './toolStatus.js';
import type { CursorCollaboration } from './collaboration.js';

export function visitSnapshotTasks(value: unknown, visit: (
  id: string, args: unknown, result: unknown, phase: 'running' | 'completed',
) => void) {
  if (!Array.isArray(value)) return;
  for (const step of value) {
    const entry = record(record(step).toolCall);
    const id = string(entry.toolCallId);
    const raw = record(entry.taskToolCall);
    if (!id || Object.keys(raw).length === 0) continue;
    const result = record(raw.result);
    // Task steps are serialized by the SDK with protobuf's JSON shape.
    // Its converter treats an omitted isBackground in a success as false.
    const native = result.success !== undefined ? {
      status: 'success', value: { ...record(result.success), isBackground: record(result.success).isBackground === true },
    } : result.error !== undefined ? {
      status: 'error', error: { message: record(result.error).error },
    } : undefined;
    visit(id, raw.args, native, native === undefined ? 'running' : 'completed');
  }
}

export function visitTaskLinks(observation: CursorObservation, collaboration: CursorCollaboration,
  visit: (call: string, agent: string) => void) {
  if (observation.kind === 'cancel' || observation.kind === 'connection') return;

  function tool(callId: unknown, kind: unknown, rawArgs: unknown, payload: Readonly<Record<string, unknown>>, parent?: string) {
    const id = string(callId);
    if (!id) return;
    const args = record(rawArgs);
    if (kind !== 'task' && (typeof args.description !== 'string' || typeof args.prompt !== 'string')) return;
    const call = collaboration.callKey(id, parent);
    const agent = [payload.agentId, args.agentId, args.resume].find((value): value is string => typeof value === 'string' && value.length > 0);
    if (agent !== undefined) visit(call, agent);
    visitSnapshotTasks(payload.conversationSteps, (id, args, result) => {
      tool(id, 'task', args, nativeToolPayload(result), collaboration.childOwner(call));
    });
  }

  function callback(value: unknown, parent?: string) {
    const update = record(value);
    if (update.type === 'tool-call-delta' && typeof update.callId === 'string') {
      callback(update.taskUpdate, collaboration.childOwner(collaboration.callKey(update.callId, parent)));
      return;
    }
    const raw = record(update.toolCall);
    tool(update.callId, raw.type, raw.args, nativeToolPayload(raw.result), parent);
  }

  if (observation.kind === 'delta' || observation.kind === 'late') {
    callback(cursorDeltaUpdate(observation.value));
  } else {
    const message = record(observation.value);
    if (message.type === 'tool_call') tool(message.call_id, message.name, message.args, nativeToolPayload(message.result));
    if (message.type === 'assistant') {
      const blocks = record(message.message).content;
      if (!Array.isArray(blocks)) return;
      for (const part of blocks) {
        const block = record(part);
        if (block.type === 'tool_use') tool(block.id, block.name, block.input, {});
      }
    }
  }
}
