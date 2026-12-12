// ------------------------------------------------------------------------------------------------
//                mcpAuthPublication.ts - Re-read the MCP OAuth store before an MCP result is published
// ------------------------------------------------------------------------------------------------

import type { CursorIngress, CursorObservation } from './ingress.js';
import { cursorCredentialDiscoveryCode, type CursorCredentialWarning } from './credentials.js';
import { cursorDeltaUpdate, record } from './native.js';

const publicationBytes = 1024 * 1024;
const mcpTool = (kind: unknown, args: unknown) => kind === 'mcp'
  || (typeof record(args).toolName === 'string' && typeof record(args).providerIdentifier === 'string');
const callKey = (scope: readonly unknown[]) => scope.every((id) => typeof id === 'string' && id) ? scope.join('\0') : null;

// The MCP call an observation reports a result for: its native call ID (a child's
// is scoped by its Task's), null when it has none, undefined when it is no MCP result.
function mcpCall(observation: CursorObservation): string | null | undefined {
  if (observation.kind === 'message' || observation.kind === 'follow-up') {
    const message = record(observation.value);
    return message.type === 'tool_call' && message.status !== 'running' && mcpTool(message.name, message.args)
      ? callKey([message.call_id]) : undefined;
  }
  if (observation.kind !== 'delta' && observation.kind !== 'late') return undefined;
  const completed = (update: Readonly<Record<string, unknown>>, scope: readonly unknown[]): string | null | undefined => update.type === 'tool-call-delta'
    ? completed(record(update.taskUpdate), [...scope, update.callId])
    : update.type === 'tool-call-completed' && mcpTool(record(update.toolCall).type, record(update.toolCall).args)
      ? callKey([...scope, update.callId]) : undefined;
  return completed(cursorDeltaUpdate(observation.value), []);
}

// Cursor saves an MCP server's new tokens to its store before it uses them, so the
// first result of each MCP call and everything after it wait for a bounded re-read
// of the store that starts after that result arrived.
export function createMcpAuthPublication(
  refresh: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]>,
  ingress: CursorIngress,
  report: (warnings: readonly CursorCredentialWarning[]) => void,
) {
  type Held = { observation: CursorObservation; bytes: number };
  type Cycle = { held: Held[]; bytes: number; done: Promise<void>; release: (warnings: readonly CursorCredentialWarning[], whole?: boolean) => void };
  const released = new WeakSet<CursorObservation>();
  const covered = new Set<string>();
  let cycle: Cycle | undefined;
  let ended = false;

  function needsReread(observation: CursorObservation) {
    const call = mcpCall(observation);
    return call === null || (call !== undefined && !covered.has(call));
  }

  // A re-read covers every MCP call whose result arrived before it began.
  function begin(held: Held[]) {
    const controller = new AbortController();
    let settled = false;
    for (const { observation } of held) {
      const call = mcpCall(observation);
      if (call) covered.add(call);
    }
    const current: Cycle = { held, bytes: held.reduce((sum, entry) => sum + entry.bytes, 0), done: Promise.resolve(), release(warnings, whole = false) {
      if (settled) return;
      settled = true;
      controller.abort();
      if (cycle === current) cycle = undefined;
      // A result of an MCP call this re-read does not cover begins the next re-read at
      // once, holding it and everything after it. An overflow or cancellation releases all.
      const next = whole ? -1 : current.held.findIndex(({ observation }, index) => index > 0 && needsReread(observation));
      const head = next < 0 ? current.held : current.held.slice(0, next);
      for (const { observation } of head) released.add(observation);
      if (next >= 0) begin(current.held.slice(next));
      void ingress.restorePublication(head, () => report(warnings), (observation) => released.has(observation));
    } };
    cycle = current;
    current.done = refresh(controller.signal).catch(() => [cursorCredentialDiscoveryCode] as const).then(current.release);
    return current;
  }

  return {
    get pending() { return cycle?.done; },
    cancel() {
      ended = true;
      cycle?.release([cursorCredentialDiscoveryCode], true);
    },
    retain(observation: CursorObservation, bytes: number) {
      if (observation.kind === 'cancel' || released.has(observation)) return undefined;
      const reread = needsReread(observation);
      if (ended) {
        // A cancelled turn re-reads nothing, so a later MCP result publishes after the incomplete-discovery warning.
        if (reread) report([cursorCredentialDiscoveryCode]);
        return undefined;
      }
      if (!cycle && !reread) return undefined;
      const current = cycle ?? begin([]);
      if (current.bytes + bytes >= publicationBytes) {
        // The held observations go back ahead of this one, which then publishes in order.
        current.release([cursorCredentialDiscoveryCode], true);
        released.add(observation);
        return 'released' as const;
      }
      if (!current.held.length) {
        const call = mcpCall(observation);
        if (call) covered.add(call);
      }
      current.held.push({ observation, bytes });
      current.bytes += bytes;
      return 'retained' as const;
    },
  };
}
