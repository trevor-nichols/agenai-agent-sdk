// ------------------------------------------------------------------------------------------------
//                marketplacePublication.ts - Post-executor credential discovery and publication
// ------------------------------------------------------------------------------------------------

import type { CursorIngress, CursorObservation } from './ingress.js';
import { cursorCredentialDiscoveryCode, type CursorCredentialWarning } from './credentials.js';
import { cursorDeltaUpdate, record } from './native.js';

const publicationBytes = 1024 * 1024;
const deltaKinds = new Set<unknown>(['text-delta', 'thinking-delta', 'thinking-completed',
  'tool-call-started', 'tool-call-completed', 'partial-tool-call', 'tool-call-delta', 'shell-output-delta',
  'shell-tool-call-delta', 'summary', 'summary-started', 'summary-completed']);
const messageKinds = new Set<unknown>(['assistant', 'thinking', 'tool_call', 'summary', 'task']);

export function createMarketplacePublication(
  refresh: (signal: AbortSignal) => Promise<readonly CursorCredentialWarning[]>,
  ingress: CursorIngress,
  report: (warnings: readonly CursorCredentialWarning[]) => void,
) {
  const controller = new AbortController();
  const held: { observation: CursorObservation; bytes: number }[] = [];
  let wait: Promise<void> | undefined;
  let started = false;
  let ended = false;
  let retainedBytes = 0;

  function release(warnings: readonly CursorCredentialWarning[]) {
    if (ended) return;
    ended = true;
    wait = undefined;
    void ingress.restorePublication(held, () => report(warnings));
    held.length = 0;
  }

  function begin() {
    if (started || ended) return;
    started = true;
    wait = refresh(controller.signal).catch(() => [cursorCredentialDiscoveryCode] as const).then(release);
  }

  return {
    begin,
    get pending() { return wait; },
    cancel() {
      controller.abort();
      if (started || held.length) release([cursorCredentialDiscoveryCode]);
      else ended = true;
    },
    observe(kind: 'delta' | 'late' | 'connection' | 'message' | 'follow-up' | 'diagnostic', value: unknown) {
      if (started || ended || kind === 'late' || kind === 'diagnostic') return;
      const frame = kind === 'delta' ? cursorDeltaUpdate(value) : record(value);
      if (kind === 'delta' ? deltaKinds.has(frame.type)
        : kind === 'connection' ? frame.state === 'reconnecting'
        : messageKinds.has(frame.type) || (frame.type === 'status' && typeof frame.message === 'string' && frame.message.length)) begin();
    },
    retain(observation: CursorObservation, bytes: number) {
      if (ended || observation.kind === 'cancel' || (!wait && observation.kind !== 'diagnostic')) return;
      if (retainedBytes + bytes >= publicationBytes) {
        controller.abort();
        release([cursorCredentialDiscoveryCode]);
        return 'released' as const;
      }
      held.push({ observation, bytes });
      retainedBytes += bytes;
      return 'retained' as const;
    },
  };
}
